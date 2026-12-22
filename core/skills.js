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
const blueprints = require('./blueprints')
const feasibleSet = require('./feasible-set')
const { chestAccessDecision, chestPlanGate, chestOwnerWriteDecision, storeTargetDecision } = require('./chest-policy') // 箱子叫拿才拿(2026-12-23)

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
  { name: 'build_blueprint', args: '{id:"camp|cabin|farm_plot|mob_tower_core|iron_farm_core",confirmedByUser}', desc: '内置自建蓝图库逐层建造: 材料清单预览缺料先收集, 放后实查验收; 小屋/刷怪塔/刷铁机须玩家确认选址' },
  { name: 'organize', args: '{}', desc: '整理背包: 同类合并分区排序, 背包满只存自己箱子(owner=bot), 玩家/未知箱子不动' },
  { name: 'store', args: '{item,count}或{allMaterials:true}', desc: '分类存箱子: 自主只存自己箱子(owner=bot), 玩家明确叫存可存玩家/未知箱子且不改归属' },
  { name: 'inspect_chest', args: '{}', desc: '未知/玩家箱子只打开看并报告清单, 不拿不改归属; 玩家明确叫拿才拿有用物, 贵重不拿' },
  { name: 'retrieve', args: '{item,count}', desc: '只从自己箱子(owner=bot)自主取物; 玩家/未知箱子须玩家明确叫拿才取' },
  { name: 'pack', args: '{}', desc: '收拾营地自己家当: 只取自己分类箱(owner=bot), 玩家/未知箱子不动' },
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
  { name: 'burrow', args: '{}', desc: '挖洞庇护发育: 楼梯下挖3层封顶, 地下放台炉烧制挖煤铁石凑盾, 天亮带成品回营地' },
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
// 装备槽计数: inventory.items()不含盔甲5-8/副手45, 盾进副手后has('shield')永远false会重复挖铁合盾
// (2026-12-20 11:44真机盾进副手后又派mine铁); 库存口径必须并装备槽
const EQUIP_SLOTS = [5, 6, 7, 8, 45]
function equippedItems (slots) { return EQUIP_SLOTS.map(i => (slots || [])[i]).filter(i => i && i.name) }
function mergeEquippedIntoMap (map, slots) { for (const i of equippedItems(slots)) map[i.name] = (map[i.name] || 0) + (i.count || 1); return map }
// 工具去重(业主截图: 多把镐两把剑斧锹重复): 每类只留最好一把随身, 多余存安全箱
const TOOL_TIER = { wooden: 1, golden: 2, stone: 3, iron: 4, diamond: 5, netherite: 6 }
function duplicateToolPlan (items) {
  const agg = aggregateItems(items)
  const byType = {}
  for (const i of agg) {
    const m = i.name.match(/^(wooden|golden|stone|iron|diamond|netherite)_(pickaxe|sword|axe|shovel|hoe)$/)
    if (!m) continue
    ;(byType[m[2]] = byType[m[2]] || []).push({ ...i, tier: TOOL_TIER[m[1]] })
  }
  const plan = []
  for (const list of Object.values(byType)) {
    list.sort((a, b) => b.tier - a.tier)
    list.forEach((i, idx) => { const surplus = i.count - (idx === 0 ? 1 : 0); if (surplus > 0) plan.push({ name: i.name, type: i.type, count: surplus }) })
  }
  return plan
}
function craftDuplicateGate (inv, item) {
  const m = String(item || '').match(/^(wooden|golden|stone|iron|diamond|netherite)_(pickaxe|sword|axe|shovel|hoe)$/)
  if (!m) return { allow: true, reason: '非工具正常合成' }
  const have = Object.entries(inv || {}).filter(([n, c]) => c > 0 && new RegExp('^(wooden|golden|stone|iron|diamond|netherite)_' + m[2] + '$').test(n))
  const best = Math.max(0, ...have.map(([n]) => TOOL_TIER[n.split('_')[0]] || 0))
  if (best >= TOOL_TIER[m[1]]) return { allow: false, reason: `已有${have.map(([n, c]) => n + 'x' + c).join(',')}不重复合成${item}, 多余存箱只留最好一把` }
  return { allow: true, reason: '升级工具可合成' }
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
  const dupTools = duplicateToolPlan(agg).filter(i => !args.category || chestCategory(i.name) === args.category)
  let cookedExcess = Math.max(0, agg.filter(i => COOKED_RE.test(i.name)).reduce((n, i) => n + i.count, 0) - 2) // 留2常备>=4存余(DeepSeek 2026-12-19, 此前常备4)
  const base = agg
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
  for (const d of dupTools) { const ex = base.find(i => i.name === d.name); if (ex) ex.count = Math.max(ex.count, d.count); else base.push(d) }
  return base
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
// 箱子汇总排序: 最近的先算(2026-12-20真机: 只取记忆前10个, 新床边箱被截掉审计食物箱少算)
function chestSummaryOrder (chests = [], pos = null, limit = 30) {
  return (Array.isArray(chests) ? chests : []).filter(c => c && c.x != null && c.z != null)
    .map(c => ({ c, d: pos ? Math.hypot(c.x - pos.x, c.z - pos.z) : 0,
      t: c.updatedAt ? Date.parse(c.updatedAt) || 0 : 0 }))
    .sort((a, b) => a.d - b.d || b.t - a.t).slice(0, limit).map(x => x.c)
}
// 计划层箱汇总与执行层同口径(2026-12-21 03:14真机: 熟羊肉箱在128格外, 计划聚合全部箱
// 反复派retrieve_material, 执行maxDist128过滤后报没存过, 血6每轮develop break清冷却死循环15分钟):
// 熟食只算128格内箱(执行取食上限), 材料取物无距离上限仍全算
function chestItemsForPlan (chests = [], pos = null, bed = null) {
  const acc = {}
  for (const c of (Array.isArray(chests) ? chests : [])) {
    if (!c || c.x == null || c.owner !== 'bot') continue // 计划只算自己箱子, 玩家/未知不自主取
    const anchor = bed || pos
    const d = anchor ? Math.hypot(c.x - anchor.x, c.z - anchor.z) : 0
    for (const [n, v] of Object.entries(c.items || {})) {
      if (!(v > 0)) continue
      if (d > BEDSIDE_CHEST_RADIUS && /^(cooked_|bread$|baked_potato$)/.test(n)) continue // Q1单一清单床边64
      acc[n] = (acc[n] || 0) + v
    }
  }
  return acc
}
function recordChestInMemory (mem, chestPos, itemsMap, note, category, owner, ownerSource) {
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
  const nextOwner = chestOwnerWriteDecision(entry.owner, owner, ownerSource)
  if (nextOwner) entry.owner = nextOwner; else delete entry.owner // 未知看完不写成自己, 旧memory无owner保持未知
  if (entry.owner === 'bot' && category && CHEST_CATEGORIES[category]) entry.category = category
  if (entry.owner !== 'bot') delete entry.category // 玩家/未知箱子不冒充营地分类箱
  if (!entry.category && entry.owner === 'bot') {
    const first = Object.keys(items)[0]
    // 空箱不默认标杂物箱: 标了杂物后食物/工具存物不认它又新建, 地上留一排空箱(截图教训); 空箱未分类可被任何分类复用收编
    if (first) entry.category = chestCategory(first)
  }
  entry.note = note || `${entry.category ? CHEST_CATEGORIES[entry.category] : '储物箱'}(${entry.owner === 'bot' ? '自己放的' : '未知归属默认玩家'}, 不是建房)`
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
    .sort((a, b) => {
      // 有位置先按距离: 2026-12-20真机食物箱在821格外、木材箱51格有熟羊肉,
      // 分类优先会舍近求远跨图取食连死; 没位置才分类优先
      if (fromPos) {
        const da = (a.x - fromPos.x) ** 2 + (a.y - fromPos.y) ** 2 + (a.z - fromPos.z) ** 2
        const db = (b.x - fromPos.x) ** 2 + (b.y - fromPos.y) ** 2 + (b.z - fromPos.z) ** 2
        if (da !== db) return da - db
      }
      return (b.category === cat) - (a.category === cat)
    })
}
// 取食顺序按最近存粮箱排, 不按固定食物名顺序(牛肉箱821格外先取=跨图送死, 2026-12-20)
const BEDSIDE_CHEST_RADIUS = 64 // DeepSeek Q6: 存粮/取食统一只认床边64格内箱, 旧远箱只顺路32
const RETRIEVE_FOODS = ['bread', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_rabbit', 'cooked_cod', 'cooked_salmon', 'baked_potato']
// 取食不锁品种(2026-12-20真机: 记忆锁cooked_mutton, 箱里实际是熟牛肉, 开箱报没有就放弃):
// 按箱内实有熟食选, 指定品种有就先取它, 没有/不够就取箱里其它熟食补满, 不死等一种
function retrieveFoodPick (actualItems = {}, wantItem = null, want = 2) {
  const entries = Object.entries(actualItems || {})
    .filter(([n, c]) => c > 0 && /^(cooked_|bread$|baked_potato$)/.test(n))
    .sort((a, b) => {
      if (a[0] === wantItem) return -1
      if (b[0] === wantItem) return 1
      const ia = RETRIEVE_FOODS.indexOf(a[0]), ib = RETRIEVE_FOODS.indexOf(b[0])
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || b[1] - a[1]
    })
  const picks = []
  let left = Math.max(1, want || 2)
  for (const [name, count] of entries) {
    if (left <= 0) break
    const take = Math.min(left, count)
    picks.push({ item: name, count: take })
    left -= take
  }
  return picks
}
function retrieveFoodOrder (mem, fromPos) {
  const bed = campBedOf(mem); const camp = bed || campPlaceOf(mem)
  const out = []
  for (const fn of RETRIEVE_FOODS) for (const c of findChestsForItem(mem, fn, fromPos)) {
    const dist = fromPos ? Math.hypot(c.x - fromPos.x, c.z - fromPos.z) : 0
    const campChest = !!(camp && Math.hypot(c.x - camp.x, c.z - camp.z) <= BEDSIDE_CHEST_RADIUS)
    out.push({ item: fn, dist, camp: campChest })
  }
  return out.sort((a, b) => a.dist - b.dist)
}
// 取食可达口径统一(DeepSeek Q6+业主迁营拍板): 床边64格内才算可取, 箱距>64先回床边不跨图取;
// 非床边旧箱只顺路32格。旧256放宽随三点收拢退役, 决策/执行/审计同口径
function retrieveFoodReachable (f = {}) { return f.camp ? f.dist <= BEDSIDE_CHEST_RADIUS : f.dist <= 32 }
// 取食走不到箱子(2026-12-20 22:05真机: 箱距约33格, noPath后800ms就烧一级脱困,
// 三级脱困约3秒全烧完, 寻路器thinkTimeout10秒还没算完/没走上新配置的路就报脱困失败):
// noPath先给寻路器算路宽限, 宽限内不计脱困; 换过脱困配置后宽限更长
function noPathEscapeDecision (st = {}) {
  const graceMs = (st.escapes || 0) > 0 ? 6000 : 4000
  const age = st.goalAgeMs || 0
  return { count: age >= graceMs, graceMs,
    reason: age >= graceMs ? `noPath已持续${Math.round(age / 1000)}秒超宽限${graceMs / 1000}秒, 计一级脱困换路`
      : `noPath才${Math.round(age / 1000)}秒, 寻路器还在算路宽限${graceMs / 1000}秒内不烧脱困` }
}
// 下落收紧口径统一: 掉2格无摔伤, 饥饿低不该把maxDropDown收紧到1(22:05饥饿7时
// tighten把2收成1, 地面2格台阶全算不出路, 取食/hunt同方向一起noPath); 只有残血才收紧
function maxDropTightenDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const cap = st.escapeActive ? ((hp <= 8 || food <= 6) ? 2 : 3) : (hp <= 8 ? 1 : 2)
  return { cap, reason: `血${hp}饥饿${food}${st.escapeActive ? '脱困窗口' : ''}下落上限${cap}格(掉2无摔伤, 饥饿低不收紧到1)` }
}
// 取食接近箱子计划: 远箱分段XZ走(固定Y+一口气33格易noPath), 段失败垂直绕行换路,
// 最后箱边多站位(自家分类箱群贴着, 正面站位被箱子卡住就换侧面站位开箱)
// 被自家床/箱群围死时手动迈出方向: 朝目标优先, 四方向依次试(寻路器起点在床/箱上算不出路)
// 树冠围困: 脱困寻路只许挖树叶/藤蔓开路, 土石建筑一律禁挖(营地在树冠里canDig关着永远noPath)
function digLeavesOnlyBlock (name) { return /_leaves$/.test(String(name || '')) || name === 'vine' }
function manualStepDirs (from = {}, target = null) {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  if (!target) return dirs
  const dx = (target.x || 0) - (from.x || 0), dz = (target.z || 0) - (from.z || 0)
  const len = Math.hypot(dx, dz) || 1
  return dirs.sort((a, b) => (b[0] * dx + b[1] * dz) / len - (a[0] * dx + a[1] * dz) / len)
}
function retrieveApproachPlan (from = {}, chest = {}) {
  const dx = (chest.x || 0) - (from.x || 0), dz = (chest.z || 0) - (from.z || 0)
  const dist = Math.hypot(dx, dz)
  const ux = dist ? dx / dist : 1, uz = dist ? dz / dist : 0
  const waypoints = []
  for (let d = 16; d < dist - 4; d += 16)
    waypoints.push({ x: Math.round((from.x || 0) + ux * d), z: Math.round((from.z || 0) + uz * d) })
  const mid = { x: (from.x || 0) + ux * dist / 2, z: (from.z || 0) + uz * dist / 2 }
  const detours = [16, -16].map(off => ({ x: Math.round(mid.x - uz * off), z: Math.round(mid.z + ux * off) }))
  const offsets = [[2, 0], [-2, 0], [0, 2], [0, -2], [3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, -2], [2, -2], [-2, 2]]
    .map(([ox, oz]) => ({ x: (chest.x || 0) + ox, z: (chest.z || 0) + oz }))
    .sort((a, b) => Math.hypot(a.x - (from.x || 0), a.z - (from.z || 0)) - Math.hypot(b.x - (from.x || 0), b.z - (from.z || 0)))
  return { dist, waypoints, detours, offsets }
}
// 在水里判定(2026-12-21 01:48真机溺水死亡114): 水面游泳时脚格是空气、
// 脚下是水、氧气满20, 旧判定要求氧气<20才算水里, 漏判后误判柱顶反复
// descend走不出边缘, 最后氧气耗尽溺水。脚下是水=脚下无实心支撑, 就是在水里,
// 与氧气满不满无关(站在实心块上时脚下是实心块, 不会误判)。
function inWaterDecision (feet, head, below) {
  return feet === 'water' || head === 'water' || below === 'water'
}
// 上岸后回水乒乓(2026-12-21隔离业主亲眼: 刚出来又跳下去一直不出来):
// moveToShore dry=true后develop把原计划sleep记成功, 下一轮又派sleep回
// 隔水118格营地床, liquidCost=3寻路直穿水面, 水里卡住hopAside/escape乱动。
// 上岸后5分钟内, 隔水远目标(>32格)不立刻回头下水, 就地躲藏/临时床;
// 近目标/无水路线/冷却过后正常走, 不把正常过河一律禁掉。
function waterReentryDecision (st = {}) {
  const since = st.sinceShoreMs == null ? Infinity : st.sinceShoreMs
  const dist = st.targetDist == null ? 0 : st.targetDist
  if (st.inWater) return { act: 'move_shore', reason: '已在水里先上岸干地, 不继续往隔水目标游' }
  if (since < 300000 && dist > 32 && st.waterOnRoute)
    return { act: 'local_shelter', reason: `刚上岸${Math.round(since / 1000)}秒, 目标距${Math.round(dist)}格且路线隔水, 不立刻跳回水里, 就地躲藏/临时床天亮再走` }
  return { act: 'go', reason: '上岸冷却已过或目标近/路线无水, 正常前往' }
}
// 水里寻路卡住熔断: 水里hopAside/escapeOnce手动迈步只会乱动耗氧,
// 卡住/绕圈/noPath直接上岸并熔断本段寻路, 交上层就地躲藏换目标。
function gotoWaterStuckDecision (st = {}) {
  if (!st.inWater || st.shoreGoto) return { act: 'continue', reason: '不在水里或上岸寻路本身, 正常脱困' }
  if (st.noPath || st.circling || (st.stuckMs || 0) > 3000)
    return { act: 'shore_abort', reason: '水里寻路卡住/绕圈, 不乱跳脱困, 先上岸熔断本段' }
  if ((st.waterMs || 0) > 45000 && (st.progress || 0) < 8)
    return { act: 'shore_abort', reason: '水里游45秒进展不足8格, 先上岸熔断本段不耗氧乱动' }
  return { act: 'continue', reason: '水里寻路仍有进展, 继续游' }
}
// 聊天乱码门禁(2026-12-21隔离截图): UTF-8中文被按GBK解码再存成字面量
// (如观看脚本问候语)发出去全是乱码。识别典型乱码字串直接拦下不发,
// 正常中文不误伤; 源头文件须以UTF-8重写。
// 岸边挖洞门禁(2026-12-21隔离截图Z字楼梯): night-hide上岸goto到达容差
// 1.6格仍在水里, 垫高放土被水拒, burrow就在岸边楼梯下挖3层封顶。
// 脚下/邻格贴水不挖洞不垫高, 先真上岸干地(脚下实心)再庇护。
// 上岸认连通陆地不认悬空单块(2026-12-21业主截图: 水里垫悬空泥土站上去当岸):
// 从候选岸块BFS连通可站立面(四方向高差<=1), 连通面积>=12才算真陆地;
// 自己垫的悬空泥土/单块岛面积1-4直接排除, 站上去也不算上岸成功。
function landComponentSize (start, isStandable = () => false, cap = 64) {
  if (!start || !isStandable(start.x, start.y, start.z)) return 0
  const seen = new Set([`${start.x},${start.y},${start.z}`]); const queue = [start]
  while (queue.length && seen.size < cap) {
    const c = queue.shift()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]])
      for (let dy = -1; dy <= 1; dy++) {
        const x = c.x + dx, y = c.y + dy, z = c.z + dz, k = `${x},${y},${z}`
        if (seen.has(k) || !isStandable(x, y, z)) continue
        seen.add(k); queue.push({ x, y, z })
        if (seen.size >= cap) break
      }
  }
  return seen.size
}
function shoreLandDecision (st = {}) {
  const size = st.landSize || 0
  if (st.ownScaffold) return { ok: false, reason: '候选是自己垫的悬空临时块, 不是岸' }
  if (size >= 12) return { ok: true, reason: `连通陆地${size}格, 是真岸` }
  return { ok: false, reason: `连通面积只有${size}格, 悬空单块/小岛不算岸, 继续找连通陆地` }
}
function shoreShelterDecision (st = {}) {
  if (st.inWater || st.belowWater) return { act: 'move_shore', reason: '庇护点仍在水里/脚下水, 先真上岸干地再垫高挖洞, 不在岸边水里挖Z字楼梯' }
  if ((st.adjacentWater || 0) > 0) return { act: 'move_inland', reason: '庇护点邻格贴水, 向内陆干地挪几格再垫高挖洞, 防挖穿进水' }
  return { act: 'shelter', reason: '干地且不贴水, 可垫高/挖洞庇护' }
}
function mojibakeChatDecision (text) {
  const t = String(text || '')
  const hits = (t.match(/[鏉鐢熷瓨鍩哄湴瑙傝窡鎴戯紝鐪嬫垜鑷繁鍙戣偛]/g) || []).length
  if (hits >= 3) return { ok: false, reason: '聊天含UTF-8/GBK乱码字面量, 拦下不发, 源文件以UTF-8重写' }
  return { ok: true, reason: '聊天编码正常' }
}
// 零进展熔断换候选(2026-12-20真机: retrieve熔断改砍树, 原木砍到80无限循环吃白天):
// 熟食<2改打猎补食, 原木已>=16不砍树, 夜里才砍树/躲藏
function zeroCooldownReplacement (plan = {}, inv = {}, isNight = false, ctx = {}) {
  const cooked = cookedFoodCount(inv)
  const logs = Object.entries(inv).filter(([n]) => /(_log|_wood)$/.test(n)).reduce((x, [, c]) => x + c, 0)
  // 2026-12-21 01:48真机: hunt自己零进展熔断, 换候选又换回hunt, 熔断形同虚设
  // 在水面反复descend失败直至溺水死亡114。熔断的动作绝不能换回它自己。
  // 08:28真机饥饿10原木79仍砍树, 让位门槛放宽到饥饿<=12。
  // 但07:28真机: 原木51+石剑+熟食0+饥饿6, hunt熔断无条件改砍树连派13步
  // 囤木耗粮、砍不到又零到账连败, 食物闭环被熔断堵死。白天饥饿紧急且
  // 原木已够、有武器能猎时熔断让位打猎换方向找食; 夜里/没武器/原木不够
  // 仍改砍树, 不重演01:48。
  if (plan.action === 'hunt') {
    const weapon = Object.keys(inv).some(n => /_(sword|axe)$/.test(n) && inv[n] > 0)
    if (!isNight && cooked < KEEP_COOKED && weapon && ctx.food != null && ctx.food <= 12) // 2026-12-21 10:30真机hunt零收获后砍树耗粮: 原木<16也不砍, hunt内烤肉前置自会补木
      return { action: 'hunt', reason: `hunt熔断让位饥饿紧急: 原木已${logs}熟食${cooked}饥饿${ctx.food}有武器, 不砍树囤木耗粮, 换方向打猎找食` }
    return { action: 'collect_log', count: 2, reason: 'hunt熔断冷却, 换砍树补材料换地方, 不换回hunt自己空转' }
  }
  if (!isNight && cooked < KEEP_COOKED) return { action: 'hunt', reason: `${plan.action}熔断冷却, 熟食${cooked}<2改打猎补食不砍树空转` }
  if (logs >= 16 && !isNight) return { action: 'hunt', reason: `${plan.action}熔断冷却, 原木已${logs}改打猎不囤木头` }
  return { action: 'collect_log', count: 2, reason: `${plan.action}熔断冷却, 换下一候选砍树补材料` }
}

const CAMP_CHEST_RADIUS = 16
const CAMP_CHEST_SLOTS = { food: [-2, -2], ore: [-1, -2], tool: [0, -2], wood: [1, -2], misc: [2, -2] }
function placeYOf (place) {
  if (!place) return null
  if (place.y != null) return Math.round(place.y)
  const m = String(place.note || '').match(/y\s*=\s*(-?\d+)/)
  return m ? +m[1] : null
}
function campPlaceOf (mem = {}) {
  if (mem.campAbandoned) return null // 2026-12-18业主拍板旧营地废弃: 不回存箱/睡觉/取箱送死, 新营地另选址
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
function campMaterialPick (inv = {}) {
  const cands = ['cobblestone', 'dirt', 'grass_block'].concat(Object.keys(inv).filter(n => /_planks$/.test(n)))
  return cands.map(n => ({ name: n, count: inv[n] || 0 })).sort((a, b) => b.count - a.count)[0] || { name: 'cobblestone', count: 0 }
}
function campAestheticDecision (st = {}) {
  const dominant = arr => {
    const counts = {}; (arr || []).filter(Boolean).forEach(n => { counts[n] = (counts[n] || 0) + 1 })
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
    return top ? { name: top[0], ratio: top[1] / Math.max(1, (arr || []).filter(Boolean).length) } : { name: null, ratio: 0 }
  }
  const floor = dominant(st.floorNames); const wall = dominant(st.wallNames)
  const funcs = st.functionalPositions || []
  const edgeAligned = funcs.length > 0 && funcs.every(p => Math.abs(p.dx) >= 2 || Math.abs(p.dz) >= 2)
  const torches = st.torchPositions || []
  const torchSym = torches.length >= 4 && [[-2, -2], [2, -2], [-2, 2], [2, 2]]
    .every(([dx, dz]) => torches.some(p => p.dx === dx && p.dz === dz))
  const missing = []
  if (floor.ratio < 0.8) missing.push(`地面材质不统一(${floor.name || '无'}${Math.round(floor.ratio * 100)}%)`)
  if (wall.ratio < 0.8) missing.push(`围墙材质不统一(${wall.name || '无'}${Math.round(wall.ratio * 100)}%)`)
  if (!edgeAligned) missing.push('箱子/工作台/熔炉/床未靠边成排')
  if (!torchSym) missing.push('火把未四角对称')
  if ((st.strayPads || 0) > 2) missing.push(`乱垫块${st.strayPads}块未清理`)
  return { ok: !missing.length, missing, floor, wall,
    reason: missing.length ? `营地观感未过关:${missing.join('、')}` : '营地观感过关:地面围墙统一材质/功能靠边/火把对称/无乱垫块' }
}

// 乱搭清理(业主截图:地形上很多乱搭方块): 临时块放下必记账, 用完必拆回收;
// 只拆自己记账的+营地周边孤柱(垫高柱特征), 绝不拆玩家建筑(不在账上/连成建筑的不碰)
const SCAFFOLD_MAT_RE = /^(dirt|grass_block|coarse_dirt|cobblestone|cobbled_deepslate|stone|netherrack|gravel|sand|tuff|andesite|diorite|granite)$|_planks$|(_log|_wood)$/
const PERMANENT_KINDS = new Set(['camp','house','chest','table','furnace','bed','torch','wall','floor','permanent'])
function scaffoldRecordDecision (st = {}) {
  if (PERMANENT_KINDS.has(st.kind)) return { record: false, reason: '永久建筑/功能块不记临时账, 不清理' }
  if (/(chest|barrel|_bed$|crafting_table|furnace|smoker|blast_furnace|torch$|door$)/.test(st.name || '')) return { record: false, reason: '功能块不记临时账' }
  if (!SCAFFOLD_MAT_RE.test(st.name || '')) return { record: false, reason: '非垫块材质不记账' }
  return { record: true, reason: `临时块${st.name}(${st.kind || 'temp'})记账, 用完必拆回收` }
}
function scaffoldCleanupDecision (entries = [], ctx = {}) {
  const now = ctx.now || Date.now(); const radius = ctx.radius || 24
  const list = (entries || []).filter(e => e && e.x != null).filter(e => {
    if (ctx.center && Math.hypot(e.x - ctx.center.x, e.z - ctx.center.z) > radius) return false
    if (ctx.botPos && e.x === Math.floor(ctx.botPos.x) && e.z === Math.floor(ctx.botPos.z) && e.y >= Math.floor(ctx.botPos.y) - 1) return false // 脚下/身上支撑不拆
    const age = now - (e.at || now)
    return e.done || age > (ctx.maxAgeMs || 10 * 60000) || ctx.force
  }).sort((a, b) => (b.y - a.y) || ((a.at || 0) - (b.at || 0))) // 先拆高处防悬空
  return { list: list.slice(0, ctx.limit || 32), total: list.length,
    reason: list.length ? `清理自己记账临时块${list.length}块(只拆账上, 不碰玩家建筑)` : '账上无待清理临时块' }
}
// 旧乱搭孤柱识别(记账前放的): 营地周边单列2-4高垫块材质柱, 顶上无建筑连接, 不在营地墙/地面
function scaffoldHeuristicDecision (st = {}) {
  const col = st.column || []
  if (col.length < 2 || col.length > 4) return { clean: false, reason: '高度不像垫高柱' }
  if (col.some(n => /(_log|_wood)$/.test(n || ''))) return { clean: false, reason: '原木多半天然树干, 不当孤柱挖(13:55黄昏误挖树耽误回营)' }
  if (!col.every(n => SCAFFOLD_MAT_RE.test(n || ''))) return { clean: false, reason: '材质不全是垫块, 可能玩家建筑不拆' }
  if (st.inCampStructure) return { clean: false, reason: '营地墙/地面结构不拆' }
  if ((st.adjacentStructure || 0) >= 2) return { clean: false, reason: '与建筑相连, 可能玩家建筑不拆' }
  if (st.hasFunctional) return { clean: false, reason: '带功能块不拆' }
  return { clean: true, reason: `孤立垫高柱${col.length}高(${col[0]})判定自己乱搭, 清理回收` }
}

function campBuiltDecision (st = {}) {
  const flat = st.flatColumns || 0; const perimeter = st.perimeter || 0
  const missing = []
  // 营地先能活: 平整/围墙/观感不挡建成, 床+箱先活下来再慢慢修
  if (!st.chestNear) missing.push('分类箱')
  if (!st.bedOk) missing.push('营地床')
  return { built: !missing.length, missing,
    reason: missing.length ? `营地未真建成缺:${missing.join('、')}` : '营地平整围墙实床+观感过关真建成' }
}
// 营地床坐标结构化记忆: campBed > 家的床 > 营地条目bed字段 > 床/重生点地点(须在营地32格内, 野床不冒充营地床)
function campBedOf (mem = {}) {
  // 旧营地废弃只否旧营地来源(home/camp/place); recordCampBed 记录的自有新床是新营地种子, 必须认
  // (2026-12-20实证: 新床放下睡设重生后审计campBed仍False, 会重复猎羊毛做第二张)
  if (mem.campAbandoned) {
    const b = mem.campBed
    return (b && b.x != null && b.z != null && b.at)
      ? { x: Math.round(b.x), y: placeYOf(b), z: Math.round(b.z), source: 'campBed' } : null
  }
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
  // 迁营: 旧床不拆留备用重生点(Q1), 新床成为campBed, 存粮锚点随之切新床
  const prevBed = mem.campBed
  if (prevBed && prevBed.x != null && Math.hypot(prevBed.x - bed.x, prevBed.z - bed.z) > 8) {
    mem.backupBed = { x: Math.round(prevBed.x), y: prevBed.y == null ? null : Math.round(prevBed.y),
      z: Math.round(prevBed.z), name: prevBed.name || null, at: prevBed.at || bed.at }
    if (!Array.isArray(mem.places)) mem.places = []
    const bp = mem.places.find(x => x && x.category === 'backup_bed')
    const bpVal = { name: 'backup_bed', category: 'backup_bed', x: mem.backupBed.x, y: mem.backupBed.y,
      z: mem.backupBed.z, note: '迁营旧床留备用不拆, 旧箱顺路取', at: bed.at }
    if (bp) Object.assign(bp, bpVal); else mem.places.push(bpVal)
    const campMove = mem.places.find(x => x && x.category === 'survival_base')
    if (campMove && Math.hypot(campMove.x - bed.x, campMove.z - bed.z) > 64)
      Object.assign(campMove, { x: bed.x, y: bed.y, z: bed.z, at: bed.at,
        note: '迁营新营地: 猎区旁新床立营, 床/安全箱/火把先活, 旧床备用旧箱顺路' })
  }
  mem.campBed = bed; mem.anchorMigratedAt = new Date().toISOString()
  if (!Array.isArray(mem.places)) mem.places = []
  if (mem.campAbandoned) {
    // 废弃旧营地后放下的自有床=新营地种子: 清废弃标记并立新营地, 旧营地条目不复活
    mem.campAbandoned = false
    mem.places = mem.places.filter(x => !(x && (x.category === 'survival_base' || x.category === 'home')))
    mem.places.push({ name: '生存基地', category: 'survival_base', x: bed.x, y: bed.y, z: bed.z,
      note: '新营地: 自有床立营, 床/安全箱/火把先活', bed: { x: bed.x, y: bed.y, z: bed.z }, at: bed.at })
  }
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
function chestIsOwn (c) { return !!c && c.owner === 'bot' } // 未标记默认玩家, 不靠note猜
function campChestCandidates (mem = {}, category, camp) {
  if (!camp) return []
  return (Array.isArray(mem.chests) ? mem.chests : [])
    .filter(c => c && c.owner === 'bot' && c.x != null && Math.hypot(c.x - camp.x, c.z - camp.z) <= CAMP_CHEST_RADIUS) // 存粮只复用自己箱子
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
// 存粮锚点收拢(2026-12-20真机: 床边箱51格/锚点漂到156格, 床箱不同址取食跨图连死):
// 自有床=campBed是新营地种子, 锚点优先向床收拢, 不随机器人位置漂移; 无床才营地/安全箱
function storeAnchorOf (mem = {}) {
  const bed = campBedOf(mem)
  if (bed) return { name: '新营地', category: 'survival_base', x: bed.x, y: bed.y, z: bed.z, bed: { x: bed.x, y: bed.y, z: bed.z }, source: 'campBed' }
  return campPlaceOf(mem) || (mem.safeChest && mem.safeChest.x != null
    ? { name: '安全箱', x: Math.round(mem.safeChest.x), y: placeYOf(mem.safeChest), z: Math.round(mem.safeChest.z), source: 'safeChest' } : null)
}
// 存箱回床距离(2026-12-20 08:16真机: 猎区离床>128就地建箱存3, 床边审计0,
// 又造一个沉没箱, 第二轮永远不成立): 白天血够回床边存放宽到512格,
// 夜里/残血才就地安全箱保命, 不为存粮跨夜怪区
function storeAnchorChoice (st = {}) {
  const dist = st.dist == null ? 999 : st.dist
  if (st.source !== 'campBed') return { useAnchor: dist <= 64, reason: dist <= 64 ? '旧营地64格内回存' : '旧营地>64就地安全箱' }
  if (dist <= 128) return { useAnchor: true, reason: '床边128格内回床存' }
  if (!st.isNight && (st.hp == null || st.hp >= 14) && dist <= 512) {
    return { useAnchor: true, reason: `白天血${Math.round(st.hp == null ? 20 : st.hp)}够, 离床${Math.round(dist)}格也回床边存, 不就地造沉没箱` }
  }
  return { useAnchor: false, reason: st.isNight ? '夜里离床远就地安全箱保命, 天亮顺路取' : '残血/超512格就地安全箱, 不跨图送死' }
}
// 床边箱位(2026-12-20真机: 床边2格内全被草/地形占, 固定槽位没空位连败):
// 半径扩到6仍床箱同址, 可替换植物算空位, 优先离固定槽位近
const CHEST_SPOT_REPLACEABLE = /^(air|cave_air|short_grass|tall_grass|fern|large_fern|snow|dead_bush|poppy|dandelion|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|allium|blue_orchid|pink_petals|leaf_litter|moss_carpet|vine|glow_lichen)$|(_flower|_tulip)$/
function chestSpotCandidateOk (blkName, belowName) {
  return CHEST_SPOT_REPLACEABLE.test(blkName || '') && !!belowName &&
    !CHEST_SPOT_REPLACEABLE.test(belowName) && !/^(water|lava|chest|barrel)$/.test(belowName) && !/_bed$/.test(belowName)
}
// 床边全被树叶/土占时清一格放箱(2026-12-20 05:34真机熟食6固定槽位没空位连败,
// 零进展熔断改砍树循环): 只清天然软方块, 人造/床/箱/原木不碰, 清完同址放箱
function chestSpotClearableOk (blkName, belowName) {
  return /(_leaves$|^(dirt|grass_block|coarse_dirt|podzol|mycelium|rooted_dirt|mud|clay|moss_block)$)/.test(blkName || '') &&
    !!belowName && !CHEST_SPOT_REPLACEABLE.test(belowName) &&
    !/^(water|lava|chest|barrel)$/.test(belowName) && !/_bed$/.test(belowName)
}
function campChestOffsets (category, radius = 6) {
  const [sx, sz] = CAMP_CHEST_SLOTS[category] || [2, -2]
  const offsets = []
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
    if (dx === 0 && dz === 0) continue
    offsets.push([dx, dz, Math.hypot(dx - sx, dz - sz)])
  }
  return offsets.sort((a, b) => a[2] - b[2] || Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]))
}
function chestStoreDecision (mem = {}, category, campOverride) {
  // 锚点一致(2026-12-20 05:34真机: 离床>128存箱切本地安全箱, 槽位判定却仍用远床,
  // 未加载区块blockAt为空判定没空位连败熟食清零): 调用方选定锚点就全程用它
  const camp = campOverride || storeAnchorOf(mem)
  if (!camp) return { ok: false, action: 'refuse', camp: null, reason: '还没安全箱锚点' }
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
const KEEP_COOKED = 2 // DeepSeek 2026-12-19: 留2常备(此前常备4), >=4立刻存余, 死亡只掉身上
const STORE_COOKED_TRIGGER = 4
// 身上熟食=常备粮(留2就是拿来吃的), 箱里才是储备; 旧储备线16口径已废(2026-12-20 08:35真机血18饥饿17熟食2 eat连败12次)
// 吃的时机: 饥饿<=12(牛排顶满) 或 受伤且饥饿<18(顶到18+回血); 满血饥饿13-17不浪费, 返回noop不连败空转
function eatCookedDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp, food = st.food == null ? 20 : st.food, cooked = st.cooked || 0
  if (cooked <= 0) return { eat: false, noop: false, reason: '身上没熟食' }
  if (food >= 18) return { eat: false, noop: true, reason: `饥饿${food}>=18够回血, 常备熟食${cooked}留着不浪费` }
  if (food <= 12) return { eat: true, reason: `饥饿${food}<=12吃常备熟食顶满, 吃完猎/取箱补常备2` }
  if (hp < 20) return { eat: true, reason: `血${Math.round(hp)}受伤饥饿${food}<18, 吃常备熟食顶到18+回血, 常备就是拿来吃的不是储备线` }
  return { eat: false, noop: true, reason: `满血饥饿${food}常备熟食${cooked}等饥饿<=12再吃, 不浪费也不连败` }
}
// 吃食反射口径与eat执行层一致(2026-12-21 01:06真机: 饥饿12只有生羊肉1,
 // 反射按FOODS含生肉反复打断develop去eat, eat却拒吃生肉报没吃的,
 // generation++把挖圆石合熔炉打断, 每5秒一轮 hunt永远烤不了):
 // 只有现在真能吃下去的才触发反射打断; 生肉留着烤, 饥饿<=6才应急吃生肉
function eatReflexDecision (st = {}) {
  const inv = st.inventory || {}
  const hp = st.hp == null ? 20 : st.hp, food = st.food == null ? 20 : st.food
  const eatFood = st.eatFood == null ? 12 : st.eatFood
  if (!(food <= eatFood || (hp < 16 && food < 18)))
    return { eat: false, reason: `饥饿${food}血${Math.round(hp)}没到吃食反射时机, 不打断发育` }
  const small = countOf(inv, /^(bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|potato|cookie|pumpkin_pie)$/)
  const cooked = cookedFoodCount(inv)
  const raw = countOf(inv, RAW_MEAT_RE)
  const rotten = inv.rotten_flesh || 0
  if (small > 0) return { eat: true, reason: `饥饿${food}有现成食物, 本地反射立刻吃不走大模型等待` }
  if (eatCookedDecision({ hp, food, cooked }).eat)
    return { eat: true, reason: `饥饿${food}吃常备熟食顶满回血, 本地反射立刻吃` }
  if (food <= 6 && raw > 0) return { eat: true, reason: `饥饿${food}<=6饿极, 应急吃生肉保命不饿死` }
  if ((food <= 6 || (hp <= 12 && cooked === 0)) && rotten > 0)
    return { eat: true, reason: `饥饿${food}血${Math.round(hp)}没别的食物, 腐肉应急保命` }
  if (raw > 0) return { eat: false, reason: `饥饿${food}只有生肉${raw}块留着烤熟, 不反射打断挖石合熔炉去eat空转` }
  return { eat: false, reason: `饥饿${food}背包没现在能吃的, 不反射打断找食发育` }
}
function foodReserveStatus (inv, chestFood = 0) {
  const cooked = cookedFoodCount(inv)
  return { cooked, chestFood, carryOk: cooked >= KEEP_COOKED, chestOk: chestFood > 0, ok: cooked >= KEEP_COOKED }
}
// 存粮硬规则: 熟食>=4留2存余没箱建箱, 压过普通动作只被flee/eat打断;
// 我方保留: 怪<8格先flee、夜里怪<12格暂缓(建箱站桩挨打), 其余夜里也存不拖到天亮
function storeFoodDecision (st = {}) {
  const cooked = st.cooked || 0
  const hostileDist = st.hostileDist == null ? 999 : st.hostileDist
  if (cooked < STORE_COOKED_TRIGGER) return { store: false, keep: KEEP_COOKED, excess: 0, reason: `熟食${cooked}<4不触发存箱` }
  if (st.packedForTravel) return { store: false, keep: KEEP_COOKED, excess: cooked - KEEP_COOKED, reason: '已打包赶路不沿途放箱' }
  if (hostileDist < 8) return { store: false, fleeFirst: true, keep: KEEP_COOKED, excess: cooked - KEEP_COOKED, reason: '怪贴脸先flee, 存箱让保命' }
  if (st.isNight && hostileDist < 12) return { store: false, keep: KEEP_COOKED, excess: cooked - KEEP_COOKED, reason: '夜里怪近暂缓建箱站桩, 怪散立刻存' }
  if (!st.hasChest && st.woodAvailable != null && st.woodAvailable < 12) return { store: false, needWood: Math.ceil((12 - st.woodAvailable) / 4), keep: KEEP_COOKED, excess: cooked - KEEP_COOKED, reason: `熟食${cooked}要存但没箱木料不够(板当量${st.woodAvailable}/12), 先砍树凑箱子不空转store` }
  return { store: true, keep: KEEP_COOKED, excess: cooked - KEEP_COOKED,
    reason: `熟食${cooked}>=4留2常备存${cooked - KEEP_COOKED}进安全箱记清单, 没箱就地建箱, 不全背身上死亡清零` }
}
// 床硬规则: 背包有床且无实床记录立刻放+睡+记campBed禁回收, 只被贴脸怪打断
function bedPlaceDecision (st = {}) {
  const hostileDist = st.hostileDist == null ? 999 : st.hostileDist
  if (!st.hasBedItem) return { place: false, reason: '背包没床' }
  if (st.campBedKnown && !st.relocate) return { place: false, reason: '已有实床记录不重复放' }
  if (st.y != null && st.y < 55) return { place: false, reason: '地下不放床防重生陷阱, 回地面再放' }
  if (hostileDist < 8) return { place: false, fleeFirst: true, reason: '怪贴脸先flee再放床' }
  return { place: true, relocate: !!st.relocate,
    reason: st.relocate ? '迁营新床已合成立刻在猎区旁放+睡设重生, 旧床留备用不拆, 存粮锚点切新床'
      : '床已合成立刻就地放+睡设重生+记campBed禁回收, 不带床打猎下矿一起掉' }
}
// 重生先远离: 血<15或怪贴脸先走路上做木剑; 血>=15无怪先木剑再走
function respawnEscapeDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const hostileDist = st.hostileDist == null ? (st.hostileNear ? 8 : 999) : st.hostileDist
  if (!st.justRespawned && !st.campUnsafe) return { act: 'none', reason: '非重生/不安全区' }
  if (hp < 15 || hostileDist < 8) return { act: 'flee_then_sword', reason: `重生血${Math.round(hp)}${hostileDist < 8 ? '怪贴脸' : ''}先疾跑远离怪区, 路上顺手砍树做木剑不原地磨` }
  if (!st.hasWeapon) return { act: 'sword_then_flee', reason: '重生血够无怪先砍树做木剑再远离换区' }
  return { act: 'flee', reason: '重生有武器血够直接远离不安全区换区发育' }
}

// 死亡重建先合木剑+木镐再砍(2026-12-20 18:08-18:17真机: 取食挂起说做木剑,
// 实际连砍11棵攒原木43+木板12+工作台始终没合剑镐, 箱距283->307越砍越远):
// 木料够就原地分步合成(木板->工作台->木棍->木剑->木镐), 不够只砍差额原木就停,
// 绝不无上限collect_log囤木头。hasSword含斧等武器口径由调用方传。
function rebuildWoodToolsDecision (st = {}) {
  const needSword = !st.hasSword, needPick = !st.hasPickaxe
  if (!needSword && !needPick) return null
  const samePlanks = st.samePlanks || 0, logs = st.logs || 0, stick = st.stick || 0
  const tableNeed = (st.hasTable || st.tableNear) ? 0 : 4
  const stickNeed = stick >= (needSword ? 1 : 0) + (needPick ? 2 : 0) ? 0 : 2
  const plankNeed = tableNeed + stickNeed + (needSword ? 2 : 0) + (needPick ? 3 : 0)
  const logPlanks = st.logPlanksItem || 'oak_planks'
  if (samePlanks < plankNeed) {
    if (logs > 0) return { action: 'craft', item: logPlanks, count: 4,
      reason: `重建缺剑镐原木${logs}同种木板${samePlanks}/${plankNeed}, 先原地合木板再合木剑木镐, 不再砍树囤木头远离箱子` }
    return { action: 'collect_log', count: Math.ceil((plankNeed - samePlanks) / 4),
      reason: `重建缺剑镐同种木板${samePlanks}/${plankNeed}无原木, 只砍差额${Math.ceil((plankNeed - samePlanks) / 4)}原木就停合木剑木镐, 不连砍漂移远离箱子` }
  }
  if (tableNeed) return { action: 'craft', item: 'crafting_table', reason: '重建木板够先合工作台, 再木棍木剑木镐, 不砍树' }
  if (stickNeed) return { action: 'craft', item: 'stick', count: 4, reason: '重建木板够先合木棍, 再木剑木镐, 不砍树' }
  if (needSword) return { action: 'craft', item: 'wooden_sword', reason: '重建材料齐立刻合木剑, 再合木镐, 不砍树囤木头' }
  return { action: 'craft', item: 'wooden_pickaxe', reason: '重建已有武器材料齐立刻合木镐, 不砍树囤木头' }
}

// 取食挂起+前置子目标(DeepSeek 2026-12-20 Q1): 门禁不是拒绝, 是排队;
// 夜里等天亮/无武器先木剑/血<14先近采回血, 条件满足下一轮自然回来取
function retrieveFoodDecision (st = {}) {
  const cooked = st.cooked || 0, chestFood = st.chestFood || 0
  const dist = st.chestFoodDist == null ? 0 : st.chestFoodDist
  const hp = st.hp == null ? 20 : st.hp, food = st.food == null ? 20 : st.food
  if (cooked >= KEEP_COOKED || chestFood <= 0) return { action: null, pendingGoal: null, reason: '常备够/箱里没粮不取食' }
  if (st.hostileNear) return { action: 'flee', pendingGoal: 'retrieve_food', subgoal: 'escape_hostile',
    reason: '取食目标挂起: 怪近先撤, 怪散回来取箱粮' }
  if (hp < 14) return { action: st.isNight ? 'hide' : 'hunt', pendingGoal: 'retrieve_food', subgoal: 'heal_to_14',
    reason: `取食目标挂起: 血${Math.round(hp)}<14先${st.isNight ? '躲藏' : '就近采食'}回血到>=14再去取箱粮, 不残血跨怪区` }
  if (st.isNight && food > 6 && dist > 16) return { action: 'hide', pendingGoal: 'retrieve_food', subgoal: 'wait_dawn',
    reason: `取食目标挂起: 夜里箱距${Math.round(dist)}格>16先躲/地洞, 天亮去取, 不是不取` }
  if ((!st.hasWeapon || st.hasPickaxe === false) && dist > 24) {
    // 挂起子目标必须真合剑镐: 木料够原地合成, 不够只砍差额, 不连砍漂移远离箱(18:17箱距283->307)
    const rb = rebuildWoodToolsDecision({ ...st, hasSword: !!st.hasWeapon, hasPickaxe: st.hasPickaxe !== false })
    if (rb) return { ...rb, pendingGoal: 'retrieve_food', subgoal: 'make_wooden_sword',
      reason: `取食目标挂起: ${!st.hasWeapon ? '无武器' : '无镐'}箱距${Math.round(dist)}格>24先合齐木剑木镐再回床边取, 不空手跨怪区; ${rb.reason}` }
  }
  const maxDist = st.bedsideChest ? BEDSIDE_CHEST_RADIUS : 32 // Q6统一床边64, 旧箱顺路32
  if (dist > maxDist) return st.bedsideChest
    ? { action: 'camp', pendingGoal: 'retrieve_food', subgoal: 'return_bedside',
        reason: `取食目标挂起: 床边箱距${Math.round(dist)}格>64不算可取, 先回床边再取, 不跨图取食` }
    : { action: null, pendingGoal: 'retrieve_food', subgoal: 'old_chest_sunk',
        reason: `旧箱粮距${Math.round(dist)}格>32是沉没成本, 不专门跑, 路过顺路取` }
  return { action: 'retrieve_food', pendingGoal: null, subgoal: null,
    reason: `身上熟食${cooked}<2常备, 箱距${Math.round(dist)}格(床边64内)白天/安全取食补常备2到账` }
}
// 床箱同址口径(Q6): 只认床边64格内箱粮为营地存粮, 旧远箱粮不算验收数;
// 路过旧箱24格内顺路可取(nearFood), 不专门跑
function campChestFoodOf (mem = {}, botPos = null) {
  const bed = campBedOf(mem); const camp = bed || campPlaceOf(mem)
  let campFood = 0, nearFood = 0, nearestDist = null
  for (const c of (Array.isArray(mem.chests) ? mem.chests : [])) {
    if (!c || c.x == null || c.owner !== 'bot') continue // 箱粮只算自己箱子
    const n = Object.entries(c.items || {}).filter(([k]) => /^(cooked_|bread|baked_potato)/.test(k)).reduce((x, [, v]) => x + v, 0)
    if (!n) continue
    const dCamp = camp ? Math.hypot(c.x - camp.x, c.z - camp.z) : 9999
    const dBot = botPos ? Math.hypot(c.x - botPos.x, c.z - botPos.z) : 9999
    if (dCamp <= BEDSIDE_CHEST_RADIUS) campFood += n
    if (dBot <= 24) nearFood += n
    if (dCamp <= BEDSIDE_CHEST_RADIUS || dBot <= 24) nearestDist = nearestDist == null ? dBot : Math.min(nearestDist, dBot)
  }
  return { campFood, nearFood, chestFood: campFood, chestFoodDist: nearestDist, bedKnown: !!bed, bedsideChest: campFood > 0 && campFood >= nearFood }
}
// ===== DeepSeek 2026-12-21 五条(业主拍板停真机转隔离服后落实) =====
// 1 取食双证: 背包熟食净增 + 吃后饥饿实涨, 缺一不算食物闭环到账。
//    取食本身只认背包差分(饥饿要吃下去才涨), 六步验收在取后吃1合并双证。
function retrieveFoodProofDecision (st = {}) {
  const before = st.beforeInv || {}, after = st.afterInv || {}
  const invGain = Object.entries(after)
    .filter(([n]) => /^(cooked_|bread$|baked_potato$)/.test(n))
    .reduce((x, [n, c]) => x + Math.max(0, c - (before[n] || 0)), 0)
  const foodGain = (st.foodAfter == null || st.foodBefore == null) ? null : st.foodAfter - st.foodBefore
  const invOk = invGain > 0
  const foodOk = foodGain != null && foodGain > 0
  return { ok: invOk && foodOk, invGain, foodGain, invOk, foodOk,
    reason: invOk && foodOk ? `取食双证齐: 背包熟食+${invGain}, 饥饿实涨+${foodGain}`
      : `取食双证未齐: 背包熟食${invOk ? '+' + invGain : '无净增'}, 饥饿${foodGain == null ? '未测' : (foodOk ? '+' + foodGain : '未涨')}, 不算闭环到账` }
}
// 1b 箱清单单一源: 只认主锚(最新床)64格内箱, 存/取/审计共用这一份, 不维护第二份。
function bedsideChestList (mem = {}) {
  const bed = campBedOf(mem); const camp = bed || campPlaceOf(mem)
  if (!camp) return { anchor: null, chests: [], items: {}, cooked: 0 }
  const chests = (Array.isArray(mem.chests) ? mem.chests : [])
    .filter(c => c && c.owner === 'bot' && c.x != null && Math.hypot(c.x - camp.x, c.z - camp.z) <= BEDSIDE_CHEST_RADIUS) // 床边清单只认自己箱子
  const items = {}
  for (const c of chests) for (const [n, v] of Object.entries(c.items || {}))
    if (v > 0) items[n] = (items[n] || 0) + v
  const cooked = Object.entries(items)
    .filter(([n]) => /^(cooked_|bread$|baked_potato$)/.test(n)).reduce((x, [, v]) => x + v, 0)
  return { anchor: camp, chests, items, cooked }
}
// 2 保命仲裁器: 威胁统一排序, 一次只输出一个保命动作。
//    合并: 残血不派flee+掩体看近战(有没有威胁/威胁是什么);
//    抢占合并: 庇护/hunt内层进行中普通动作不抢占, 除非更高优先级威胁;
//    水里撤退单独保留(特殊场景)。
const SAFETY_PRIORITY = { lava: 100, creeper: 95, melee_face: 90, water: 85, ranged: 80,
  low_hp_hostile: 75, hungry_eat: 60, night_hide: 50 }
function safetyArbiterDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp, food = st.food == null ? 20 : st.food
  const threats = []
  if (st.inLava || st.onFire) threats.push({ kind: 'lava', act: 'flee', priority: SAFETY_PRIORITY.lava, reason: '岩浆/着火立刻撤' })
  if (st.creeperDist != null && st.creeperDist < 7) threats.push({ kind: 'creeper', act: 'flee', priority: SAFETY_PRIORITY.creeper, reason: `苦力怕${Math.round(st.creeperDist)}格<7先退引爆距离` })
  if (st.meleeDist != null && st.meleeDist < 4) {
    const canFight = hp >= 16 && st.hasSword && (st.hostileCount || 1) <= 1 && !st.rangedNear && !st.inWater
    threats.push({ kind: 'melee_face', act: canFight ? 'fight' : 'flee', priority: SAFETY_PRIORITY.melee_face,
      reason: canFight ? `近战怪${Math.round(st.meleeDist)}格贴脸血够有剑单个, 打` : `近战怪${Math.round(st.meleeDist)}格贴脸, 掩体挡不住先拉开` })
  }
  if (st.inWater && (st.meleeDist != null && st.meleeDist <= 16 || st.rangedNear))
    threats.push({ kind: 'water', act: 'flee', priority: SAFETY_PRIORITY.water, reason: '水里遇怪先撤上岸再打(单独保留)' })
  if (st.rangedNear || (st.rangedDist != null && st.rangedDist <= 24 && st.rangedShaded !== false)) {
    // 掩体判定同时看远程+近战: 近战<6不躲掩体; 残血才躲, 血够撤换区
    const cover = coverHideDecision({ hp, food, nearestMeleeDist: st.meleeDist })
    threats.push({ kind: 'ranged', act: cover.hide ? 'hide' : 'flee', priority: SAFETY_PRIORITY.ranged,
      reason: `远程怪在场: ${cover.reason}` })
  }
  if (hp <= 8 && (st.meleeDist != null && st.meleeDist <= 16 || st.rangedNear))
    threats.push({ kind: 'low_hp_hostile', act: 'flee', priority: SAFETY_PRIORITY.low_hp_hostile, reason: `残血${Math.round(hp)}怪近先撤, 无怪不派flee站桩` })
  if (food <= 6 && st.hasEdible) threats.push({ kind: 'hungry_eat', act: 'eat', priority: SAFETY_PRIORITY.hungry_eat, reason: `饥饿${food}有现成食物立刻吃` })
  // 饥饿<=2离天亮还远时hide等天亮必饿到掉血(2026-12-21 12:08真机饥饿0血20->5),
  // 不再派hide, 交develop紧急夜猎搏一把; 天亮临近(tod>=21500)才躲完最后一段
  if (st.isNight && food <= 6 && (food >= 3 || (st.timeOfDay != null && st.timeOfDay >= 21500)) && !st.hasEdible && !st.preyNear)
    threats.push({ kind: 'night_hide', act: 'hide', priority: SAFETY_PRIORITY.night_hide, reason: '夜里饿没食没猎物先庇护天亮找食' })
  threats.sort((a, b) => b.priority - a.priority)
  const top = threats[0] || null
  // 抢占合并规则: 保命/庇护/hunt内层进行中, 只有更高优先级威胁能抢占
  const current = st.currentAction || null
  const currentPriority = st.currentPriority == null
    ? (['hide', 'respawn_safe'].includes(current) ? SAFETY_PRIORITY.night_hide
      : current === 'hunt' ? 40 : ['flee', 'fight', 'eat'].includes(current) ? 70 : 0)
    : st.currentPriority
  if (!top) return { act: null, priority: 0, threats, preempt: false, reason: '无威胁, 不派保命动作(残血无怪不flee站桩)' }
  const preempt = !current || top.priority > currentPriority
  return { act: top.act, kind: top.kind, priority: top.priority, threats, preempt,
    reason: preempt ? `保命仲裁: ${top.reason} -> 唯一动作${top.act}(优先级${top.priority})`
      : `保命仲裁: ${top.reason}, 但当前${current}(优先级${currentPriority})不被低优先级抢占, 先做完` }
}
// 3 主锚唯一: 主锚永远最新床, 旧床只备用不派回营; 迁锚三齐+30分钟冷却防乒乓。
function mainAnchorDecision (mem = {}, st = {}) {
  const main = campBedOf(mem)
  const backup = (mem.backupBed && mem.backupBed.x != null) ? mem.backupBed : null
  const now = st.now == null ? Date.now() : st.now
  const lastMigrate = mem.anchorMigratedAt ? Date.parse(mem.anchorMigratedAt) : null
  const cooldownOk = lastMigrate == null || now - lastMigrate >= 1800000
  const chestFood = st.chestFood64 == null ? bedsideChestList(mem).cooked : st.chestFood64
  const dist = st.distFromMain == null ? null : st.distFromMain
  const migrate = !!main && chestFood === 0 && dist != null && dist > 128 && !!st.preyEvidence && cooldownOk
  return { main, backup, migrate, cooldownOk, chestFood64: chestFood,
    reason: !main ? '无主锚床, 先立床'
      : migrate ? `迁锚: 主锚64格箱粮0+离主锚${Math.round(dist)}格>128+新点有猎物证据+冷却已过, 新床成唯一主锚旧床降备用`
      : `主锚唯一(最新床), 旧床只备用不派回营; 迁锚未齐(箱粮${chestFood}/离主锚${dist == null ? '未知' : Math.round(dist) + '格'}/猎物证据${!!st.preyEvidence}/冷却${cooldownOk ? '已过' : '未过'})` }
}
// 4 拴绳256: hunt搜索拴绳统一256格一夜验证(零收获主因拴绳截断96格),
//    夜里/残血仍收紧保命, 不无条件放宽送死。
const HUNT_LEASH = 256
function huntLeashDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp, food = st.food == null ? 20 : st.food
  if (st.isNight) return { leash: 96, reason: '夜里拴绳收紧96保命, 不扩圈夜猎' }
  if (hp <= 8) return { leash: 96, reason: `残血${Math.round(hp)}拴绳收紧96, 先保命回血` }
  if (food <= 6 && !st.preyEvidence) return { leash: 128, reason: `饥饿${food}无猎物证据拴绳128, 不远搜耗粮饿死` }
  return { leash: HUNT_LEASH, reason: `白天血${Math.round(hp)}饥饿${food}拴绳256, 搜索不被96格截断在无猎区` }
}
// 5 flying日志: 踢出时记踢出前最后技能+同步扫描类型, 用日志证伪不猜。
function flyingKickLogDecision (st = {}) {
  const reasonText = String(st.reason || '')
  const flying = /flying|飞行/i.test(reasonText)
  return { flying,
    line: `[flying-kick] flying=${flying} lastSkill=${st.lastSkill || '无'} lastPlan=${st.lastPlanAction || '无'} syncScan=${st.syncScan || '无'} reason=${reasonText.slice(0, 120)}`,
    reason: flying ? 'flying踢出已记最后技能与同步扫描, 跑一夜看关联' : '非flying踢出, 同样记最后技能备查' }
}
// 技能执行层零进展熔断(Q3): 同技能+args连续ok=false且detail无实质变化、
// 背包/血/饥饿/位置没变, 连续3次熔断换下一候选, 不靠派发层纸面判断
function zeroProgressKey (plan = {}) { return `${plan.action || ''}:${plan.item || plan.ore || ''}` }
function zeroProgressDecision (prev, curr) {
  if (!curr || curr.gain === true || (curr.ok && curr.gain !== false)) return { streak: 0, circuitOpen: false, reason: '有进展清零' }
  const norm = d => String(d || '').replace(/-?\d+(\.\d+)?/g, '#').slice(0, 80)
  // 2026-12-21 07:10真机: collect_log砍不到树改wander, 到达报ok=true但原木零到账,
  // 位置/饥饿每轮都变使旧same判定永远第1次, 反复翻崖耗粮14->11。目标物零到账
  // (gain=false)只认同key连计, 位移/掉饥饿/到达文案都不冒充进展; 到账才清零。
  const same = prev && prev.key === curr.key && (curr.gain === false && prev.gain === false ||
    (norm(prev.detail) === norm(curr.detail) &&
    prev.invTotal === curr.invTotal && prev.hp === curr.hp && prev.food === curr.food &&
    Math.hypot((prev.x || 0) - (curr.x || 0), (prev.z || 0) - (curr.z || 0)) < 2))
  const streak = same ? (prev.streak || 1) + 1 : 1
  return { streak, circuitOpen: streak >= 3,
    reason: streak >= 3 ? `${curr.key}连续${streak}次零进展熔断, 换下一候选不空转` : `${curr.key}零进展第${streak}次` }
}
// 目标物到账才算进展(2026-12-20真机: collect_stone挖土/丢垃圾/补墙吃圆石使背包总量变化,
// 被误判有进展清熔断, 圆石零到账连败循环): 只认与动作相关的物品净增
function zeroProgressGain (plan = {}, before = {}, after = {}, move = {}) {
  // DeepSeek Q7: hunt追猎位移算进展, 不把正在追猎误判空转熔断; 普通位移不冒充
  if ((plan.action || '') === 'hunt' && move.chasing && (move.dist || 0) >= 4) return true
  const gainOf = re => Object.entries(after).filter(([n]) => re.test(n))
    .reduce((x, [n, c]) => x + Math.max(0, c - (before[n] || 0)), 0)
  const a = plan.action || ''
  if (a === 'collect_log') return gainOf(/(_log|_wood|_stem|_hyphae)$/) > 0
  if (a === 'collect_stone') return gainOf(/^(cobblestone|cobbled_deepslate|stone|blackstone)$/) > 0
  if (a === 'smelt') return gainOf(/^(cooked_|baked_potato|charcoal|iron_ingot|gold_ingot|copper_ingot|glass|stone$)/) > 0
  if (a === 'hunt') return gainOf(/^(beef|porkchop|chicken|mutton|rabbit|cod|salmon|cooked_|white_wool|.*_wool|leather|feather|egg)$/) > 0
  if (a === 'craft' && plan.item) return (after[plan.item] || 0) > (before[plan.item] || 0)
  if (/^mine/.test(a)) return gainOf(/(_ore|raw_iron|raw_gold|raw_copper|coal|diamond|emerald|lapis_lazuli|redstone|iron_ingot|cobblestone|cobbled_deepslate)$/) > 0
  if (a === 'retrieve_food' || a === 'eat') return gainOf(/^(cooked_|bread|baked_potato)/) > 0 || a === 'eat'
  // 通用: 非垃圾净增才算(泥土/草方块/树叶/花草不算进展)
  return gainOf(/^(?!dirt$|grass_block$|.*_leaves$|short_grass$|.*wildflowers$|leaf_litter$).+/) > 0
}
// 楼梯挖石失败点记忆(2026-12-20: 同一点楼梯漏补两次中止后原地重试连败):
// 10分钟内距失败点<12格先换位24格(方向轮换)再下探, 不在洞穴上方土层死磕
function stoneStairRelocateDecision (prev, pos = {}, now = Date.now()) {
  if (!prev || prev.x == null || now - (prev.at || 0) > 600000) return { relocate: false, reason: '无近期楼梯失败点, 就地下探' }
  const d = Math.hypot((pos.x || 0) - prev.x, (pos.z || 0) - prev.z)
  if (d >= 12) return { relocate: false, reason: `已离开楼梯失败点${Math.round(d)}格, 就地下探` }
  const dirs = [[24, 0], [0, 24], [-24, 0], [0, -24], [17, 17], [-17, 17]]
  const [dx, dz] = dirs[(prev.count || 1) % dirs.length]
  return { relocate: true, dx, dz, reason: `距楼梯失败点仅${Math.round(d)}格(洞穴上方土层漏补中止), 换位${dx},${dz}再下探不原地连败` }
}
// 猎物拉黑跨轮次(2026-12-20真机): combat熔断放弃的猎物此前没拉黑,
// 下一轮hunt立刻重选同一只反复熔断; 拉黑表挂globalThis跨hunt轮次, 3分钟过期
const PREY_BLACKLIST_TTL_MS = 180000
function preyBlacklistPrune (list, now = Date.now()) {
  return (Array.isArray(list) ? list : []).filter(e => e && e.id != null && now - (e.at || 0) < PREY_BLACKLIST_TTL_MS)
}
function preyBlacklisted (list, id, now = Date.now()) {
  return preyBlacklistPrune(list, now).some(e => e.id === id)
}
function preyBlacklistAdd (list, id, now = Date.now()) {
  const kept = preyBlacklistPrune(list, now).filter(e => e.id !== id)
  kept.push({ id, at: now })
  return kept.slice(-32)
}
// 硬规则: 食物储备没补起来(身上熟食>=16)不许赶路远行
function travelGate (inv) {
  const cooked = cookedFoodCount(inv)
  return cooked >= KEEP_COOKED
    ? { ok: true, cooked, reason: `身上常备熟食${cooked}(留2), 可以赶路` }
    : { ok: false, cooked, reason: `身上熟食${cooked}太少, 先查箱取食/近猎烤熟带身上再赶路` }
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

// 矿道规整+真下探(业主纠正:矿内乱挖/没往下挖同层冒充): 主道2高1宽直道, 分支间距3双侧对称,
// 火把每6格成排, 死胡同回填封口, 露头矿全挖后回填墙面; 没到目标层不许鱼骨冒充挖矿
function mineDepthDecision (st = {}) {
  const y = st.y == null ? 64 : st.y; const targetY = st.targetY == null ? 16 : st.targetY
  if (y > targetY + 2) return { act: 'staircase', ok: false, reason: `当前y=${Math.round(y)}目标层y=${targetY}, 必须楼梯逐层下挖${Math.round(y - targetY)}层, 同层乱挖不算挖矿` }
  return { act: 'fishbone', ok: true, reason: `已到目标层y=${Math.round(y)}(目标${targetY}), 开鱼骨主道2高1宽` }
}
function mineRegularDecision (st = {}) {
  const missing = []
  if (st.branchSpacing !== 3) missing.push(`分支间距${st.branchSpacing}≠3`)
  if (st.torchSpacing !== 6) missing.push(`火把间距${st.torchSpacing}≠6`)
  if (st.mainHeight !== 2 || st.mainWidth !== 1) missing.push('主道非2高1宽')
  if (!st.deadEndBackfilled) missing.push('死胡同未回填')
  if (!st.oreWallBackfilled) missing.push('挖矿墙洞未回填')
  return { ok: !missing.length, missing, reason: missing.length ? `矿道不规整:${missing.join('、')}` : '矿道规整:主道2高1宽/分支间距3双侧/火把每6格/死胡同与墙洞回填' }
}
function veinDigDecision (st = {}) {
  if (!orePickable(st.ore, st.pickTier || 0)) return { dig: false, reason: `镐等级不够挖${st.ore}, 不空挖` }
  if (!st.exposed && !st.adjacentToVein) return { dig: false, reason: '非露头非矿脉相邻不隔墙乱挖' }
  return { dig: true, backfill: true, reason: `露头矿${st.ore}全挖(矿脉相邻跟挖), 挖完回填墙面不留乱洞` }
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
  // 盾用浅层铁(count<=2)熟食门禁=常备2, 不查旧储备8: 常备留2+熟食>=4存箱规则下身上永远凑不到8,
  // develop按常备2+床边箱>=4派mine却被下井门禁熟食2/8拒(2026-12-20 11:33真机), 两口径冲突删旧门禁
  const cookedNeed = (opts.shieldShallow || opts.shallowSurface) ? 2 : 8
  const torchNeed = opts.shallowSurface ? 8 : 16
  const missing = []
  if (cooked < cookedNeed) missing.push(`熟食${cooked}/${cookedNeed}`)
  if (torch < torchNeed) missing.push(`火把${torch}/${torchNeed}`)
  if (pickPct <= 30) missing.push(`镐耐久${Math.round(pickPct)}%<=30%`)
  if (freeSlots < 8) missing.push(`背包空位${freeSlots}/8`)
  return { ok: !missing.length, cooked, cookedNeed, torch, torchNeed, freeSlots, pickDurabilityPct: pickPct, missing,
    reason: missing.length ? `下井补给不够(${missing.join(',')}), 先回家补给再来` : '补给达标下井' }
}
// 火把步骤(DeepSeek二轮火把死锁): 煤<4且无露头煤不派mine挖煤(被补给门禁拦鸡生蛋),
// 砍树烧木炭做火把; 有露头煤走地面collect不查火把门槛
function torchPlanDecision (inv = {}, st = {}) {
  if ((inv.torch || 0) >= 16) return null
  const coal = (inv.coal || 0) + (inv.charcoal || 0)
  // 有煤没木棍合不了火把(2026-12-20真机craft torch连败): 先补木棍前置, 不空转
  const stickNeed = Math.ceil((16 - (inv.torch || 0)) / 4)
  if (coal >= 1 && (inv.stick || 0) < stickNeed) {
    const planks0 = Object.entries(inv).filter(([n]) => /_planks$/.test(n))
    const plankTotal = planks0.reduce((x, [, c]) => x + c, 0)
    if (plankTotal >= 2) return { action: 'craft', item: 'stick', count: stickNeed * 4, reason: `有煤${coal}没木棍合不了火把, 先合木棍${stickNeed}根再做火把` }
    const log0 = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n) && inv[n] > 0)
    if (log0) return { action: 'craft', item: log0.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, reason: '有煤没木棍没木板, 先合木板再合木棍做火把' }
    return { action: 'collect_log', count: 1, reason: '有煤没木棍没原木, 砍1原木合木板木棍再做火把' }
  }
  // 差几根按缺口合: 火把15/16有煤1就能合4根补齐, 不必凑4煤合16更不去挖煤被门禁拒(2026-12-20 11:38真机循环)
  const torchDeficit = 16 - (inv.torch || 0)
  if (coal >= Math.ceil(torchDeficit / 4)) return { action: 'craft', item: 'torch', count: Math.ceil(torchDeficit / 4) * 4, reason: `煤/木炭${coal}够补火把缺口${torchDeficit}, 合火把凑16下矿照明` }
  if (st.coalNear) return { action: 'mine', ore: 'coal_ore', count: 12, reason: '附近有露头煤, 地面挖煤做火把(露头矿不查火把门槛)' }
  const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n) && inv[n] > 0)
  const logs = logName ? inv[logName] : 0
  const planks = Object.entries(inv).filter(([n]) => /_planks$/.test(n)).reduce((x, [, c]) => x + c, 0)
  // 凑够16火把量再烧: 4木炭需4原木+燃料(4原木或3木板), 只砍2根下一轮又回挖煤分支(DeepSeek二轮)
  if (logs >= 8 || (logs >= 4 && planks >= 3)) return { action: 'smelt', item: logName, count: 4, reason: '煤<4无露头煤, 烧4原木做木炭凑16火把, 不挖煤死锁' }
  return { action: 'collect_log', count: Math.max(1, 8 - logs), reason: `煤<4无露头煤原木${logs}/8, 砍够8原木烧木炭凑16火把` }
}
function mineEntrancePlan (mem = {}, cur = {}) {
  // 旧入口远离新营地床/当前位置>256=旧营地沉没入口, 不长途跑去被打断(2026-12-20 11:27-11:33真机
  // 去固定入口被新技能打断4次): 床边20格新开入口, 旧入口顺路再说, 与旧箱粮沉没口径一致
  const bed = campBedOf(mem)
  const anchor = bed || (cur && cur.x != null ? cur : null)
  const farOld = ent => !!(anchor && ent && ent.x != null && Math.hypot(ent.x - anchor.x, ent.z - anchor.z) > 256)
  const establishNear = why => bed
    ? { action: 'establish', entrance: { x: Math.round(bed.x) + 20, y: bed.y, z: Math.round(bed.z), dimension: 'overworld' }, reason: why + ', 新营地床20格外新开矿井入口' }
    : { action: 'establish', entrance: { x: Math.round(cur.x || 0), y: cur.y, z: Math.round(cur.z || 0), dimension: 'overworld' }, reason: why + ', 当前位置新开矿井入口' }
  if (mem.mine && mem.mine.entrance && mem.mine.entrance.x != null) {
    if (farOld(mem.mine.entrance)) return establishNear('旧矿井入口离新营地>256格沉没不长途跑')
    return { action: 'goto_entrance', entrance: mem.mine.entrance, reason: '去固定矿井入口' }
  }
  const shaft = (mem.places || []).find(pl => pl && pl.category === 'mine' && /人工矿井|矿井/.test(pl.name || '') && pl.x != null)
  if (shaft) {
    if (farOld(shaft)) return establishNear('已标记旧矿井入口离新营地>256格沉没不长途跑')
    return { action: 'goto_entrance', entrance: { x: shaft.x, y: shaft.y, z: shaft.z, dimension: shaft.dimension || 'overworld' }, reason: '去已标记人工矿井入口' }
  }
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
// 补块材料: 只用便宜块(泥土优先保圆石合熔炉/工具, 2026-12-20 collect_stone补墙吃圆石连败), 不浪费贵重材料(矿石/铁块/羊毛床等绝不拿来堵)
const MINE_PATCH_MATERIALS = ['dirt', 'grass_block', 'cobblestone', 'cobbled_deepslate', 'stone', 'deepslate', 'granite', 'diorite', 'andesite', 'tuff', 'netherrack', 'sandstone']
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
// 熔炉忙碌(2026-12-20 09:02真机: 炉里mutton没烧完, smelt chicken硬塞destination full连败7次):
// 输入格有别的物品先等/取炉, 不硬塞不连败; 输出格有成品先取
function furnaceBusyDecision (inputItem, outputItem, wantItem) {
  if (outputItem && outputItem.count > 0) return { busy: true, takeOutput: true, reason: `熔炉输出格有${outputItem.name}x${outputItem.count}先取成品` }
  if (inputItem && inputItem.count > 0 && inputItem.name !== wantItem)
    return { busy: true, takeOutput: false, reason: `熔炉正烧${inputItem.name}x${inputItem.count}, ${wantItem}等取炉后再烤, 不硬塞` }
  return { busy: false, takeOutput: false, reason: '熔炉空闲可开炉' }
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
  if (st.force || raw >= 1 && cooked < 8 || raw >= 6 || cooked + raw >= target || (st.msLeft != null && st.msLeft < 90000) || st.hungry) // 业主: 4块生肉没烤, 熟食<8生肉立刻烤不攒批量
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
  const emergency = st.food != null && !st.hasEdible && (st.food <= 6 || ((st.huntZeroStreak||0) >= 3 && st.food <= 9 && (st.hp==null || st.hp <= 12))) // 10:51真机hunt多轮零收获饥饿8血11仍拒采苹果空猎耗粮
  if (!emergency) return { ok: false, limit: 0, reason: '不紧急不采树叶, 打猎/作物/回营地优先' }
  return { ok: true, limit, reason: `饥饿${st.food}紧急没吃的且树叶在手边, 限量采${limit}片碰苹果` }
}


// 核心技能失败阶梯表(DeepSeek审查缺口): 连败>=2自动换法, 不靠弱模型自己想
const SKILL_FALLBACK = {
  collect_stone: { action: 'hunt', args: {}, reason: '挖石连败换找食打猎, 不挖石死循环饿死' },
  craft: { action: 'collect_log', args: { count: 2 }, reason: '合成连败多半缺木板/工作台落点, 先砍原木补材料换台点' },
  mine: { action: 'collect_stone', args: { count: 4 }, reason: '挖矿连败换就地挖露头石/换矿井入口, 不原地卡矿道' },
  smelt: { action: 'collect_log', args: { count: 2 }, reason: '冶炼连败多半没燃料/炉点不对, 先砍原木当燃料再开炉' },
  camp: { action: 'hide', args: {}, reason: '营地连败先垫高庇护保命并冷却营地闭环, 不反复寻路送死' }
}
function skillFallbackDecision (action, streak = 0, detail = '') {
  if (streak < 2) return null
  const d = String(detail || '')
  // craft/smelt按失败原因分类换法(DeepSeek二轮): 一刀切砍原木会换错方向
  if (action === 'craft' && /材料不够/.test(d))
    return { action: 'collect_log', args: { count: 2 }, from: action, streak, reason: '合成失败是材料不够(混色木板/缺工作台料), 先砍原木补同种木板, 不换地方反复合(00:12合床118次教训)' }
  if (action === 'craft' && /放不下|落点|安全地点/.test(d))
    return { action: 'wander', args: {}, from: action, streak, reason: '合成失败是工作台放点问题, 换地方再合, 不砍原木' }
  if (action === 'smelt' && /背包里没有|没有.*可冶炼|没生肉|没肉/.test(d))
    return { action: 'hunt', args: {}, from: action, streak, reason: '冶炼失败是没生肉, 转打猎, 砍原木只会越砍越饿' }
  if (action === 'smelt' && /放不下|安全地点/.test(d))
    return { action: 'wander', args: {}, from: action, streak, reason: '冶炼失败是熔炉放点问题, 换地方再烧' }
  const f = SKILL_FALLBACK[action]
  return f ? { ...f, from: action, streak } : null
}
// 危险区记忆(DeepSeek审查缺口: 知羊不知骷髅反复送): 骷髅/持械怪/苦力怕触发反射时
// 记危险点到本机memory.json(坐标是业主个人数据, 不进仓库不对外), hunt/探索选点排除48格内
// 90分钟内的危险点; 怪会走会刷, 过期自动失效不永久封路
const DANGER_TTL_MS = 1800000 // 业主: 危险区30分钟
function dangerArmedDecision (st = {}) {
  // 2026-12-21 05:04真机: 持械判定没滤敌对怪, 自己(或玩家)拿石剑每60秒记一个player危险点,
  // 撤到哪记到哪, dangerNear永远真, 残血leave_danger连走8轮耗粮后回营路上被打死(死亡135)。
  // 持械危险只认敌对怪; 玩家重打走playerHit反射, 不记危险区封路
  return HOSTILES.has(st.name) && armedHeldItem(st.heldItemName) && (st.dist == null || st.dist <= 24)
}
function dangerSpotRecord (spots = [], spot = {}, now = Date.now()) {
  // 掠夺者=前哨固定据点不会走, 永久危险区不吃90分钟过期(全天日志: 取材料被掠夺者射死8次)
  const permanent = false // 业主: 危险区不永久封路, 24格30分钟
  const fresh = (spots || []).filter(d => d && d.kind !== 'player' && (d.permanent || now - (d.at || 0) < DANGER_TTL_MS)) // 已污染的player危险点一并清掉
  if (spot.kind === 'player') return fresh.slice(-12)
  const old = fresh.find(d => Math.hypot(d.x - spot.x, d.z - spot.z) < 32)
  if (old) { old.x = Math.round(spot.x); old.z = Math.round(spot.z); old.kind = spot.kind || old.kind; old.count = (old.count || 1) + 1; old.at = now; if (permanent) old.permanent = true }
  else fresh.push({ x: Math.round(spot.x), z: Math.round(spot.z), kind: spot.kind || 'hostile', count: 1, at: now, ...(permanent ? { permanent: true } : {}) })
  return fresh.slice(-12)
}
function dangerActiveDecision (st = {}) {
  // 危险区分时段+树荫修正(2026-12-18 10:04真机: 白天树荫骷髅没烧死打死血3猎人):
  // 白天开阔地骷髅烧死不拦猎区, 但远程怪在场(树荫/洞口)一律拦, 不假设白天无骷髅
  if (st.hostileNear || st.rangedNear) return true
  if ((st.huntZeroStreak || 0) >= 2) return true // 05:04守猎区循环: 零收获>=2白天也排除危险区旁目击点, 树荫骷髅白天不烧死
  const t = st.timeOfDay
  if (t == null) return !!st.isNight
  return t >= 11000 && t < 23000 // 黄昏11000起怪开始刷, 夜里到23000
}
function dangerSpotNear (spots = [], x = 0, z = 0, radius = 24, now = Date.now(), active = true) {
  if (!active) return false
  return (spots || []).some(d => d && d.kind !== 'player' && (d.permanent || now - (d.at || 0) < DANGER_TTL_MS) && Math.hypot(d.x - x, d.z - z) < radius)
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
  const open = candidates.filter(c => !(c.waterRatio > 0.5)) // DeepSeek Q4: 9x9采样水面>50%排除该方向, 避水停段/上岸兜底保留
    .filter(c => !fresh.some(v => Math.hypot(c.x - v.x, c.z - v.z) < 24))
    // 营地/锚点拴绳: 候选点本身超距不选(不只拦猎物), 防搜索段把人带越走越远
    .filter(c => !(opts.camp && opts.maxCampDist != null &&
      Math.hypot(c.x - opts.camp.x, c.z - opts.camp.z) > opts.maxCampDist))
    .filter(c => !(opts.anchor && opts.maxAnchorDist != null &&
      Math.hypot(c.x - opts.anchor.x, c.z - opts.anchor.z) > opts.maxAnchorDist))
    .filter(c => !dangerSpotNear(opts.dangerSpots || [], c.x, c.z, (opts.huntZeroStreak || 0) >= 2 ? 48 : 24, now, opts.dangerActive !== false || (opts.huntZeroStreak || 0) >= 2)) // 零收获>=2白天也排除危险区48格强制换方向
  if (!open.length) return null
  // 地形卡换大方向(2026-12-20 05:15真机悬崖水边搜索段连卡/猪够不着, 只标目标点
  // 下一段仍选同片地形): 地形失败>=2时候选须离失败点>=64格, 无此候选才退回最近
  if ((opts.terrainFails || 0) >= 2 && (opts.avoid || []).length) {
    const far = open.filter(c => opts.avoid.every(a => Math.hypot(c.x - a.x, c.z - a.z) >= 64))
    if (far.length) return far.sort((a, b) =>
      Math.min(...opts.avoid.map(v => Math.hypot(b.x - v.x, b.z - v.z))) - Math.min(...opts.avoid.map(v => Math.hypot(a.x - v.x, a.z - v.z))) ||
      Math.hypot(a.x - pos.x, a.z - pos.z) - Math.hypot(b.x - pos.x, b.z - pos.z))[0]
  }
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
  // 守猎区打转破局(2026-12-20 04:44真机: 零收获4轮血14.5饥饿9, 远程怪守已知猎区,
  // 换区门禁饥饿>10与守猎区flee血<=12都不触发, 在守猎区周边打转): 零收获>=3且远程怪
  // 24格内守猎区时, 白天血>12饥饿>=7也定向换区256格(不放512), 夜里仍不扩圈保命
  // 2026-12-21 10:30真机自然猎零收获: 一般换区food>10与守营换区food>=7两套门禁冲突,
  // 饥饿9无远程怪永不换区且越饿越不换, 只在近圈4段+回营乒乓耗粮。统一一套:
  // 零收获>=2+有武器+白天早段+血>12+饥饿>=7就换区256(22:35是黄昏扩圈死, daytime<=8000仍拦黄昏/夜里);
  // 已知猎区保留food>10血>8。512远迁仍须血>15饥饿>10。
  const guardedRelocate = ((st.huntZeroStreak || 0) >= 2 && (!!st.ranged24 || !!st.dangerGuarded)) && (st.hasWeapon || st.hasCoreKit) && food >= 7 && hp > 12 && daytime
  const explore = ((st.huntZeroStreak || 0) >= 2 && (st.hasWeapon || st.hasCoreKit) && food >= 7 && hp > 12 && daytime) ||
    (!!st.knownPreySpot && (st.hasWeapon || st.hasCoreKit) && food > 10 && hp > 8 && daytime)
  const far = explore && !guardedRelocate && hp > 15 && food > 10 // DeepSeek: 白天血>15饥饿>10放宽512远迁找草原三信号
  const radius = far ? 512 : 256
  return explore
    ? { explore: true, radius, maxSegments: far ? 20 : 12, radii: far ? [64, 128, 256, 384, 512] : [64, 128, 192, 256],
        reason: `${st.knownPreySpot ? '已知猎区有猎物' : `近圈hunt零收获${st.huntZeroStreak}轮`}, 白天血${Math.round(hp)}饥饿${food}, 换区探索半径<=${radius}格边走边猎, 三信号(草原/猎物/平坦)齐就地设新营地` }
    : { explore: false, radius: food <= 12 ? 96 : 128, maxSegments: food <= 12 ? 4 : 8, radii: [24, 48, 96, 192, 256],
        reason: '未满足扩圈条件(零收获<2/没石核心件/夜里黄昏/血饥饿低), 营地拴绳内搜索保命' }
}
// DeepSeek四答: 换区三信号设营 / 残血限量采 / 持械贴脸
function campSignalDecision (st = {}) {
  const sig = st.signals || {}
  const n = [sig.prey, sig.flat, sig.safe].filter(Boolean).length
  const radius = (!st.isNight && (st.hp == null || st.hp > 15) && (st.food == null || st.food > 10)) ? 512 : 256
  const relocate = (st.huntZeroStreak || 0) >= 2 && !st.isNight && (st.distFromStart == null || st.distFromStart <= radius)
  return { relocate, setCamp: relocate && n >= 3, signals: n, radius,
    reason: relocate ? (n >= 3 ? `零收获2轮白天换区<=${radius}三信号齐(猎物/平坦/安全)就地设新营地床箱火把` : `零收获2轮白天换区<=${radius}边走边猎, 三信号${n}/3未齐不设营`) : `未满零收获2轮或夜里/超${radius}, 不换区设营` }
}
// DeepSeek Q1迁营(业主2026-12-20拍板猎区旁立新床): 三信号齐(开阔草原+被动生物+平坦)
// 且距猎区<=64才立新床; 旧床距猎区已<=64不迁; 旧床不拆留备用, 旧箱顺路取
function relocateCampDecision (st = {}) {
  const sig = st.signals || {}
  const n = [sig.open, sig.prey, sig.flat].filter(Boolean).length
  if (!st.oldBedKnown) return { relocate: false, signals: n, reason: '无旧床走正常立床, 不算迁营' }
  if (st.oldBedDistToHunt != null && st.oldBedDistToHunt <= 64)
    return { relocate: false, signals: n, reason: `旧床距猎区${Math.round(st.oldBedDistToHunt)}格<=64已收拢, 不迁营` }
  if (st.huntDist == null || st.huntDist > 64)
    return { relocate: false, signals: n, reason: `距猎区${st.huntDist == null ? '未知' : Math.round(st.huntDist) + '格'}>64, 先到猎区旁继续找三信号点` }
  if (n < 3) return { relocate: false, signals: n, reason: `猎区旁三信号${n}/3未齐(开阔${!!sig.open}/被动生物${!!sig.prey}/平坦${!!sig.flat}), 继续找不立床` }
  if (st.isNight) return { relocate: false, signals: n, reason: '夜里不迁营立新床, 天亮再迁' }
  if (st.hostileDist != null && st.hostileDist < 8) return { relocate: false, signals: n, reason: '怪贴脸先撤, 不原地迁营' }
  return { relocate: true, signals: n,
    reason: `迁营: 三信号齐且距猎区${Math.round(st.huntDist)}格<=64, 猎区旁立新床+新床边箱, 旧床留备用不拆旧箱顺路取` }
}
// DeepSeek Q2白天窗口: 天亮前3分钟存箱/取食/烤肉排hunt前; flee/eat保命永远插队(派发层排序非硬封锁)
function dawnWindowDecision (st = {}) {
  const t = st.timeOfDay
  const active = t != null && !st.isNight && (t < 3600 || t >= 23500)
  return { active, priority: ['store_food', 'retrieve_food', 'smelt'],
    reason: active ? '天亮前3分钟窗口: 存箱/取食/烤肉优先于hunt搜索, 保命flee/eat永远插队' : '非天亮窗口, 正常派发' }
}
// DeepSeek Q3铁盾门槛: 常备2+床边箱2+白天+血>=14+露头铁(不深挖)
function ironShieldGateDecision (st = {}) {
  const missing = []
  if ((st.cooked || 0) < KEEP_COOKED) missing.push(`常备熟食${st.cooked || 0}/2`)
  if ((st.chestFood || 0) < 2) missing.push(`床边箱粮${st.chestFood || 0}/2`)
  if (st.isNight) missing.push('夜里')
  if ((st.hp == null ? 20 : st.hp) < 14) missing.push(`血${Math.round(st.hp == null ? 20 : st.hp)}<14`)
  if (st.surfaceIronNear === false) missing.push('无露头铁不深挖')
  return { ok: !missing.length, missing,
    reason: missing.length ? `铁盾门槛未齐(${missing.join('、')}), 先补食物底座/等白天露头铁` : '铁盾门槛齐(常备2+床边箱2+白天+血>=14+露头铁), 挖露头铁合盾' }
}
// DeepSeek Q5六核心路径catch计数节流: 同类10秒只报一次, 连续>=3报警; 其余路径保持静默
const CORE_CATCH_PATHS = ['reflex', 'flee', 'eat', 'smelt', 'store_food', 'retrieve_food']
function coreCatchDecision (prev, path, err, now = Date.now()) {
  if (!CORE_CATCH_PATHS.includes(path)) return { log: false, alarm: false, count: 0, state: prev || null, reason: '非核心路径保持静默' }
  const sig = String((err && err.message) || err || '').replace(/-?\d+(\.\d+)?/g, '#').slice(0, 80)
  const same = prev && prev.path === path && prev.sig === sig && now - (prev.at || 0) < 60000
  const streak = same ? (prev.streak || 1) + 1 : 1
  const count = (prev && prev.path === path ? (prev.count || 0) : 0) + 1
  const alarm = streak >= 3
  const log = !prev || prev.path !== path || prev.sig !== sig || now - (prev.lastLogAt || 0) >= 10000
  return { log, alarm, count, streak,
    state: { path, sig, streak, count, at: now, lastLogAt: log ? now : (prev && prev.lastLogAt) || now },
    reason: alarm ? `${path}连续异常${streak}次报警` : `${path}异常第${count}次${log ? '' : '(10秒节流不刷屏)'}` }
}
function lowHpGatherDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  if (hp > 8) return { act: 'normal', radius: null, reason: '血>8正常发育' }
  if (st.hostileNear) return { act: 'flee', radius: 0, reason: `残血${Math.round(hp)}怪近先撤安全点, 不采食不还手` }
  return { act: 'hunt', radius: 10, limit: true, reason: `残血${Math.round(hp)}已撤安全点, 只在10格内限量采浆果苹果近猎, 不远搜耗粮` }
}
// 残血无食无武器双排除死锁(2026-12-20 16:28死亡91): hunt因无武器/零收获拒,
// collect_stone因残血/无镐拒, develop两边互踢原地耗到死。 tie-break写死:
// 猎物手边先近猎采食 > 原地合木剑(木板/棍/台分步) > 白天砍2原木合剑 > 夜里躲藏。
// 绝不派注定被门禁拒的hunt/collect_stone, 每分支都有真实进展出口。
function lowHpNoFoodDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  if (hp > 12 || st.hasWeapon || st.edibleNow || (st.y != null && st.y < 55)) return null // 地下先escape_up回地面
  if (st.hostileNear || st.ranged24) return { action: 'flee', reason: `残血${Math.round(hp)}无食无武器怪近, 先撤安全点再合木剑近猎, 不双排除原地耗死` }
  if (st.preyNear && !(st.isNight && st.hostile16)) return { action: 'hunt', reason: `残血${Math.round(hp)}无食无武器猎物手边, 近猎采食补血, hunt门禁不得以无武器/零收获双排除` }
  const samePlanks = st.samePlanks || 0; const logs = st.logs || 0; const stick = st.stick || 0
  const logPlanks = st.logPlanksItem || 'oak_planks'
  if (samePlanks >= 2 && stick >= 1 && (st.hasTable || st.tableNear)) return { action: 'craft', item: 'wooden_sword', reason: '残血无食无武器材料齐, 原地合木剑再近猎, 不挖石不空猎双排除' }
  if (logs >= 1 && samePlanks < 6) return { action: 'craft', item: logPlanks, count: 4, reason: '残血无食无武器有原木, 先合木板凑木剑材料, 不双排除' }
  if (samePlanks >= 4 && !st.hasTable && !st.tableNear) return { action: 'craft', item: 'crafting_table', reason: '残血无食无武器木板够, 先合工作台做木剑, 不双排除' }
  if (samePlanks >= 2 && stick < 1) return { action: 'craft', item: 'stick', count: 4, reason: '残血无食无武器木板够, 先合木棍做木剑, 不双排除' }
  if (hp <= 2) return { action: 'hide', reason: '血<=2极残猎物不在手边且合不出木剑, 先躲藏不外出砍树送死' }
  if (hp <= 4 && (st.food == null ? 20 : st.food) >= 18) return { action: 'hide', reason: '极残饥饿够自然回血, 先躲藏回血不外出砍树' }
  if (!st.isNight) return { action: 'collect_log', count: 2, reason: '残血无食无武器白天无怪, 砍2原木合木剑再近猎采食, 不派被拒的挖石/打猎双排除耗死' }
  return { action: 'hide', reason: '残血无食无武器夜里猎物不在手边, 垫高躲藏等天亮合木剑, 不夜猎不挖石送死' }
}
// 持械怪判定: 铲/镐/锄也是武器(铁铲一刀9.8血, 2026-12-21 04:32僵尸持铁铲两刀血20->1,
// 旧正则只认剑/斧/弓按普通怪只拉12格被追死), 全处共用这一口径
function armedHeldItem (name) {
  return /(_sword|_axe|_shovel|_pickaxe|_hoe|bow|crossbow|trident)$/.test(name || '')
}
function armedFaceDecision (st = {}) {
  const d = st.armedDist == null ? 999 : st.armedDist
  if (d <= 3) return { act: 'flee', jump: true, sprint: true, safeDist: 20, fight: false, pillar: false,
    reason: `持械怪贴脸${d.toFixed(1)}格跳开疾跑拉20格, 不还手不垫高` }
  if (d < 24) return { act: 'flee', jump: false, sprint: true, safeDist: 20, fight: false, pillar: false, reason: '持械怪24格内疾跑拉20格不还手' }
  return { act: 'none', jump: false, sprint: false, safeDist: 20, fight: false, pillar: false, reason: '无持械怪近身' }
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
    .filter(s => !freshVisited.some(v => Math.hypot(s.x - v.x, s.z - v.z) < 40)) // 04:57真机: 标记在脚下目击点24格外没排除, flee完又回守猎区循环
    .filter(s => !dangerSpotNear(opts.dangerSpots || [], s.x, s.z, (opts.huntZeroStreak || 0) >= 2 ? 48 : 24, now, opts.dangerActive !== false || (opts.huntZeroStreak || 0) >= 2)) // 零收获>=2白天也排除危险区48格内目击点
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
  const hasWeapon = !!(st.hasWeapon || st.hasCoreKit) // 业主: 有武器(剑/斧等)就能猎, 不等石套
  const rg = huntRangedGateDecision(st)
  if (rg.abort) return { allow: false, flee: true, reason: rg.reason }
  // 残血不回危险区打猎(2026-12-18 11:08真机: 血9饥饿7两次进骷髅区hunt被射死):
  // 危险点附近且血<14先撤换区域采苹果/钓鱼/地洞, 不原地反复hunt送死
  if (st.dangerNear && hp < 14 && !st.preyNear)
    return { allow: false, flee: true, reason: `血${Math.round(hp)}且在危险区附近, 不回骷髅区打猎, 先撤换区域找食` }
  // 夜猎门禁(2026-12-17 13:56真机: 饥饿9没石剑夜里远搜打猎, 被骷髅/蜘蛛连环追死):
  // 夜里没石核心件且猎物不在24格内, 不远搜; 先躲藏/回营地, 天亮再打猎烤肉凑羊毛。
  // 饥饿<=6紧急或猎物就在手边才例外, 石核心件齐夜里照常干活不怂。
  if (st.isNight && food > 6 && !st.preyNear)
    return { allow: false, reason: `夜里猎物不在手边整体禁扩圈打猎(血满有石剑也不行, 13:42夜猎扩圈清零), 只burrow/浆果/回营地取箱, 天亮再猎(饥饿${food})` }
  // 夜里近猎例外也要查16格无怪(DeepSeek汇总复核): 猎物手边但怪在16格内, 近猎=送死
  if (st.isNight && st.preyNear && st.hostile16)
    return { allow: false, flee: true, reason: '夜里猎物手边但16格内有怪, 近猎例外取消, 先撤/躲藏保命' }
  // hunt零收获换方法(2026-12-17 22:00真机外部生存循环连派hunt四轮打猎0只饥饿10->9):
  // 这片没猎物就先develop挖石做石核心件, 不空猎耗粮; 猎物手边/饥饿<=6/强制仍猎
  if (hp <= 12 && st.preyNear && !st.hostile16) return { allow: true, reason: '残血无武器猎物手边近猎采食, 不与挖石门禁双排除耗死(16:28死亡91)' }
  if ((st.huntZeroStreak || 0) >= 1 && !hasWeapon && food > 6 && !st.preyNear && !st.force)
    return { allow: false, reason: `hunt已零收获${st.huntZeroStreak}轮且没石核心件, 先develop挖石合成石镐石剑再猎, 不空猎耗粮(饥饿${food})` }
  // 石套材料已齐不许外部hunt截胡(2026-12-18 05:54真机: 圆石15原木4够石斧石锹,
  // 生存循环直派hunt零收获): 先develop几秒合完石套再猎; 猎物手边/饥饿紧急/develop内派的例外
  if (st.stoneKitCraftable && !hasWeapon && food > 6 && !st.preyNear && !st.fromDevelop)
    return { allow: false, reason: `石斧石锹材料已齐, 先develop合完石套再打猎, 不被hunt截胡零收获耗粮(饥饿${food})` }
  if (st.isNight && st.nightHidePreserve && food > 6 && !st.preyNear && !st.fromDevelop)
    return { allow: false, reason: `夜里零收获熟食0没床, 先develop垫高躲到天亮保石套, 不夜猎送死(饥饿${food})` }
  if (hasWeapon || st.force) return { allow: true, reason: '有武器/强制, 允许打猎不等石套' }
  if (food <= 6 || hp <= 8) return { allow: true, reason: `饥饿${food}/血${Math.round(hp)}紧急, 没石套也立刻采食保命` }
  if (food <= 14 && st.hasWoodKit) return { allow: true, reason: `饥饿${food}<=14没食物且有木工具, 食物优先打猎采食不等石套(饿死死循环教训)` }
  return { allow: false, reason: `饥饿${food}且${st.hasWoodKit ? '储备打猎等石核心件' : '没木工具先砍树做工具'}, 改develop补核心件` }
}
// 白天猎区远程怪门禁(2026-12-18 10:04真机: 白天hunt扩圈血3被树荫骷髅打死清零):
// 白天也要扫24格远程怪(树荫/洞口不烧死), 血低先撤不猎; 满血单只远处不打断主线靠反射
function huntRangedGateDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const d = st.rangedDist
  if (d == null || d > 24) return { abort: false, reason: '24格内无远程怪, 可猎' }
  // 零容忍(DeepSeek复核+10:04日志: 血15第一箭未撤, 2秒后血9才flee, 掩体2.2格未到就被第二箭打到3死亡):
  // hunt全程24格内有远程怪立刻停猎找掩体撤, 不等掉血/血低, 白天树荫洞口不烧死
  return { abort: true, action: 'flee', reason: `远程怪${Math.round(d)}格血${Math.round(hp)}, hunt零容忍立刻停猎找掩体撤换场(白天树荫/洞口骷髅不烧死)` }
}
// 营地凑床门禁(2026-12-17 21:00真机: 黄昏没镐没石套熟食0饥饿14, camp打羊远搜
// 饥饿14->11打羊0只): 主线石套/食物没过关不为床远搜, 先做镐挖石打猎烤肉, 羊毛后补。
// hunt近战怪门禁(2026-12-18 10:24真机: 天亮hunt扩圈搜索段45秒不查怪, 僵尸连打20->0死亡清零):
// 搜索/追猎途中怪进12格立刻停段, 满血有剑打单个, 残血/多怪撤, 不带怪继续搜
function huntHostileGateDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const d = st.hostileDist
  // 2026-12-21 05:52真机: flee拉开苦力怕15.6格报成功, 立刻回头hunt步行段被它追上,
  // 门禁不认怪名把苦力怕当普通近战怪, 满血有剑派fight贴脸爆炸18血死亡140。
  // 苦力怕16格内一律停猎撤退, 满血有剑也不打(打=引爆), 拉开到16格外再猎。
  if (st.hostileName === 'creeper' && d != null && d <= 16)
    return { abort: true, action: 'flee', reason: `苦力怕${Math.round(d)}格<=16, 停猎撤退拉开引爆距离, 满血有剑也不贴身打` }
  if (d == null || d > 12) return { abort: false, reason: '12格内无近战怪, 可猎' }
  if (d < 8 && (hp < 16 || st.rangedPresent)) return { abort: true, action: 'flee', reason: `近战怪${Math.round(d)}格贴脸且${st.rangedPresent ? '场上有远程怪' : '血<16'}, 直接撤退不打(13:45僵尸+骷髅连环死)` }
  if (hp >= 16 && st.hasWeapon && (st.hostileCount || 1) <= 1 && !st.rangedPresent) return { abort: true, action: 'fight', reason: `近战怪${Math.round(d)}格血${Math.round(hp)}有武器, 停猎先打单个怪` }
  return { abort: true, action: 'flee', reason: `近战怪${Math.round(d)}格血${Math.round(hp)}, 停猎撤退不带怪搜` }
}
// 追猎放弃门禁: 残血猎物已贴身(<=8)且怪还在12格外(非远程/苦力怕)先打完猎物回血,
// 不被24格外围怪吓退零猎获(07:20天亮羊在手边蜘蛛19-23格连环放弃); 怪进12/远程24/苦力怕照撤
function huntChaseAbortDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const hd = st.hostileDist == null ? 999 : st.hostileDist
  const pd = st.preyDist == null ? 999 : st.preyDist
  if (st.rangedPresent || st.creeperNear) return { abort: true, reason: '远程怪/苦力怕在场, 放弃追猎撤退' }
  if (hd <= 12) return { abort: true, reason: `怪${Math.round(hd)}格贴近, 放弃追猎撤退` }
  if (hp <= 14 && hd <= 24 && pd > 8) return { abort: true, reason: `血${Math.round(hp)}怪${Math.round(hd)}格猎物还远, 放弃追猎撤退` }
  return { abort: false, reason: pd <= 8 ? '猎物贴身怪还远, 打完近猎回血' : '怪距允许追猎' }
}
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
  // 远程怪射程远: 2026-12-20 08:04 flee到最近怪20.3格判安全后原地合石斧, 骷髅追上连打9+9死亡73
  if (st.rangedNear) return { legDist: 32, safeDist: 24, urgent: true, reason: '附近有远程怪, 跑32格拉开24格(与hunt/feasible门禁同线)才算安全, 不在射程内原地合成' } // 2026-12-21 10:40真机安全线28与门禁24不一致, 拉开25仍判失败连派flee卡4分钟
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
// flee无进展熔断(2026-12-21 10:40-10:44真机: 血20未掉饥饿9->8, flee/camp同一动作卡>=4分钟;
// feasible排除camp/hunt只剩flee, flee移动/掉饥饿使零进展计数每轮重置永不熔断):
// 连败>=2且血>12近战不贴脸无苦力怕贴脸 -> 加长撤离段64格脱离判定+营地冷却换区找食,
// 不再朝被守营地反复flee; 残血/贴脸仍保命继续逃(加长段), 不熔断放行送死。
function fleeNoProgressDecision (st = {}) {
  const streak = st.streak || 0
  const hp = st.hp == null ? 20 : st.hp
  const meleeDist = st.meleeDist == null ? 999 : st.meleeDist
  if (streak < 2) return { act: 'continue', legDist: 32, suppressCamp: false, reason: `flee连败${streak}次未到熔断, 正常撤离` }
  if (hp > 12 && meleeDist >= 6 && !st.creeperClose)
    return { act: 'relocate', legDist: 64, suppressCamp: true, reason: `flee连败${streak}次血${Math.round(hp)}近战不贴脸, 熔断加长撤离64格脱离判定, 营地被守冷却换区找食不回营乒乓` }
  return { act: 'continue', legDist: 48, suppressCamp: false, reason: `flee连败${streak}次但血${Math.round(hp)}/近战${meleeDist === 999 ? '无' : Math.round(meleeDist) + '格'}, 保命优先加长段继续逃不熔断放行` }
}
// 远离空箱旧营就地迁搜(2026-12-21 06:44-06:49真机: 扩圈搜到离营258格零收获,
// 段数到上限走回空箱旧营(箱粮0), develop立刻再派hunt外出80格再走回, 饥饿10->8
// 乒乓耗粮; 旧营地已废弃): 白天血>12饥饿>=7箱粮明确为0且离营>96, 不回空箱,
// 以当前位置为新锚继续搜/猎; 夜里残血低饥饿或箱里有粮照旧回营保命取食。
function huntRelocateDecision (st = {}) {
  const campDist = st.campDist != null ? st.campDist
    : (st.camp && st.camp.x != null && st.pos) ? Math.hypot(st.pos.x - st.camp.x, st.pos.z - st.camp.z) : null
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const relocate = st.chestFood === 0 && campDist != null && campDist > 96 && !st.isNight && hp > 12 && food >= 7
  return { relocate, campDist,
    reason: relocate ? `离空箱旧营${Math.round(campDist)}格箱粮0, 白天血${Math.round(hp)}饥饿${food}, 就地迁搜不走回空箱乒乓耗粮`
      : '未满足就地迁搜(箱里有粮/离营近/夜里/残血低饥饿), 按拴绳回营' }
}
// 紧急hunt回营优先只在营地箱真有粮时成立(2026-12-21 07:48真机: 箱粮0旧营已废弃,
// 第1段外搜、第2段回空营arrived交develop、立刻再派hunt, 永远搜不出去饥饿5->3):
// 箱粮明确为0就继续外搜段(拴绳段数/营地距离上限仍在plan里兜底), 不回空箱乒乓。
function huntReturnCampFirstDecision (st = {}) {
  const go = !!st.emergency && st.campDist != null && st.campDist > 24 &&
    (st.returnStuck || 0) < 3 && (st.campFood || 0) > 0
  return { returnFirst: go,
    reason: go ? `营地箱有粮${st.campFood}, 紧急先朝营地搜/取箱`
      : (st.campFood || 0) <= 0 ? '营地箱粮0, 不回空箱乒乓, 继续外搜找食' : '未满足回营优先, 按搜索段走' }
}
// 作物负结果缓存(2026-12-21 08:08真机: 每轮hunt同步findBlocks扫6种作物96格,
// 每种卡约1秒共约7秒, 既耗找食时间又堵事件循环保活, 与flying踢出同型风险):
// 同区域(移动<48格)5分钟内已确认96格无浆果/作物就不再重扫, 只查12格树叶苹果;
// 走出48格或超时才重扫, 不漏新区域食物。
function forageScanDecision (st = {}) {
  const now = st.now == null ? Date.now() : st.now
  const neg = st.neg || null
  if (!neg || neg.at == null || !st.pos) return { scanCrops: true, reason: '无作物负结果缓存, 正常扫描' }
  const moved = Math.hypot(st.pos.x - neg.x, st.pos.z - neg.z)
  if (now - neg.at < 300000 && moved < 48)
    return { scanCrops: false, moved, reason: `同区域${Math.round(moved)}格内5分钟前已确认96格无浆果/作物, 不重扫堵保活, 只查近处树叶` }
  return { scanCrops: true, moved, reason: '已走出旧区域或缓存超时, 重扫作物' }
}
// hunt内采食已试集合换区重置(2026-12-21 13:08真机残血hunt零收获): forageTried一轮hunt
// 只查一次, 步行换区后浆果/作物/树叶永不重查, 负结果缓存"走出48格重扫"被它挡死。
// 移动>=12格清已试(作物重扫仍受负结果缓存节流, 不堵保活); 树叶30分钟真冷却内保留。
function forageTriedAfterMove (tried = [], moved = 0, leafCooldown = false) {
  const list = [...tried]
  if (moved < 12) return list
  return leafCooldown && list.includes('oak_leaves') ? ['oak_leaves'] : []
}
function huntEmergencyPlan (st = {}) {
  const food = st.food == null ? 20 : st.food
  const emergency = food <= 12 || (st.hp != null && st.hp <= 12) // 饥饿<=12或血<=12搜索拴绳收紧(00:32血8饥饿13八段扩圈漂离营地125格零收获)
  const explore = huntExploreDecision(st)
  const maxSegments = explore.explore ? explore.maxSegments : emergency ? 4 : 8
  const knownSpot = st.knownPreySpot && (st.hp == null || st.hp >= 14) && !st.isNight // 残血不因已知猎区放宽拴绳(00:45血8离营地136格仍外搜到238)
  const leash = huntLeashDecision(st).leash
  const maxCampDist = explore.explore ? explore.radius : leash
  const maxAnchorDist = explore.explore ? explore.radius : leash
  const seg = st.searchIdx || 0
  const campDist = (st.camp && st.camp.x != null && st.pos)
    ? Math.hypot(st.pos.x - st.camp.x, st.pos.z - st.camp.z) : null
  const anchorDist = (st.anchor && st.anchor.x != null && st.pos)
    ? Math.hypot(st.pos.x - st.anchor.x, st.pos.z - st.anchor.z) : null
  const relocate = huntRelocateDecision({ ...st, campDist }).relocate
  if (seg >= maxSegments)
    return { action: relocate ? 'stop_search' : st.camp ? 'return_camp' : 'stop_search', emergency, explore, relocate, maxSegments, maxCampDist,
      reason: relocate ? `搜索已${seg}/${maxSegments}段到上限, 离空箱旧营${Math.round(campDist)}格箱粮0, 就地交主线以当前位置为新锚继续搜, 不走回空箱`
        : `${emergency ? '饥饿紧急' : ''}搜索已${seg}/${maxSegments}段到上限, ${st.camp ? '回营地找食/取箱' : '停搜索交主线决策'}, 不越走越远` }
  if (campDist != null && campDist > maxCampDist && !relocate)
    return { action: 'return_camp', emergency, explore, relocate, maxSegments, maxCampDist,
      reason: `离营地${Math.round(campDist)}格>${maxCampDist}格拴绳上限, 边找食边回营地, 不再往外搜` }
  if (anchorDist != null && anchorDist > maxAnchorDist)
    return { action: relocate ? 'stop_search' : st.camp ? 'return_camp' : 'stop_search', emergency, explore, relocate, maxSegments, maxCampDist,
      reason: relocate ? `离出发点${Math.round(anchorDist)}格>${maxAnchorDist}格且旧营空箱, 就地交主线换新锚, 不走回空箱`
        : `离出发点${Math.round(anchorDist)}格>${maxAnchorDist}格, ${st.camp ? '回营地' : '停搜索'}, 不连环换区域耗饥饿` }
  return { action: 'search', emergency, explore, relocate, maxSegments, maxCampDist,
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
// 阳光直射才安全: 白天skyLight>=12才算晒到太阳会烧, <12=树荫/洞口/屋檐遮蔽骷髅不烧死
function shadeDecision (st = {}) {
  const t = st.timeOfDay
  const daytime = t == null ? !st.isNight : (t < 11000 || t >= 23000)
  if (!daytime) return { shaded: true, reason: '夜里/黄昏无阳光, 远程怪不烧死' }
  if (st.skyLight == null) return { shaded: true, reason: 'skyLight未知按遮蔽处理, 不假设白天安全' }
  return st.skyLight < 12
    ? { shaded: true, reason: `skyLight${st.skyLight}<12树荫/洞口遮蔽, 骷髅不烧死` }
    : { shaded: false, reason: `skyLight${st.skyLight}>=12阳光直射, 骷髅会烧死` }
}
// hpDrop窗口: 4秒内最高血-当前血, 样本队列真滑动(旧版单点hpTrack超4秒才重置, 第一箭6血可能漏检)
function hpDropWindow (samples = [], now = Date.now(), hp = 20) {
  const fresh = (samples || []).filter(x => x && now - x.at <= 4000)
  const peak = fresh.length ? Math.max(...fresh.map(x => x.hp)) : hp
  return Math.max(0, peak - hp)
}
function rangedReflexDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  if ((st.hpDrop || 0) >= 3.5) return { act: 'flee', reason: `4秒掉血${st.hpDrop}, 立刻撤退找掩体不站着挨打` }
  if (/^(skeleton|stray|pillager|blaze|witch)$/.test(st.name || '') && st.dist != null && st.dist <= 24 &&
      (st.shaded || hp <= 14 || ((st.count || 1) >= 2 && hp < 18) || (st.hpDrop || 0) >= 0.5))
    return { act: 'flee', reason: `远程怪${st.name}x${st.count || 1} ${Math.round(st.dist)}格血${Math.round(hp)}, 撤退找掩体不吃箭(24格内/被射中一次就撤换场)` }
  return { act: null, reason: '远程怪不在反射范围' }
}
// 掩体选点(纯逻辑): 只认视线真被方块挡住的候选, 悬崖/危害/高差>2不选;
// 离自己近优先(少吃箭), 离远程怪远加分。没掩体返回null走之字撤退, 不假装躲好了。
// 掩体躲藏判定(纯逻辑): 只有残血(<=12)才躲掩体喘气; 血够时夜里也不原地躲——
// 2026-12-20 04:27真机血15饥饿10骷髅21格, 夜里掩体每6秒返回partial重派flee零进展循环,
// 血够应继续之字撤换区域(拉开>24格后hunt/采食), 不躲到天亮饿着。
function coverHideDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  // 掩体只挡远程视线, 挡不住近战贴脸: 2026-12-21 02:01真机骷髅18格+zombie1.2格,
  // flee报躲掩体ok, zombie连打3下血11->0死亡。近战<6格绝不躲掩体, 先拉开距离。
  if (st.nearestMeleeDist != null && st.nearestMeleeDist < 6)
    return { hide: false, reason: `近战怪${Number(st.nearestMeleeDist).toFixed(1)}格贴脸, 掩体挡不住先拉开不原地挨打` }
  if (hp > 4 && food > 9 && hp <= 12) return { hide: true, reason: `残血${Math.round(hp)}躲掩体喘气` }
  return { hide: false, reason: `血${Math.round(hp)}饥饿${food}不原地躲掩体循环, 继续撤换区域` }
}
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
// 战斗武器口径与hunt门禁统一: 有剑/斧(含木剑)就能打单个怪, 业主"有武器就能猎";
// 旧版hunt认木剑派fight、fight只认石剑以上改flee, 怪11格反复触发flee/hunt乒乓烧段数
function combatWeaponReady (names = []) {
  return (names || []).some(n => /_(sword|axe)$/.test(n || ''))
}
function combatDecision (st = {}) {
  const hs = (st.hostiles || []).filter(h => h && (h.dist == null || h.dist <= 16))
  const kinds = [...new Set(hs.map(h => h.name))]
  const hp = st.hp == null ? 20 : st.hp
  if (!hs.length) return { act: 'none', count: 0, kinds, reason: '附近没怪' }
  // 2026-12-21 05:37真机: 水里跟溺尸硬打, 垫高放水里失败0/3站着挨打4.5x4死亡138。
  // 水里没跳劈没垫高、游速慢拉不开, 正常玩家先上岸再打, 水里一律撤。
  if (st.inWater) return { act: 'flee', count: hs.length, kinds, reason: `在水里不跟${kinds.join('/')}硬打, 先撤上岸干地再说` }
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

// 近战垫高战斗(业主技巧): 近战怪贴身垫高3格居高打, 防苦力怕爆炸; 远程怪禁止垫高当靶子
const RANGED_HOSTILES = /^(skeleton|stray|pillager|blaze|witch|ghast)$/
const MELEE_HOSTILES = /^(zombie|husk|drowned|spider|cave_spider|zombie_villager|piglin|zombified_piglin|vindicator|evoker|vex|silverfish|endermite|slime|magma_cube|hoglin|zoglin|creeper)$/
function combatPillarDecision (st = {}) {
  if (st.inWater) return { act: 'flee', reason: '在水里垫块放不下去, 不垫高站着挨打, 先撤上岸' }
  const hs = (st.hostiles || []).filter(h => h && h.dist != null && h.dist <= 24)
  const ranged = hs.find(h => RANGED_HOSTILES.test(h.name))
  if (ranged) return { act: 'no_pillar', reason: `远程怪${ranged.name}在场禁止垫高当靶子, 掩体/之字/盾` }
  const melee = hs.filter(h => MELEE_HOSTILES.test(h.name) && h.dist <= 5).sort((a,b)=>a.dist-b.dist)[0]
  if (!melee) return { act: null, reason: '无近战怪贴身, 不垫高' }
  if (melee.name === 'creeper' && melee.dist < 3) return { act: 'flee', reason: '苦力怕贴脸<3格先退, 垫高来不及防爆' }
  if ((st.pads || 0) < 3) return { act: 'flee', reason: `近战怪${melee.name}贴身但垫块${st.pads||0}<3, 先撤不站着挨打` }
  if (!st.hasSword && melee.name !== 'creeper') return { act: 'flee', reason: '没剑垫高也打不死, 先撤' }
  return { act: 'pillar_fight', height: 3, target: melee.name,
    reason: melee.name === 'creeper' ? '苦力怕近身垫高3格拉开爆炸距离居高打' : `近战怪${melee.name}贴身垫高3格居高打, 它够不着` }
}
// 地洞四红线(DeepSeek复核): 有肉能烧才下挖, 饥饿<=6回地面找食, 铁合盾等常备2(旧食物16已废)
function burrowGateDecision (st = {}) {
  if (st.food != null && st.food <= 6) return { ok: false, act: 'surface_food', reason: `饥饿${st.food}<=6不下地洞空转, 回地面找食/采苹果吊命` }
  if (!st.emergencyShelter && !(st.raw > 0) && !(st.cooked > 0))
    return { ok: false, act: 'hunt', reason: '没生肉可烧没熟食, 不下地洞发育空转, 先打猎' }
  return { ok: true, act: 'burrow', reason: '有肉能烧/紧急庇护, 可下临时地洞' }
}
function burrowShieldDecision (st = {}) {
  if ((st.cooked || 0) < KEEP_COOKED && !(st.chestFood > 0)) return { craft: false, reason: `常备熟食${st.cooked||0}<2且箱里没粮, 先补常备再合盾` }
  if ((st.ironIngot || 0) >= 1 && !st.hasShield && (st.planks || 0) >= 6)
    return { craft: true, reason: '常备熟食达标且铁锭木板够, 合盾防骷髅' }
  return { craft: false, reason: '材料不够合盾' }
}
// 天然洞穴判定: 前方大面积空气/洞穴空气=挖到天然洞, 封口回地面不深入
function naturalCaveDecision (st = {}) {
  if ((st.caveAirCount || 0) >= 6 || (st.airVolume || 0) >= 12)
    return { act: 'seal_return', reason: '挖到天然洞穴, 封口回地面不深入送死' }
  return { act: 'continue', reason: '未见天然洞穴, 继续临时地洞' }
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
// 换武器充能记账: 换武器重置刻度只记一次, 记账后武器名必须更新,
 // 否则currentCharge永远按未记账换武器算0充能(真机贴羊充能4%空转不出手)
function chargeSwitchDecision (st = {}, weapon, now = 0) {
  if (st.weapon && weapon !== st.weapon) return { at: now, weapon, switched: true }
  return { at: st.at || 0, weapon: st.weapon || weapon, switched: false }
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
  const passivePrey = ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(st.targetName)
  // 残血不出手只针对敌怪: 被动猎物不还手, 残血近猎正是回血来源(07:09羊贴脸1-2格被熔断连环拉黑零猎获)
  if (hp <= 8 && !passivePrey) return { move: 'retreat', reason: `血${Math.round(hp)}<=8撤退保命, 不出手` }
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
// combat空转熔断: 不出手(retreat/条件不满足)连续>=3次熔断交上层撤退/换目标,
 // 每次不出手至少节流600ms, 禁fight/hunt同毫秒循环刷屏烧CPU断线(03:15真机combat刷屏timeout)
function combatThrottleDecision (st = {}) {
  const n = st.consecutiveNoAttack || 0
  return { waitMs: 600, circuitOpen: n >= 3, consecutiveNoAttack: n }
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
      const dangerCtx = !!((input.env && input.env.isNight && input.env.hostileNear24) ||
        (input.hpAfter != null && input.hpAfter <= 14) || windowDamage >= 3)
      const heavy = heldKind === 'weapon' || heldKind === 'ranged' ||
        (heldKind === 'tool' && (damage == null || damage >= 3)) ||
        (damage != null && damage >= 4) || hits >= 3 || windowDamage >= 6 || dangerCtx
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
  const unknownFlee = damage != null && damage >= 2 && (input.hostileNear24 || (best && best.c.kind === 'mob' && best.c.dist <= 24))
  return { ...base, type: 'unknown', name: null, username: null, heldItem: null, heldKind: null,
    dist: best ? best.c.dist : null, confidence: 'low', severity: null, reaction: unknownFlee ? 'flee_unknown' : 'watch',
    reason: unknownFlee ? `不明伤害${damage}且24格内有敌怪, 不瞎猜是谁先逃保命` : best ? `证据不够(最近${best.c.username || best.c.name}${best.c.dist == null ? '' : Math.round(best.c.dist) + '格'}分${best.score}), 不瞎猜` : '附近没够得着的攻击者, 不瞎猜' }
}
// 玩家攻击保命(DeepSeek互查+业主保命第一): 不还手≠站桩挨打。重打/累计>=4/血<12真跑开>=12格;
// 血<8无论来源一律flee不调情; 轻拍且血够才tease_reply
function playerFleeDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  if (hp < 8) return { act: 'flee', reason: `血${Math.round(hp)}<8被玩家打, 一律跑开不调情不原地` }
  if (st.severity === 'heavy' || (st.windowDamage || 0) >= 4 || hp < 12)
    return { act: 'flee', reason: `玩家重打(累计${st.windowDamage || 0}血${Math.round(hp)}), 真跑开12格外不还手` }
  return { act: 'tease', reason: '玩家轻拍且血够, 调皮回应不跑' }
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
    liquidCost: Math.min(16, 10 + drown * 2 + lava * 2), // 溺水/岩浆死过更绕水: 基础10宁可绕岸不直穿水面卡住
    counts: { starve, mob, fall, drown, lava, tap, unknown }
  }
}
// 挖掘目标门禁: 必须有明确目标(挖石/挖矿/砍树/脱困/修缮/农场/收集), 无目标禁止乱挖
const DIG_PURPOSES = new Set(['collect_stone','mine','collect_log','collect','escape','repair','farm','reclaim_chest','camp_flatten','burrow'])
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
  if ((purpose === 'collect' || purpose === 'collect_stone' || purpose === 'burrow') && DIG_STONE_LIKE_RE.test(name) && st.exposed === false)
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
// 合床材料统一口径(2026-12-20 00:12真机118次失败): 床要3同色羊毛+3同种木板,
// 没工作台还要4同种木板做台(可与床不同种)。决策层此前只看木板总量, 混色凑够也合不了,
// 失败退避又反复派同一craft耗掉白天最终死亡清包。模拟加工: 先合哪种原木/还差几原木一并算清
function bedCraftPlan (inv = {}, opts = {}) {
  const wool = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  if (!wool) return { action: 'none', reason: '同色羊毛<3' }
  const bed = wool.replace(/_wool$/, '_bed')
  const planks = {}
  for (const [n, c] of Object.entries(inv)) if (/_planks$/.test(n) && c > 0) planks[n] = c
  const logs = {}
  for (const [n, c] of Object.entries(inv)) if (/(_log|_wood|_stem|_hyphae)$/.test(n) && c > 0) logs[n] = c
  const tableReady = (inv.crafting_table || 0) > 0 || !!opts.tableNear
  const canBed = (pk) => {
    const vals = Object.values(pk).sort((a, b) => b - a)
    if (tableReady) return (vals[0] || 0) >= 3
    // 台4同种 + 床3同种(可不同种): 最大堆>=7, 或最大>=4且第二>=3
    return (vals[0] || 0) >= 7 || ((vals[0] || 0) >= 4 && (vals[1] || 0) >= 3)
  }
  if (canBed(planks)) return { action: 'craft_bed', item: bed, wool, reason: `同色羊毛+同种木板${tableReady ? '' : '+工作台料'}够, 立刻合床设重生` }
  // 模拟把原木逐个加工(优先与现有最大木板堆同种), 看第一步该合哪种/还差几原木
  const pk = { ...planks }; const lg = { ...logs }; let firstLog = null; let needLogs = 0
  for (let i = 0; i < 8 && !canBed(pk); i++) {
    const logNames = Object.keys(lg).filter(n => lg[n] > 0)
    let pick = null
    if (logNames.length) {
      const topPlank = Object.entries(pk).sort((a, b) => b[1] - a[1])[0]
      pick = logNames.find(n => topPlank && n.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks') === topPlank[0]) ||
        logNames.sort((a, b) => lg[b] - lg[a])[0]
      lg[pick]--
    } else { needLogs++; pick = '__new_log' }
    if (!firstLog) firstLog = pick
    const pkName = pick === '__new_log' ? '__new_planks' : pick.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks')
    pk[pkName] = (pk[pkName] || 0) + 4
  }
  const sameMax = Math.max(0, ...Object.values(planks))
  if (needLogs > 0 && firstLog === '__new_log') return { action: 'collect_log', item: bed, wool, count: needLogs,
    reason: `羊毛够但同种木板最多${sameMax}块${tableReady ? '(床需3同种)' : '(床3+工作台4同种)'}, 先砍${needLogs}原木补同种木板再合床, 不反复craft床失败` }
  return { action: 'craft_planks', item: bed, wool, log: firstLog,
    planksItem: firstLog.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'),
    reason: `羊毛够但同种木板最多${sameMax}块${tableReady ? '(床需3同种)' : '(床3+工作台4同种)'}, 先把原木合木板再合床, 不反复craft床失败` }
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
  // 聊天绝不漏 json/代码: 模型输出 {"say":"...","skill":...} 只取 say 人话, 截断处带出的 ", "skill 一并砍掉
  let s = String(text || '').replace(/```(?:json)?/gi, '').trim()
  const m = s.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (m) { try { s = JSON.parse('"' + m[1] + '"') } catch { s = m[1] } }
  s = s.split(/"\s*,\s*"(?:skill|args|action)"?/)[0]
    .replace(/[{}\[\]`]/g, '').replace(/"?(?:skill|args)"?\s*:.*$/i, '')
    .replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
  if (!mojibakeChatDecision(s).ok) return '' // 乱码字面量不发出去丢人, 源头UTF-8重写
  return zhChatText(s).slice(0, 180)
}
// 说话触发源治理: 同类需求10分钟只说一次, 没人时的尝试也记冷却且静默(不刷日志)。
// 玩家提问的回复不走这里, 不会被改哑。
function chatCategory (text) {
  const t = String(text || '')
  if (/被挡住|不能挖|帮我开|开个门|卡住|卡死|墙堵|过不去|走不通/.test(t)) return 'stuck_help'
  if (/拍我|偷袭我|别拍|别闹|手速挺快/.test(t)) return 'player_tap'
  if (/我操|我靠|牛逼克拉斯|牛逼|他妈的|666|神了|寄了|血亏|血赚|发财了/.test(t)) return 'slang'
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

// 口语语料(业主要求:多学网络用语人类口头禅): 惊讶/死亡/被打/发现好东西自然带一句;
// 日常只自嘲/吐槽怪和处境; 玩家先骂才允许回骂对骂(见playerInsultDecision), 玩家没骂绝不主动骂;
// 保命/认真事不玩梗; 同类走chatGate冷却不刷屏
const SLANG_LINES = {
  surprise: ['我操, 这也行?', '我靠, 吓我一跳', '牛逼啊这', '666, 神了', '好家伙, 这野人魔了', '他妈的吓死我了'],
  death: ['我操我死了, 这波血亏', '靠, 又寄了, 我真服了', '他妈的怪不讲武德啊', '寄, 东西全掉那了, 心态崩了'],
  hit: ['我靠疼疼疼, 别打了哥', '他妈的下手真狠啊', '哎哟我操, 偷袭是吧', '救命, 这怪魔了追着我打'],
  good_find: ['牛逼! 挖到好东西了', '666 发财了发财了', '我操神了, 这都能让我挖到', '好家伙, 这波血赚', '牛逼克拉斯! 这都能让我挖到'],
  praise: ['666 你这操作牛逼', '神了, 你咋做到的', '我靠你也太强了吧', '牛逼克拉斯啊你这操作']
}
function slangLine (event, seed, ctx = {}) {
  if (ctx.serious || (ctx.hp != null && ctx.hp <= 6)) return null // 保命认真事不玩梗
  const lines = SLANG_LINES[event]; if (!lines) return null
  const i = Math.abs(Math.floor(seed == null ? Math.random() * 997 : seed)) % lines.length
  return lines[i]
}
// 玩家先骂才回骂(业主2026-12-20拍板): 检测指向机器人的辱骂才允许对骂,
// 玩家没骂/只是吐槽怪(他妈的这怪)绝不主动骂玩家; 保命(hp<=6/serious)不回骂; 每玩家6秒冷却防刷屏, 冷却/保命/死亡时记下待补回骂, 重生后补回不装没听见
// 词库含傻子/蠢货/废物/垃圾变体谐音(沙比/傻B/sb/草泥马); 沙子是方块名不收, 垃圾只收指向人说法防吐槽装备误判
const PLAYER_INSULT_RE = /(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i
function insultTextOf (msg) { return String(msg || '').toLowerCase().replace(/[\s\-_·.。!！?？,，~～*]/g,'').replace(/废物利用|垃圾桶|垃圾分类|傻瓜式/g,'') }
function isPlayerInsult (msg) { const t = insultTextOf(msg); if (!/你/.test(t) && /我(是|真|好|太|就是|真的是)*(个)?(傻子|傻逼|蠢货|废物|垃圾|笨蛋)/.test(t)) return false; return PLAYER_INSULT_RE.test(t) }
const INSULT_REPLY_LINES = ['你他妈才傻逼, 有本事比挖矿', '我靠你骂我? 你个废物先管好自己', '他妈的你先骂的啊, 那我也不客气了, 傻逼', '滚蛋, 你骂一句我回一句, 谁怕谁']
function playerInsultDecision (msg, ctx = {}) {
  const t = String(msg || '')
  if (!isPlayerInsult(t)) return { insult: false, reply: null, reason: '玩家没骂, 绝不主动骂玩家' }
  if (ctx.serious || (ctx.hp != null && ctx.hp <= 6)) return { insult: true, reply: null, reason: '保命不玩梗不回骂' }
  const now = ctx.now != null ? ctx.now : Date.now()
  if (ctx.lastReplyAt && now - ctx.lastReplyAt < 6000) return { insult: true, reply: null, reason: '回骂冷却6秒防刷屏, 记下冷却后补回' }
  const i = Math.abs(Math.floor(ctx.seed == null ? Math.random() * 997 : ctx.seed)) % INSULT_REPLY_LINES.length
  return { insult: true, reply: INSULT_REPLY_LINES[i], reason: '玩家先骂, 允许回骂对骂' }
}
// 骂+问合并一句(2026-12-20截图: 玩家骂完问在干嘛, 回骂/状态坐标/回骂连发三句牛头不对马嘴):
// 先答问题再带回骂, 只发一句; 冷却内/保命只答问题不回骂; 状态只报血/饥饿/在干嘛, 绝不报坐标/听过谁。
// 骂+其他问题: 不单独回骂抢答, 让聊天通道答问题时合并(见bot.js reply包装), 防连发。
const INSULT_TAILS = ['你他妈先骂的, 有本事比挖矿', '我靠你骂我干嘛, 你个废物先管好自己', '他妈的你先骂的啊, 谁怕谁']
function activityTextOf (action) {
  return { hunt: '打猎找吃的', collect: '砍树收集木头', collect_log: '砍树收集木头', collect_stone: '挖圆石',
    craft: '合成东西', smelt: '烤肉烧东西', mine: '挖矿', mine_system: '挖矿', flee: '躲怪保命', fight: '打怪',
    eat: '吃东西回血', sleep: '睡觉设重生点', hide: '躲起来保命', store_food: '存粮进箱子', store: '存东西进箱子',
    retrieve_food: '取存粮', retrieve: '取东西', camp: '回营地', go_home: '回营地', travel: '赶路',
    develop: '自己生存发育', follow: '跟着玩家', come: '去找玩家', build: '建东西', fish: '钓鱼', farm: '种地',
    organize: '整理背包', inspect_chest: '看箱子', escape_up: '脱困往上爬', respawn_safe: '重生后先保命',
    leave_danger: '离开危险区', place_bed: '放床', collect_furnace: '收熔炉' }[action] || '自己生存发育'
}
function mergedInsultAnswerDecision (msg, ctx = {}) {
  const t = String(msg || '')
  if (!isPlayerInsult(t)) return { insult: false, question: null, reply: null, insultIncluded: false, reason: '玩家没骂' }
  const question = /在干嘛|干什么|做什么|忙什么/.test(t) ? 'activity'
    : /状态怎么样|你状态|血量|饥饿|还活着吗|怎么样了/.test(t) ? 'status' : null
  if (!question) {
    if (/[?？]|吗|怎么|为什么|什么|哪|谁|能不能|可以吗/.test(t)) {
      return { insult: true, question: 'other', reply: null, insultIncluded: false, suppress: true, reason: '骂+其他问题不单独回骂, 答问题时合并一句防连发' }
    }
    const d = playerInsultDecision(t, ctx)
    return { insult: true, question: null, reply: d.reply, insultIncluded: !!d.reply, reason: d.reason }
  }
  const act = ctx.activity || activityTextOf(ctx.action)
  const answer = question === 'activity' ? `我在${act}`
    : `我血量${ctx.hp == null ? '?' : Math.round(ctx.hp)}饥饿${ctx.food == null ? '?' : Math.round(ctx.food)}, 正在${act}`
  const now = ctx.now != null ? ctx.now : Date.now()
  const canInsult = !ctx.serious && !(ctx.hp != null && ctx.hp <= 6) && !(ctx.lastReplyAt && now - ctx.lastReplyAt < 6000)
  if (!canInsult) return { insult: true, question, reply: answer, insultIncluded: false, reason: '先答问题, 回骂冷却/保命只答不骂, 不连发' }
  const i = Math.abs(Math.floor(ctx.seed == null ? Math.random() * 997 : ctx.seed)) % INSULT_TAILS.length
  return { insult: true, question, reply: `${answer}, ${INSULT_TAILS[i]}`, insultIncluded: true, reason: '先答问题再回骂合并一句, 不报坐标' }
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
// 死亡掉落回收门禁(2026-12-18 11:08真机: 空背包跑119格回骷髅区捡石套被连杀):
// 距>64放弃重做比送死划算; 空背包没武器距>48放弃; 掉落点在危险区且血<16不回
function deathDropRecoverDecision (st = {}) {
  const dist = st.dist == null ? 0 : st.dist
  if (dist > 64) return { recover: false, abandon: true, reason: `掉落距${Math.round(dist)}格太远, 放弃重新发育不冲回怪区连杀` }
  if (!st.hasWeapon && dist > 48) return { recover: false, abandon: true, reason: `空背包没武器掉落距${Math.round(dist)}格, 放弃先砍树做工具重建石套` }
  if (st.isNight && (st.hostileNearDrop || st.rangedNearDrop)) return { recover: false, abandon: false, reason: '夜里掉落点24格内有怪, 不回死亡点连杀, 躲到天亮/怪散再捡' }
  if (st.dangerNearDrop && (st.hp == null || st.hp < 16)) return { recover: false, abandon: false, reason: '掉落点在危险区且血不够, 等怪散/先发育再说' }
  return { recover: true, reason: '掉落近且安全, 回去捡' }
}
// 夜里庇护决策(2026-12-18 09:21真机: 石套齐夜里hide, 背包垫块0站地面被僵尸打死清零):
// 没床夜里必须垫高3格, 垫块<3先就地挖土/圆石凑3再垫, 怪贴脸(<6)先flee不站着挖土
function nightShelterDecision (st = {}) {
  const pads = st.pads || 0
  if (st.hostileDist != null && st.hostileDist < 6) return { act: 'flee', reason: '怪贴脸先逃不站着垫高' }
  // 2026-12-20 06:35真机: 夜里在水里hide垫高, 头反复没水氧气保命每几秒打断develop再恢复hide空转
  if (st.inWater || st.headInWater) return { act: 'move_shore', reason: '夜里躲藏点在水里先游上岸到干地再垫高, 不在水里垫高被氧气保命反复打断' }
  // 柱顶守卫区分(2026-12-18真机y132反复垫高): 已在高处(侧落差>=4或高于营地>=6)不再垫, 夜里需垫高才垫
  if (st.alreadyHigh || (Array.isArray(st.drops) && pillarTopDecision(st.drops).pillar))
    return { act: 'stay_high', reason: '四侧悬空真柱顶(与descend同一判定), 不再反复垫高, 原地躲藏等天亮受控下降' }
  // 垫高后营地内轻活(DeepSeek二轮+业主晚上也干活): 血>12饥饿>9在营地内整理/烤肉, 不整夜挂机
  if (st.sheltered && (st.hp == null || st.hp > 12) && (st.food == null || st.food > 9) &&
      ((st.campDist != null && st.campDist <= 32) || st.burrowSheltered) && (st.hostileDist == null || st.hostileDist >= 10))
    return { act: 'light_work', reason: '已庇护且血饥饿够, 整理/烤肉轻活, 不整夜发呆挂机' }
  if (pads >= 3) return { act: 'pillar', height: 3, reason: '垫块够垫高3格防僵尸' }
  return { act: 'collect_pads', need: 3 - pads, reason: `垫块只有${pads}不够垫高, 先就地挖土/圆石凑3再垫, 不站地面等僵尸` }
}
// hunt步行段避水(2026-12-20 06:44真机: 白天hunt步行段反复进水, 氧气0-18循环猎获零血磨到4.3;
// 上岸只是兜底): 进段前沿段方向采样水面, 前方有水就停段换向不下水; 已在水里先上岸。
// 饥饿紧急且血>14才允许趟浅水找食, 残血绝不下水。
function huntWaterSegmentDecision (st = {}) {
  if (st.inWater || st.headInWater) return { act: 'move_shore', stopSegment: true, reason: '已在水里先上岸干地, 不继续hunt步行段溺水循环' }
  const d = st.waterAheadDist
  if (d == null) return { act: 'walk', stopSegment: false, reason: '段前方无水面, 正常步行搜索' }
  if ((st.food != null && st.food <= 6) && (st.hp == null || st.hp > 14))
    return { act: 'walk', stopSegment: false, reason: `饥饿紧急血${Math.round(st.hp)}够, 允许趟水${Math.round(d)}格外水面找食` }
  return { act: 'stop_segment', stopSegment: true, reason: `段前方${Math.round(d)}格有水面血${st.hp == null ? '?' : Math.round(st.hp)}, 停段标记已搜换方向, 不下水氧气循环磨血` }
}
// hunt回营熔断(2026-12-20 19:08-19:29真机: 搜索12/12到上限回营, 段前2格水面停段
// interrupted=true, campFails只在非interrupted时计数永远到不了2, 无sleep紧循环
// 11915行[hunt]堵保活disconnect.timeout连退4次): 回营以"离营距离真变近"验收,
// 水面/远程怪停段、走不到、绕行横移都算无进展; 第1次无进展换方向绕行避水,
// 连续3次无进展熔断本轮hunt交develop回营取食/换任务, 不原地刷循环。
function huntReturnDetourTarget (pos = {}, camp = {}, side = 1) {
  const dx = (camp.x || 0) - (pos.x || 0); const dz = (camp.z || 0) - (pos.z || 0)
  const len = Math.hypot(dx, dz) || 1
  // 斜绕: 横移16避水/障碍 + 朝营16, 纯横移只会离营更远(2026-12-21 04:18离营40->43->46熔断)
  return { x: (pos.x || 0) + (-dz / len) * 16 * side + (dx / len) * 16,
    z: (pos.z || 0) + (dx / len) * 16 * side + (dz / len) * 16 }
}
function huntReturnCampDecision (st = {}) {
  const campDist = st.campDist == null ? 999 : st.campDist
  // 首步必须拿出发距离当基线: best未记时旧版拿走完距离自比, 真走近也必判无进展
  const seeds = [st.bestCampDist, st.startCampDist].filter(v => v != null)
  const best = seeds.length ? Math.min(...seeds) : campDist
  const streak = st.stuckStreak || 0
  if (campDist <= 24) return { act: 'arrived', stuckStreak: 0, bestCampDist: campDist,
    reason: `已到营地${Math.round(campDist)}格内, 交develop取箱找食` }
  if (campDist < best - 4) return { act: 'continue', stuckStreak: 0, bestCampDist: campDist,
    reason: `回营真进展离营${Math.round(best)}->${Math.round(campDist)}格, 继续回营取食` }
  const next = streak + 1
  if (next >= 3) return { act: 'circuit_break', stuckStreak: next, bestCampDist: Math.min(best, campDist),
    reason: `回营连续${next}次无进展(水面停段/走不到, 离营仍${Math.round(campDist)}格), 熔断本轮hunt交develop回营取食/换方向, 不紧循环刷日志堵保活断线` }
  return { act: 'detour', stuckStreak: next, bestCampDist: Math.min(best, campDist),
    reason: `回营第${next}次无进展(离营${Math.round(campDist)}格未变近), 换方向绕行避水面再回营取食` }
}
// 熔炉前置(2026-12-21 00:17真机: 猎鸡后合熔炉连败3次材料不够/没工作台):
// smelt前先验圆石8+工作台(台/附近台/木板4/原木1), 缺哪样先补哪样,
// 补完仍缺不派smelt空转连败, 带冷却交develop换任务
function furnacePrereqDecision (st = {}) {
  const inv = st.inventory || {}
  const cobble = inv.cobblestone || 0
  const planks = Object.entries(inv).filter(([n]) => /_planks$/.test(n)).reduce((x, [, c]) => x + c, 0)
  const logs = Object.entries(inv).filter(([n]) => /(_log|_wood|_stem|_hyphae)$/.test(n)).reduce((x, [, c]) => x + c, 0)
  const hasPick = Object.keys(inv).some(n => /_pickaxe$/.test(n) && inv[n] > 0)
  if ((inv.furnace || 0) > 0 || st.furnaceNear) return { action: 'smelt', ready: true, reason: '已有熔炉/附近有炉, 直接烤' }
  if (cobble < 8) {
    if (!hasPick && planks + logs * 4 < 3) return { action: 'collect_log', count: 2, ready: false, missing: 'wood',
      reason: `没熔炉圆石${cobble}/8且没镐没木, 先砍原木做木镐再挖石合炉, 不派smelt连败` }
    return { action: 'collect_stone', count: 8 - cobble, ready: false, missing: 'cobblestone',
      reason: `没熔炉圆石${cobble}/8, 先挖${8 - cobble}圆石合熔炉再烤, 不派smelt连败` }
  }
  if (!(inv.crafting_table > 0) && !st.tableNear && planks < 4 && logs < 1)
    return { action: 'collect_log', count: 1, ready: false, missing: 'table_wood',
      reason: '圆石够合熔炉但没工作台也没木板/原木做台, 先砍1原木做台再合炉, 不派smelt连败' }
  return { action: 'smelt', ready: true, reason: '圆石8+工作台前置齐, 合熔炉烤肉' }
}
// 回营熔断后迁营(业主2026-12-20拍板猎区旁立新床): 回营3次无进展且离营>64,
// 白天不再反复回旧营/猎旧区, 强制迁营判定立新床(旧床备用), 夜里先躲天亮迁
function campUnreachableRelocateDecision (st = {}) {
  if (!st.campUnreachable) return { relocate: false, reason: '回营未熔断, 正常回营/三信号迁营' }
  if (st.campDist == null || st.campDist <= 64) return { relocate: false, reason: '离营<=64, 回营熔断只冷却不迁营' }
  if (st.isNight) return { relocate: false, reason: '夜里回营熔断先躲藏, 天亮迁营立新床' }
  if (st.hostileDist != null && st.hostileDist < 8) return { relocate: false, reason: '怪贴脸先撤, 不原地迁营' }
  return { relocate: true, reason: `回营熔断且离营${Math.round(st.campDist)}格>64, 白天猎区旁迁营立新床旧床备用, 不反复回旧营熔断` }
}
// 床口径统一(2026-12-21 00:28 sleep报没床审计却床仍在): 已知campBed按床本身距离走,
// 不按营地中心距离/扫营地中心; 到床边扫不到实块才判记忆过期清记录, 远了如实报床远不报没床
function knownBedSleepDecision (st = {}) {
  if (!st.campBedKnown) return { act: 'no_known_bed', reason: '无已知营地床, 按附近床/背包床/凑羊毛处理' }
  const d = st.bedDist == null ? 999 : st.bedDist
  if (d <= 256) return { act: 'go_known_bed', reason: `已知营地床距${Math.round(d)}格<=256, 直奔床边验实块睡设重生, 不报没床` }
  return { act: 'known_bed_far', reason: `已知营地床距${Math.round(d)}格>256太远夜里不跨图, 如实报床远就地躲藏/临时床, 不报没床` }
}
// 极残取箱食距离门(2026-12-21 00:45血4夜里取记忆箱熟羊肉跨怪区死亡110):
// 箱食审计0但记忆旧箱有粮时不跨图送死, 夜里只取24格内/白天128格内, 远了先躲藏
function lowHpChestFoodDecision (st = {}) {
  const d = st.chestFoodDist == null ? (st.campDist == null ? 999 : st.campDist) : st.chestFoodDist
  const limit = st.isNight ? 24 : 128
  if (d <= limit) return { retrieve: true, limit, reason: `极残箱食距${Math.round(d)}格<=${limit}, 取箱食吃回血` }
  return { retrieve: false, limit, reason: `极残箱食距${d >= 999 ? '未知' : Math.round(d) + '格'}>${limit}${st.isNight ? '夜里' : ''}不跨怪区取远箱送死, 先躲藏保命天亮近猎` }
}
// 柱顶判定(2026-12-18 13:47真机: 山坡一侧落差>=4被误判高柱, develop反复descend循环不发育):
// 真柱顶四侧都悬空(min>=3); 山坡至少一侧有地面(min<3)不是柱, 正常发育寻路走
function pillarTopDecision (drops = []) {
  const ds = drops.filter(d => d != null)
  if (ds.length < 4) return { pillar: false, reason: '侧落差数据不全不判柱顶' }
  const min = Math.min(...ds)
  return min >= 3
    ? { pillar: true, min, reason: `四侧落差最小${min}格真柱顶, 受控下降` }
    : { pillar: false, min, reason: `一侧落差只有${min}格是山坡不是柱, 正常发育不循环下降` }
}
// 挖洞庇护(业主建议): 不只垫高3层, 也可往下挖3层封顶地下挖矿。垫高失败3次换挖洞不原地重试
function burrowShelterDecision (st = {}) {
  if (st.hostileDist != null && st.hostileDist < 6) return { act: 'flee', reason: '怪贴脸先逃不站着挖洞' }
  const ground = st.groundName || ''
  if (/water|lava/.test(ground)) return { act: 'move', reason: '脚下水/岩浆不挖洞, 换安全地面' }
  if (/^(sand|gravel|red_sand|suspicious_sand|suspicious_gravel)$/.test(ground)) return { act: 'move', reason: '脚下沙砾会塌不挖洞, 换安全地面' }
  // 2026-12-21 02:25真机: 夜里血10垫高只放1/3格失败, 等满3次失败才挖洞=地面露天等60秒,
  // 苦力怕摸到13格后flee卡水边脱困挖方块被炸死116。垫高失败1次立刻挖洞封顶, 不露天等。
  if ((st.pillarFailStreak || 0) >= 1) return { act: 'burrow', depth: 3, reason: '垫高失败1次立刻挖洞庇护: 楼梯下挖3层封顶, 不地面露天等怪摸近' }
  if (st.preferBurrow) return { act: 'burrow', depth: 3, reason: '挖洞庇护: 楼梯下挖3层封顶留火把地下挖石煤铁' }
  return { act: 'pillar', height: 3, reason: '垫高优先, 失败1次立刻挖洞' }
}
// 紧急挖洞结果口径(2026-12-21 05:17真机: 下3层封顶被拒仍ok=true报庇护成功,
// 监测等待时骷髅10格射进来, 再挖暴露血20->2): 紧急庇护没封顶=没庇护, 报失败交垫高/flee;
// 非紧急地下发育未封顶仍算发育完成, 不误杀白天挖矿烧制。
function burrowResultDecision (st = {}) {
  if ((st.depth || 0) < 2) return { ok: false, reason: `挖洞只下${st.depth || 0}层未封顶, 不报庇护成功` }
  if (st.emergency && !st.sealed) return { ok: false, reason: '紧急挖洞封顶未成, 洞口敞着怪能射进来, 不报庇护成功交垫高/逃跑' }
  return { ok: true, reason: st.sealed ? '已封顶庇护成立' : '地下发育完成' }
}
// 已庇护判定(2026-12-21 06:04真机: 垫高失败挖洞封顶庇护成立报ok, 下一轮hide因
// lastShelter标记10分钟内不重复垫高/挖洞, sheltered却重置false, 地洞里每60秒报
// hide失败连败触发wander阶梯, 要把人从封顶地洞拽出去): 柱顶或封顶地洞(头顶2格实心)
// 且庇护标记新鲜就近, 算已庇护原地等天亮报成功; 标记在但头顶敞开又不在柱顶=已掉下/出洞,
// 不算庇护照常重新垫高挖洞, 不拿旧标记假装安全。
function hideShelteredDecision (st = {}) {
  if (st.belowSolid) return { sheltered: true, reason: '四侧悬空柱顶已庇护, 原地等天亮' }
  const markFresh = st.markAgeMs != null && st.markAgeMs < 600000
  const markNear = st.markDist != null && st.markDist < 12
  if (markFresh && markNear && (st.headAboveSolid || st.sealedAbove))
    return { sheltered: true, reason: '封顶地洞庇护标记新鲜就近(封顶在头顶2-4格), 已庇护不重复垫高挖洞, 洞里轻活等天亮' }
  return { sheltered: false, reason: '未在柱顶/封顶地洞, 需垫高或挖洞庇护' }
}
// 重生夜里庇护(2026-12-20 05:27真机: 空背包重生没垫块, respawn_safe站着睡8秒重复报ok,
// 僵尸走近打死死亡60->62): 没垫块不许露天站等, 先挖洞封顶; 已庇护才监测等待, 怪近立刻打断
function respawnShelterDecision (st = {}) {
  if (!st.isNight) return { act: 'monitored_wait', reason: '非夜里监测等待' }
  if ((st.pads || 0) >= 3 && !st.alreadyPillared) return { act: 'pillar', reason: '有垫块垫高3格防僵尸' }
  if (!st.alreadyPillared && !st.alreadyBurrowed) return { act: 'burrow', reason: '夜里没垫块不露天站等, 挖洞封顶庇护' }
  return { act: 'monitored_wait', reason: '已垫高/挖洞, 监测等待天亮怪散' }
}
// 垫高放块阈值(DeepSeek复核): 0.55高延迟下身体位置滞后放块被拒, 重试降级楼梯垫高
function pillarPlaceDecision (st = {}) {
  const attempt = st.attempt || 0
  if (attempt >= 2 || (st.latencyMs != null && st.latencyMs > 300)) return { mode: 'stairs', threshold: 0.35, reason: '高延迟/重试降级楼梯垫高, 阈值0.35不硬等0.55' }
  return { mode: 'pillar', threshold: 0.55, reason: '正常垫高阈值0.55' }
}
// 反射入口5秒冷却豁免(13:45躲骷髅3秒后僵尸贴脸被冷却吞, 4连击打死):
// 躲远程怪≠近战安全, 掉血/贴脸/未知/玩家重打无视冷却, 冷却只拦同类预警重复
function reflexCooldownDecision (st = {}) {
  if ((st.sinceMs == null ? 99999 : st.sinceMs) >= 5000) return { blocked: false, reason: '冷却已过' }
  if ((st.hpDrop || 0) >= 2) return { blocked: false, reason: `4秒掉血${st.hpDrop}无视反射冷却` }
  if (st.hostileDist != null && st.hostileDist < 3) return { blocked: false, reason: `贴脸怪${st.hostileDist.toFixed ? st.hostileDist.toFixed(1) : st.hostileDist}格无视反射冷却` }
  if (st.unknownHit || st.playerHit) return { blocked: false, reason: '未知/玩家重打无视反射冷却' }
  return { blocked: true, reason: '5秒冷却内同类预警不重复触发' }
}
// 重生前旧伤害不触发反射(2026-12-21 02:27真机: 苦力怕炸死伤害9.7记在lastAttacker,
// 重生满血无怪, 4秒窗内反射两次打断respawn_safe报零进展): 伤害时刻必须在最近死亡之后才算新伤害。
function reflexHitFreshDecision (st = {}) {
  if (st.hitAt == null) return { fresh: false, reason: '无伤害记录' }
  if (st.lastDeathAt && st.hitAt <= st.lastDeathAt) return { fresh: false, reason: '伤害在重生前, 旧账不打断重生保命' }
  if ((st.now || 0) - st.hitAt >= 4000) return { fresh: false, reason: '伤害已过4秒窗' }
  return { fresh: true, reason: '新伤害4秒窗内反射保命' }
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
  if (st.currentName === 'develop' && ['respawn_safe','hide'].includes(st.currentPlanAction)) {
    const arb = safetyArbiterDecision({ hp: st.hp, meleeDist: st.hostileDist, creeperDist: st.creeperDist, rangedDist: st.rangedDist, rangedNear: st.rangedDist != null && st.rangedDist <= 24, inLava: st.inLava, currentAction: st.currentPlanAction })
    if (!arb.preempt || arb.act == null) return { interrupt: false, reason: '保命仲裁: ' + arb.reason }
    if (st.hostileDist != null && st.hostileDist >= 4 && !(st.creeperDist != null && st.creeperDist < 7) && !st.unknownHit && !st.playerHit)
      return { interrupt: false, reason: '庇护进行中怪未贴脸, 先封顶/垫完不被flee抢占' }
  }
  return { interrupt: true, reason: '正常保命反射' }
}
// 庇护进行中不被flee抢占(2026-12-21 02:40-02:44真机连死3次116->119: respawn_safe/hide挖洞垫高
// 刚开始就被flee反射+主线flee双路打断, 挖洞只下0-1层未封顶反复重启, 僵尸摸到贴脸连打血15->4;
// 垫高3/3成功后flee又把人从柱顶拽下来)。怪未贴脸(>=4格)且苦力怕未进7格时, 把洞封顶/柱垫完
// 本身就是保命; 贴脸/苦力怕/未知/玩家重打仍立刻逃。
function shelterFleeGateDecision (st = {}) {
  if (st.currentName !== 'develop' || !['respawn_safe', 'hide'].includes(st.currentPlanAction)) {
    return { block: false, reason: '非庇护计划, flee正常抢占' }
  }
  if (st.inLava || st.unknownHit || st.playerHit) return { block: false, reason: '岩浆/未知/玩家重打, 立刻逃不庇护' }
  if (st.creeperDist != null && st.creeperDist < 7) return { block: false, reason: `苦力怕${st.creeperDist.toFixed ? st.creeperDist.toFixed(1) : st.creeperDist}格<7, 先退引爆距离不站着挖洞` }
  if (st.hostileDist != null && st.hostileDist < 4) return { block: false, reason: `怪贴脸${st.hostileDist.toFixed ? st.hostileDist.toFixed(1) : st.hostileDist}格<4, 挖洞来不及先逃` }
  return { block: true, reason: '庇护挖洞/垫高进行中且怪未贴脸, flee抢占只会让洞永远封不了顶, 先把庇护做完' }
}
// hunt零收获记账(2026-12-21 03:08真机: 打猎2只生羊肉2+生牛肉1, 只因熔炉差1圆石熟食0,
// detail含"熟食0/4"被旧正则误记零收获第21轮, 计数与事实相反还驱动换区/挖石误判):
// 猎到猎物=这片有猎物, 清零; 只有真打猎0只才记一轮。
function huntZeroIncrementDecision (detail = '') {
  const d = String(detail || '')
  const m = d.match(/打猎(\d+)只/)
  const kills = m ? Number(m[1]) : null
  if (kills != null && kills > 0) return { increment: false, clear: true, kills, reason: `打猎${kills}只已有收获, 熟食未烤成是熔炉前置问题不记零收获` }
  if (/未实际搜猎|未搜猎/.test(d)) return { increment: false, clear: false, kills, reason: '拴绳/段数上限秒停未实际搜猎, 不是这片没猎物证据不记零收获(2026-12-21 15:38真机有羊huntZero2->49)' }
  if (/残血撤退|被新技能打断|被打断|远程怪撤退|进猎区前扫到远程怪/.test(d)) return { increment: false, clear: false, kills, reason: '撤退/打断不算零收获证据' }
  if (kills === 0) return { increment: true, clear: false, kills, reason: '真打猎0只记零收获一轮' }
  return { increment: false, clear: false, kills, reason: '无零收获证据不记账' }
}
// 露头矿劫持门禁(2026-12-21 03:09真机: 生羊肉2待烤、圆石7/8、木板1做不了工作台,
// 计划砍树补木板被露头煤劫持, 悬崖边绕煤卡住摔血18->14还被骷髅28格射):
// 煤/铜是低价值储备, 有生肉没熟食时不许抢食物链计划; 铁以上仍可优先。
function orePreemptDecision (st = {}) {
  const ore = String(st.ore || '')
  const lowValue = /coal_ore|copper_ore/.test(ore)
  if (lowValue && (st.rawFood || 0) > 0 && (st.cooked || 0) === 0) {
    return { preempt: false, reason: `生肉${st.rawFood}待烤熟食0, ${ore}低价值储备不劫持补木板/合熔炉食物链` }
  }
  if (lowValue && st.hp != null && st.hp < 16) return { preempt: false, reason: `血${Math.round(st.hp)}<16, ${ore}不值得悬崖边绕挖掉血` }
  return { preempt: true, reason: '露头矿可优先挖' }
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
    { id: 'food_carry', name: '常备熟食', ok: cooked >= 2, accept: `常备熟食${cooked}/2` },
    { id: 'camp', name: '营地', ok: !!st.hasCamp, accept: st.hasCamp ? '营地已建成标记' : '营地未建成' },
    { id: 'chest_food', name: '床边存粮', ok: (st.chestFood || 0) >= 2, accept: `床边箱粮${st.chestFood || 0}` },
    { id: 'iron', name: '铁套', ok: tier('pickaxe') >= 3 && tier('sword') >= 3, accept: `铁镐${tier('pickaxe') >= 3 ? 1 : 0}铁剑${tier('sword') >= 3 ? 1 : 0}铁锭${inv.iron_ingot || 0}` },
    { id: 'diamond', name: '钻石', ok: tier('pickaxe') >= 4, accept: `钻石${inv.diamond || 0}钻镐${tier('pickaxe') >= 4 ? 1 : 0}` }
  ]
  const cur = steps.findIndex(s => !s.ok)
  return { steps, current: cur === -1 ? steps.length : cur + 1,
    currentName: cur === -1 ? '主线完成持续发育' : steps[cur].name,
    text: steps.map((s, i) => `${i + 1}${s.name}${s.ok ? '✓' : i === cur ? '←当前(' + s.accept + ')' : ''}`).join(' ') }
}
// 第一阶段评分(业主2026-12-20定): 全部完成=100分, 四项实数计分只认背包/箱子实数不认自评。
// 铁甲全套30(头盔/胸甲/护腿/靴子各7.5, 钻石/下界合金算达标) +
// 铁工具全套30(镐/剑/斧/锹/锄各5 + 盾5) + 食物储备25(身上熟食+床边箱粮共32满分, 生肉不计防假分) +
// 垫脚方块15(泥土/圆石/石头等64个满分)。分数涨=真进步; 30分钟不涨触发反思。
const SCAFFOLD_RE = /^(dirt|coarse_dirt|cobblestone|stone|grass_block|deepslate|cobbled_deepslate|netherrack|granite|diorite|andesite|tuff|sand|red_sand|gravel)$/
function scaffoldCountOf (inv = {}) { return countOf(inv, SCAFFOLD_RE) }
function progressScore (st = {}) {
  const inv = st.inventory || {}
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) || has('netherite_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const armorTier = p => has('diamond_' + p) || has('netherite_' + p) ? 4 : has('iron_' + p) ? 3 : 0
  const cooked = st.cooked != null ? st.cooked : cookedFoodCount(inv)
  const raw = st.raw != null ? st.raw : countOf(inv, RAW_MEAT_RE)
  const chestFood = st.chestFood || 0
  const foodReserve = cooked + chestFood
  const scaffold = st.scaffold != null ? st.scaffold : scaffoldCountOf(inv)
  const armorPieces = ['helmet', 'chestplate', 'leggings', 'boots']
  const toolPieces = ['pickaxe', 'sword', 'axe', 'shovel', 'hoe']
  const parts = {
    ironArmor: armorPieces.filter(p => armorTier(p) >= 3).length * 7.5,
    ironTools: toolPieces.filter(p => tier(p) >= 3).length * 5 + (has('shield') ? 5 : 0),
    foodReserve: Math.min(32, foodReserve) / 32 * 25,
    scaffold: Math.min(64, scaffold) / 64 * 15
  }
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0) * 10) / 10
  const missing = []
  const armorZh = { helmet: '铁头盔', chestplate: '铁胸甲', leggings: '铁护腿', boots: '铁靴子' }
  const toolZh = { pickaxe: '铁镐', sword: '铁剑', axe: '铁斧', shovel: '铁锹', hoe: '铁锄' }
  for (const p of armorPieces) if (armorTier(p) < 3) missing.push(armorZh[p])
  for (const p of toolPieces) if (tier(p) < 3) missing.push(toolZh[p])
  if (!has('shield')) missing.push('盾')
  if (foodReserve < 32) missing.push(`食物储备${foodReserve}/32`)
  if (scaffold < 64) missing.push(`垫脚方块${scaffold}/64`)
  const correction = '评分只记录不指挥顺序, 按处境发育'
  const r1 = n => Math.round(n * 10) / 10
  return { score, parts, cooked, raw, chestFood, foodReserve, scaffold, missing, correction,
    stage1Done: score >= 100,
    text: `总分${score}/100 第一阶段 铁甲${r1(parts.ironArmor)}/30(${armorPieces.filter(p => armorTier(p) >= 3).length}/4件) 铁工具${r1(parts.ironTools)}/30(${toolPieces.filter(p => tier(p) >= 3).length}/5件+盾${has('shield') ? 1 : 0}/1) 食物储备${r1(parts.foodReserve)}/25(熟食${cooked}+箱粮${chestFood}=${foodReserve}/32) 垫脚${r1(parts.scaffold)}/15(${scaffold}/64)${missing.length ? ' 缺:' + missing.join(',') : ' 第一阶段全部完成'} 纠正:${correction}` }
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
function wholeTreeDecision ({ want = 4, got = 0, totalLogs = 0, hp = 20 } = {}) {
  // 砍树砍全是业主硬要求(2026-12-21隔离亲眼见砍2根就走留悬空树干):
  // 小额补料砍够也不跳过整树清扫, 巨树靠先合木斧提速; 只有极残(hp<=6)保命才停。
  if (hp <= 6)
    return { whole: false, reason: `血${Math.round(hp)}极残保命, 暂停整树清扫先撤退回血` }
  return { whole: true, reason: `砍树砍全不留悬空(要${want}已砍${got}总数${totalLogs})` }
}
// 整树连通扫描: 从已砍点出发26邻域连通原木全抓(树枝斜伸2-3格/底段在已砍点下方/高树顶
// 都不漏), 旧扫描只查主干柱±1格且从已砍最低点往上, 树枝和底段必漏。isLog(x,y,z)->bool
function treeConnectedLogs (seeds = [], isLog = () => false) {
  if (!seeds.length) return []
  const minY = Math.min(...seeds.map(s => s.y))
  const seen = new Set(); const out = []; const queue = []
  const inBounds = (x, y, z) => y >= minY - 4 && y <= minY + 32 &&
    seeds.some(s => Math.abs(x - s.x) <= 5 && Math.abs(z - s.z) <= 5)
  // 种子只认已砍点26邻域的原木, 再连通扩散; 整柱扫描会把断开的邻树/悬空段误抓
  for (const s of seeds) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    const x = s.x + dx, y = s.y + dy, z = s.z + dz, k = `${x},${y},${z}`
    if (!seen.has(k) && inBounds(x, y, z) && isLog(x, y, z)) { seen.add(k); queue.push({ x, y, z }) }
  }
  while (queue.length) {
    const c = queue.shift(); out.push(c)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dy && !dz) continue
      const x = c.x + dx, y = c.y + dy, z = c.z + dz, k = `${x},${y},${z}`
      if (seen.has(k) || !inBounds(x, y, z) || !isLog(x, y, z)) continue
      seen.add(k); queue.push({ x, y, z })
    }
  }
  return out.sort((a, b) => a.y - b.y)
}
// 窄沟/坑脱困: 两面以上2格高墙=横挖只挖出凹槽出不去(2026-12-21业主视频窄沟原地跳撞墙),
// 必须垫柱升过墙高再走; 没垫块先挖墙面天然块凑垫块。wallHeights=四方向墙高数组
function trenchEscapeDecision ({ wallHeights = [], scaffold = 0 } = {}) {
  const walls = wallHeights.filter(h => h >= 2)
  if (walls.length < 2) return { act: 'none', reason: `2格高墙${walls.length}面, 不是窄沟坑, 走常规脱困` }
  const height = Math.min(Math.max(...walls), 6)
  if (scaffold >= height) return { act: 'pillar', height, reason: `窄沟${walls.length}面墙高${height}, 垫柱${height}格升过墙再走, 不横挖凹槽不原地跳` }
  return { act: 'dig_then_pillar', height, need: height - scaffold,
    reason: `窄沟${walls.length}面墙高${height}垫块${scaffold}不够, 先挖墙面天然块凑${height - scaffold}个再垫柱` }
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
  // 半径64(2026-12-21 06:15-06:28真机连死10次140->150: 逃着死死亡点散布>32格,
  // 连死计数每轮重置为1, campUnsafe永不触发, 重生后反复回箱/砍树撞怪群)
  const near = prev && prev.x != null && pos && Math.hypot(prev.x - pos.x, prev.z - pos.z) <= 64
  const count = (prev && near && now - (prev.lastAt || 0) < 300000) ? (prev.count || 1) + 1 : 1
  return { count, lastAt: now, x: pos ? Math.round(pos.x) : null, z: pos ? Math.round(pos.z) : null,
    campUnsafeUntil: count >= 2 ? now + 600000 : (prev && prev.campUnsafeUntil) || 0 }
}
function respawnSafetyDecision (st = {}) {
  const now = st.now || Date.now()
  const unsafe = !!(st.campUnsafeUntil && now < st.campUnsafeUntil)
  // 刚重生血<15/怪贴脸: 不等连死判定, 先远离路上做木剑(DeepSeek 2026-12-19)
  const esc = respawnEscapeDecision({ ...st, campUnsafe: unsafe })
  // 白天无怪不锁(2026-12-21 03:45真机: 重生后被蜘蛛打到血3, justRespawned三分钟窗内
  // 白天怪0仍反复respawn_safe原地监测等待报ok零进展, 饥饿15->12没砍树没合剑没找食;
  // 执行层白天只会monitored_wait, 与"疾跑远离路上做木剑"文案相反)。白天怪不在16格内
  // 交lowHpNoFood砍2原木合木剑近猎; 夜里/怪近仍先保命远离躲藏。
  const hostileClose = st.hostileNear || (st.hostileDist != null && st.hostileDist < 16)
  if (st.justRespawned && esc.act === 'flee_then_sword' && (st.isNight || hostileClose)) return { act: 'respawn_safe', unsafe: true, escape: esc.act, reason: esc.reason }
  // 刚重生空手怪在16格内(2026-12-21 06:15真机: 满血怪11.4格esc=sword_then_flee未被上面
  // 接住, 计划立刻retrieve_material回箱撞怪群, flee报安全->回箱->反射flee循环连死):
  // 白天也先远离怪区, 不回箱不原地砍树; 怪散到16格外再砍树合木剑
  if (st.justRespawned && st.hasWeapon === false && hostileClose) return { act: 'respawn_safe', unsafe: true, escape: 'unarmed_hostile_close', reason: '刚重生空手怪在16格内, 先远离怪区不回箱不原地砍树' }
  // 夜里刚重生空手不原地砍树(2026-12-20 02:41-02:44真机: 床边重生collect_log连死3次,
  // 死亡点相距>32连死判定被重置、怪未贴脸时旧规则放行): 先地洞/垫高躲到天亮或怪散
  if (st.justRespawned && st.isNight && !st.hasWeapon) return { act: 'respawn_safe', unsafe: true, escape: 'night_no_weapon', reason: '夜里刚重生没武器, 先地洞封顶/垫高躲藏不原地砍树被怪围死' }
  if (!unsafe) return { act: 'none', unsafe: false, reason: '重生点未判定不安全' }
  if (st.hostileNear) return { act: 'respawn_safe', unsafe: true, reason: `重生点不安全(连死${st.deathStreak || 2}次)且怪在附近, 立刻远离危险点不取箱不睡觉不砍树` }
  if (st.isNight) return { act: 'respawn_safe', unsafe: true, reason: `重生点不安全(连死${st.deathStreak || 2}次)夜里禁回营地, 躲到天亮或怪散再发育` }
  // 白天无怪不锁 respawn_safe: 21:02真机连死3次后白天原地sleep循环报ok零进展, 正常玩家天亮无怪立刻砍树做木剑换区
  return { act: 'none', unsafe: true, reason: '重生点不安全但已天亮无怪, 立刻砍树做武器换区发育不原地等' }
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
// 卡床自救: 天亮/试睡超时/技能已不在睡觉却仍isSleeping, 强制wake离开床
function bedWakeDecision (st = {}) {
  if (!st.isSleeping) return { wake: false, reason: '没在睡觉' }
  const tod = st.timeOfDay
  const daytime = tod != null && (tod < 12500 || tod >= 23500)
  const timeoutMs = st.othersOnline ? 70000 : 190000
  if (daytime) return { wake: true, reason: '天亮强制起床离开床' }
  if ((st.elapsedMs || 0) >= timeoutMs) return { wake: true, reason: `试睡${Math.round(timeoutMs / 1000)}秒超时强制起床` }
  if (st.currentSkill && !['sleep', 'develop', 'camp', 'go_home'].includes(st.currentSkill) && (st.elapsedMs || 0) >= 10000) {
    return { wake: true, reason: `当前技能${st.currentSkill}不是睡觉却卡床, 强制起床` }
  }
  return { wake: false, reason: '正常试睡等待跳夜' }
}
// 卡住求助事实门禁: 前方空气/天然地形不许说建筑开门; 四周真被门/人造墙围住才说
function blockedChatDecision (st = {}) {
  const names = (st.surrounding || []).filter(Boolean)
  const door = names.some(n => /(_door|_trapdoor|_fence_gate)$/.test(n))
  const manMade = names.filter(n => isManMadeBlock(n)).length
  const enclosed = (st.blockedDirs || 0) >= 4 && (st.diggableDirs || 0) === 0
  if (!enclosed) return { say: false, reason: '没真卡死/还有可挖或可走方向, 不乱喊开门' }
  if (!door && manMade < 3) return { say: false, reason: '前方不是门/建筑, 不说开门' }
  return { say: true, reason: door ? '真被门/建筑围住' : '真被建筑墙围住' }
}
// developPlan早期阶段表(表化增量第一步): 紧急食物最高优先, 顺序即优先级不可重排
const DEVELOP_EARLY_STAGES = [
  { stage: 'emergency_eat', when: c => c.food <= 6 && (c.foodItems || c.emergencyFood),
    act: c => ({ action: 'eat', stage: c.stage, reason: `饥饿${c.food}紧急, 立刻吃任何食物(${c.foodItems ? '含生肉应急' : '腐肉应急'})保命` }) },
  // 夜里饥饿3-6没食物没猎物在手边: 先垫高3格庇护保命天亮再找食, 不夜猎送死(09:35真机);
  // 饥饿<=2离天亮还远再hide必饿到掉血(2026-12-21 12:08真机饥饿4->0血20->5停机),
  // 落到下面emergency_hunt夜猎搏一把; 天亮临近(tod>=21500)仍躲完最后一段
  { stage: 'night_starve_hide', when: c => c.food <= 6 && (c.food >= 3 || (c.timeOfDay != null && c.timeOfDay >= 21500)) && !c.foodItems && !c.emergencyFood && c.isNight && !c.preyNear,
    act: c => ({ action: 'hide', stage: c.stage, reason: `夜里饥饿${c.food}没食物没猎物在手边, 先垫高3格庇护保命, 天亮再找食, 不夜猎被怪打死清零` }) },
  // 骷髅守猎场: 紧急hunt必被零容忍撤退, 先换场(14:42真机血8饥饿6零收获9轮来回跳)
  // 2026-12-21 03:54-04:10真机: hp<=4单独触发时24格怪0, flee执行层原地站稳报ok,
  // develop4秒一轮死循环16分钟血饥饿不变。守猎场flee只认真远程怪在24格内;
  // 残血无怪交lowHpNoFood/近猎找食, 怪贴脸由保命反射与残血flee规则处理。
  { stage: 'ranged_guard_flee', when: c => !c.foodItems && !c.preyNear && c.ranged24 &&
      ((c.food <= 9 && (c.huntZeroStreak || 0) >= 2 && c.hp <= 12) ||
       (c.food <= 12 && (c.huntZeroStreak || 0) >= 3 && c.hp <= 16 && !c.isNight)), // 04:44血14.5饥饿9零收获4守猎区打转: 白天放宽到血<=16先撤换区
    act: c => ({ action: 'flee', stage: c.stage, reason: `远程怪24格内守猎场且hunt零收获${c.huntZeroStreak}轮, 先撤换区域采食, 不原地hunt-camp来回跳耗粮` }) },
  { stage: 'emergency_hunt', when: c => c.food <= 6 && !c.foodItems && !c.emergencyFood,
    act: c => ({ action: 'hunt', stage: c.stage, reason: `饥饿${c.food}紧急没食物, 立刻打猎采食(附近有羊先打羊), 中断一切` }) }
]
// 冲突静态检查: 枚举早期阶段条件组合, 同状态多命中只许表序第一命中(优先级), 无命中且饥饿<=6为空转点
function developEarlyStageCheck () {
  const issues = []
  for (const food of [5, 10]) for (const foodItems of [0, 1]) for (const emergencyFood of [0, 1])
    for (const isNight of [false, true]) for (const preyNear of [false, true]) {
      const ctx = { food, foodItems, emergencyFood, isNight, preyNear, stage: 'wood' }
      const hits = DEVELOP_EARLY_STAGES.filter(r => r.when(ctx))
      if (food <= 6 && !hits.length) issues.push(`饥饿${food}无命中空转`)
      if (hits.length > 1 && !['emergency_eat', 'night_starve_hide'].includes(hits[0].stage)) issues.push(`多命中顺序异常:${hits.map(h => h.stage).join(',')}`) // 多命中按表序取第一即优先级, 夜里hide压过hunt是设计
    }
  return { ok: !issues.length, issues, stages: DEVELOP_EARLY_STAGES.map(r => r.stage) }
}
// 取箱失败冷却须记多物品(2026-12-21 12:31真机: birch_log/dark_oak_log交替取箱失败,
// 单槽retrieveFail被后一个顶掉, 前一个立刻解冻来回翻派3分钟零到账): 失败按物品各记5分钟,
// 成功只清该物品; 兼容旧单槽{item,at}与数组格式
function retrieveFailActive (rf, name, now) {
  if (!rf || !name) return false
  const t = now || Date.now()
  if (Array.isArray(rf)) return rf.some(x => x && x.item === name && t - x.at < 300000)
  if (rf.items) return rf.items[name] != null && t - rf.items[name] < 300000
  return rf.item === name && t - rf.at < 300000
}
function retrieveFailRecord (rf, item, ok, now) {
  const t = now || Date.now()
  const items = {}
  if (rf && rf.items) for (const [n, at] of Object.entries(rf.items)) if (t - at < 300000) items[n] = at
  else if (Array.isArray(rf)) for (const x of rf) if (x && x.item && t - x.at < 300000) items[x.item] = x.at
  else if (rf && rf.item && t - rf.at < 300000) items[rf.item] = rf.at
  if (item) { if (ok) delete items[item]; else items[item] = t }
  return { items }
}
function developPlanRaw (st = {}) {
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
  // 现在真能吃的: 非生肉食物, 或常备熟食到吃时机(eatCookedDecision与执行层同口径), 或紧急吃生肉
  // 只有1块生牛肉时计划eat会反复失败空转(单人训练实测), 这种情况应打猎/烤肉不是eat
  const edibleNow = countOf(inv, /^(bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|potato|cookie|pumpkin_pie)/) +
    (eatCookedDecision({ hp, food, cooked: cookedFoodCount(inv) }).eat ? cookedFoodCount(inv) : 0) +
    (food <= 6 || hp <= 8 ? countOf(inv, RAW_MEAT_RE) : 0) + (food <= 6 || (hp <= 12 && cookedFoodCount(inv) === 0) ? emergencyFood : 0) // 残血熟食0腐肉应急顶饥饿回血(07:04血8.1饥饿9腐肉4不吃)
  // 箱子里已收集的材料先取用转成品, 不重复收集躺箱子不用(2026-12-17用户: 收集了根本不会用)
  const chestItems = st.chestItems || {}
  const chestNear = st.campDist == null || st.campDist <= 128
  const chestFind = re => chestNear
    ? Object.entries(chestItems)
        // 取箱刚失败(够不着/记忆过期)5分钟内不重复派同一物品, 先本地收集/主线推进防卡死
        .filter(([n, c]) => c > 0 && re.test(n) && !retrieveFailActive(st.retrieveFail, n, st.now))
        .sort((a, b) => b[1] - a[1])[0] : null
  const retrieveMat = (found, need, why) => found
    ? { action: 'retrieve_material', item: found[0], count: Math.min(need, found[1]), stage,
        reason: `箱子里有${found[0]}x${found[1]}, 先取${Math.min(need, found[1])}个${why}, 不重复收集` } : null
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const logs = countOf(inv, /(_log|_wood|_stem|_hyphae)$/)
  const planks = countOf(inv, /_planks$/)
  const samePlanks = Math.max(0, ...Object.entries(inv).filter(([n]) => /_planks$/.test(n)).map(([, c]) => c)) // 混色木板合不了棍/台
  // 盾配方同样要6同种木板(12:43真机橡木板5+白桦板4总数9, recipesFor为空合盾失败):
  // 选与现有木板同种的原木补板, 不拿总数冒充
  const shieldLogPick = () => Object.keys(inv).filter(n => /(_log|_wood|_stem|_hyphae)$/.test(n))
    .sort((a, b) => (inv[b.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks')] || 0) - (inv[a.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks')] || 0))[0]
  const cobble = inv.cobblestone || 0
  const woodState = { logs, samePlanks, stick: inv.stick || 0, hasTable: has('crafting_table'),
    tableNear: st.tableNear, hasPickaxe: tier('pickaxe') >= 1,
    logPlanksItem: (shieldLogPick() || 'oak_log').replace(/(_log|_wood|_stem|_hyphae)$/, '_planks') }
  const stage = tier('pickaxe') >= 3 ? 'iron' : tier('pickaxe') >= 2 ? 'stone' : 'wood'
  const stoneKitReady = tier('pickaxe') >= 2 && tier('axe') >= 2 && tier('sword') >= 2 && tier('shovel') >= 2
  const stoneCoreReady = tier('pickaxe') >= 2 && tier('sword') >= 2 // 合成石件判定, 与打猎武器门槛分开
  const coreKitReady = tier('sword') >= 1 || tier('axe') >= 1 || has('bow') || has('crossbow') || has('trident') // 2026-12-18业主: 有武器(剑/斧等)就能猎, 不等石套齐全/石剑
  // hunt零收获换方法(2026-12-19 20:41-21:00真机: 木剑hunt三轮零收获死亡1次石套始终0,
  // coreKitReady=有武器导致旧huntZeroSwitch永远false, 文案先挖石实际反复hunt):
  // 第1轮零收获仍换方向猎(业主有武器就能猎), >=2轮且没石核心件(石镐+石剑)转挖石/补镐,
  // 合出石核心件后hunt零收获走换区探索; 猎物手边/怪近/饥饿<=6紧急仍先猎保命
  const huntZeroSwitch = !stoneCoreReady && food > 6 && !st.preyNear && !st.hostileNear &&
    (st.huntZeroStreak || 0) >= 2
  // developPlan表化增量第一步(2026-12-18): 紧急食物三段抽成阶段表, 顺序与原if瀑布完全一致,
  // when/act纯函数可枚举冲突; 后续逐阶段迁移(石套/食物/盾), 每段跑scenarios回归
  const earlyCtx = { food, foodItems, emergencyFood, isNight: !!st.isNight, timeOfDay: st.timeOfDay, preyNear: !!st.preyNear, stage, hp, ranged24: !!st.ranged24, huntZeroStreak: st.huntZeroStreak || 0 }
  for (const row of DEVELOP_EARLY_STAGES) if (row.when(earlyCtx)) return row.act(earlyCtx)
  // 重生保命优先于取箱/营地/睡觉/主线: 连死判定不安全时夜里或怪近先远离躲藏
  const respawnSafe = respawnSafetyDecision({ campUnsafeUntil: st.campUnsafeUntil, deathStreak: st.deathStreak,
    isNight: st.isNight, hostileNear: st.hostileNear, now: st.now,
    justRespawned: st.justRespawned, hp, hostileDist: st.hostileDist,
    hasWeapon: tier('sword') >= 1 || tier('axe') >= 1 }) // 此前漏传justRespawned/hp/怪距, 重生保命决策在develop里永不触发
  if (respawnSafe.act === 'respawn_safe') return { action: 'respawn_safe', stage, reason: respawnSafe.reason }
  // 保命底座(DeepSeek 2026-12-19): 存粮>=4留2立刻存 > 床立刻放, 压过普通动作只被flee/eat(早期表)打断
  const storeDec = storeFoodDecision({ cooked: cookedFoodCount(inv), isNight: st.isNight,
    hostileDist: st.hostileDist, packedForTravel: st.packedForTravel,
    hasChest: !!st.chestKnown, woodAvailable: planks + logs * 4 }) // 远箱有粮不算近箱: 否则没木也派store空转(02:20真机连败7次)
  if (storeDec.needWood) return { action: 'collect_log', count: storeDec.needWood, stage, reason: storeDec.reason }
  if (storeDec.store) return { action: 'store_food', stage, reason: storeDec.reason }
  const bedDec = bedPlaceDecision({ hasBedItem: Object.keys(inv).some(n => /_bed$/.test(n) && inv[n] > 0),
    campBedKnown: st.campBedKnown, relocate: !!st.relocateCamp, y: st.y, hostileDist: st.hostileDist })
  if (bedDec.place) return { action: 'place_bed', relocate: !!st.relocateCamp, stage, reason: bedDec.reason }
  const lowHpNoFood = lowHpNoFoodDecision({ hp, edibleNow, hasWeapon: tier('sword') >= 1 || tier('axe') >= 1,
    hostileNear: st.hostileNear, ranged24: st.ranged24, preyNear: st.preyNear, hostile16: st.hostile16,
    isNight: st.isNight, food, y: st.y, samePlanks, logs, stick: inv.stick || 0, hasTable: has('crafting_table'),
    tableNear: st.tableNear, logPlanksItem: (shieldLogPick() || 'oak_log').replace(/(_log|_wood|_stem|_hyphae)$/, '_planks') })
  if (lowHpNoFood) return { ...lowHpNoFood, stage }
  // 白天窗口(Q2): 存箱已在上, 窗口内取食/烤肉压过hunt与普通发育; 保命eat先行, 怪近不抢flee
  const dawnWin = dawnWindowDecision({ timeOfDay: st.timeOfDay, isNight: st.isNight })
  if (dawnWin.active && !st.hostileNear && !st.ranged24) {
    if (hp < 16 && food < 18 && edibleNow) return { action: 'eat', stage, reason: '天亮窗口保命插队: 残血先吃熟食回血, 再存取烤' }
    const dawnRd = retrieveFoodDecision({ cooked: cookedFoodCount(inv), chestFood: st.chestFood || 0,
      chestFoodDist: st.chestFoodDist, bedsideChest: st.bedsideChest, hp, food, ...woodState,
      isNight: st.isNight, hostileNear: st.hostileNear, hasWeapon: tier('sword') >= 1 || tier('axe') >= 1 })
    if (dawnRd.action === 'retrieve_food' || dawnRd.action === 'camp')
      return { action: dawnRd.action, item: dawnRd.item, count: dawnRd.count, pendingGoal: dawnRd.pendingGoal, subgoal: dawnRd.subgoal,
        stage, reason: dawnWin.reason + '; ' + dawnRd.reason }
    const dawnRaw = countOf(inv, /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/)
    if (dawnRaw > 0 && (has('furnace') || st.furnaceNear || cobble >= 8)) {
      const rawName0 = Object.keys(inv).find(n => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(n))
      return { action: 'smelt', item: rawName0, stage, reason: dawnWin.reason + `; 生肉${dawnRaw}先烤熟存取, 不先hunt搜索` }
    }
  }
  // 熔炉到时回来取: 不守但不忘, 烧好优先取(紧急食物之后)
  if (st.furnaceDue && !st.packedForTravel && (st.furnaceDist == null || st.furnaceDist <= furnaceMaxDist(st.furnaceDue.count || 1)) && hp > 8) return { action: 'collect_furnace', stage, reason: `熔炉在${st.furnaceDue.x},${st.furnaceDue.y},${st.furnaceDue.z}烧${st.furnaceDue.item}x${st.furnaceDue.count}已到时, 回去取不忘(1件只顺路取, 批量才跑远, 溺水教训)` }
  // P1-1 回家闭环触发(紧急食物/熔炉之后): 夜临近/背包满/贵重/补给低回家, 不野外散落箱子床
  const homeLoop = homeLoopDecision({ hasHome: st.hasHome, homeDist: st.homeDist, packedForTravel: st.packedForTravel,
    timeOfDay: st.timeOfDay, isNight: st.isNight, emptySlots: st.emptySlots, valuable: st.valuable,
    cooked: cookedFoodCount(inv), chestFood: st.chestFood, taskDone: st.taskDone,
    goHomeFail: st.goHomeFail, now: st.now })
  if (homeLoop && hp > 8 && food > 6) return { action: 'go_home', stage, reason: homeLoop.reason }
  // 床保命最优先(紧急吃食之后): 同色羊毛+木板够立刻合床, 白天也不被hunt截走(23:39羊毛4清零教训)
  const woolBedEarly = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  if (woolBedEarly && (!st.campBedKnown || st.relocateCamp) && (!st.bedNear || st.relocateCamp) && (st.y == null || st.y >= 55) &&
      (st.hostileDist == null || st.hostileDist >= 8) && hp > 4 &&
      !Object.keys(inv).some(n => /_bed$/.test(n) && inv[n] > 0)) {
    const bp = bedCraftPlan(inv, { tableNear: st.tableNear })
    if (bp.action === 'craft_bed') return { action: 'craft', item: bp.item, stage, reason: bp.reason + ', 床保命优先于打猎躲藏' }
    if (bp.action === 'craft_planks') return { action: 'craft', item: bp.planksItem, count: 4, stage, reason: bp.reason }
    if (bp.action === 'collect_log' && !st.isNight) return { action: 'collect_log', count: bp.count, stage, reason: bp.reason }
  }
  // 死亡重建剑镐双缺: 先合木剑+木镐再砍/猎/取食(18:08连砍11棵无剑镐死亡96);
  // 材料够夜里也原地合, 不够夜里不外出砍树落到躲藏, 怪近/饥饿<=6保命优先不截
  if (tier('sword') < 1 && tier('axe') < 1 && tier('pickaxe') < 1 && food > 6 && !st.hostileNear && !st.ranged24 && !(st.y != null && st.y < 55) &&
      !(Object.keys(inv).some(n => /_wool$/.test(n) && inv[n] >= 3) && bedCraftPlan(inv, { tableNear: st.tableNear }).action === 'craft_bed') &&
      !(st.furnaceDue && (st.furnaceDist == null || st.furnaceDist <= 64))) { // 地下先escape_up; 羊毛够合床/熔炉到时近处先取, 不被重建截走
    const rb = rebuildWoodToolsDecision({ ...woodState, hasSword: false, hasPickaxe: false })
    if (rb && rb.action === 'collect_log') { const got = retrieveMat(chestFind(/(_log|_wood|_stem|_hyphae)$/), rb.count, '合木板做木剑木镐重建, 不重复砍树漂移'); if (got) return got }
    if (rb && (rb.action === 'craft' || (!st.isNight && food > 9))) return { ...rb, stage } // 饥饿<=9且要外出砍树时先紧急找食, 材料够原地合剑只要几秒仍先合
  }
  // 地下储备不够: 回地面优先于残血打猎/hide(洞里没动物, hunt 只会饿死)
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16 && food > 6) {
    return { action: 'escape_up', stage, reason: `地下 y=${Math.round(st.y)} 储备不够, 先回地面再采食回血` }
  }
  // 1 保命回血: 残血先吃熟食把饥饿顶到18+自动回血, 撤安全处等血回16+, 没食物优先采食不打架
  if (hp <= fleeHp && st.hostileNear) return { action: 'flee', stage, reason: `血量${Math.round(hp)}残血怪在附近, 先撤退到安全距离再吃东西回血, 不站着挨打吃` }
  // 骷髅守猎场换场(14:42真机血8饥饿6 hunt零收获9轮, 骷髅20格树荫不烧死, hunt零容忍撤退又重派来回跳耗粮): 先flee拉开换区域再猎
  if (!edibleNow && !st.preyNear && st.ranged24 &&
      ((hp <= fleeHp && food <= 9 && (st.huntZeroStreak || 0) >= 2) ||
       (hp <= 16 && food <= 12 && (st.huntZeroStreak || 0) >= 3 && !st.isNight))) return { action: 'flee', stage, reason: `血量${Math.round(hp)}饥饿${food}远程怪24格内守猎场且hunt零收获${st.huntZeroStreak}轮, 先撤换区域采食, 不原地hunt-camp来回跳耗粮` }
  if (hp < 16 && food < 18 && edibleNow) return { action: 'eat', stage, reason: `血量${Math.round(hp)}残血, 吃熟食把饥饿顶到18+回血(现饥饿${food}), 不打架` }
  if (hp <= fleeHp && edibleNow && food < 18 && !st.hostileNear) return { action: 'eat', stage, reason: `血量${Math.round(hp)}残血, 安全时抓紧吃东西回血(饱和度顶满), 不干等` } // 饥饿满不派eat空转(07:07腐肉顶满20后eat死循环)
  // 铁锭已在手+白天无怪: 盾压过残血hunt(12:37真机血10铁3木板5, hunt在危险区连败耗粮,
  // 只差1木板合盾却被残血采食截走): 血>=8先凑木板合盾, 有盾再猎更安全; 怪近/夜里不抢
  if (!has('shield') && (inv.iron_ingot || 0) >= 1 && hp >= 8 && food > 6 && !st.isNight && !st.hostileNear && !st.ranged24 && !st.preyNear) {
    if (samePlanks >= 6) return { action: 'craft', item: 'shield', stage, reason: '铁锭在手同种木板够6, 残血也先合盾防骷髅再打猎' }
    const shieldLog2 = shieldLogPick()
    if (shieldLog2) return { action: 'craft', item: shieldLog2.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 8, stage, reason: `铁锭在手同种木板${samePlanks}/6合盾, 先合原木凑6不残血空猎` }
    return { action: 'collect_log', count: 2, stage, reason: `铁锭在手同种木板${samePlanks}/6合盾, 白天无怪砍2原木凑木板先合盾` }
  }
  // 危险区残血先撤离再猎(12:55真机: developPlan没收到dangerNear, 反复派hunt被hunt门禁踢回,
  // flee没怪原地站稳, 血10饥饿9->8循环耗粮): 决策层先leave_danger走出危险区, 猎物手边/夜里不抢
  // 08:28真机血8饥饿15无熟食, leave_danger被flee反复打断零进展循环, 不合石剑不找食:
  // 撤离找食只在饥饿<=10, 饥饿还够先发育合石件/砍树做台。
  if (st.dangerNear && hp < 14 && food <= 10 && !st.preyNear && !st.isNight && !st.hostileNear)
    return { action: 'leave_danger', stage, reason: `血${Math.round(hp)}在危险区附近, 先撤离危险区换区域再找食, 不反复派hunt被门禁踢回耗粮` }
  // 极残无食物保命压过合石件(13:29真机血1饥饿12熟食0, 却派collect_log翻崖砍树):
  // 先取已知箱食物吃回血; 没箱食物白天猎物手边才近猎, 否则躲藏不翻崖不远猎
  const craftInPlace = (cobble >= 3 && ((inv.stick || 0) >= 2 || samePlanks >= 2 || logs >= 1)) || logs >= 2 || planks >= 4 // 原地几秒合成不拦, 只拦翻崖收集; 19:56血4原木12却hide连败, 有木先合斧/镐
  if (hp <= 4 && !edibleNow && !st.hostileNear && !craftInPlace) {
    const chestFoodFound = chestFind(/^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|cookie|pumpkin_pie)/)
    const lowHpChest = lowHpChestFoodDecision({ chestFoodDist: st.chestFoodDist, campDist: st.campDist, isNight: st.isNight })
    const gotFood = lowHpChest.retrieve ? retrieveMat(chestFoodFound, 8, '极残保命吃回血, 先吃饱顶饥饿18+再发育') : null
    if (gotFood) return gotFood
    if (chestFoodFound && !lowHpChest.retrieve && food < 18) return { action: 'hide', stage, reason: lowHpChest.reason }
    if (st.preyNear && !st.isNight && !st.ranged24) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}极残没食物, 猎物手边且无远程怪近猎补食物回血, 不翻崖砍树合石件` }
    if (!st.isNight && !st.ranged24 && (hp > 2 || st.preyNear) && (tier('sword') >= 1 || tier('axe') >= 1)) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}白天无远程怪${hp <= 2 ? '只猎手边猎物' : '近猎采食'}, 不远猎送死` }
    if (food < 18) return { action: 'hide', stage, reason: `血量${Math.round(hp)}极残没食物没箱食物猎物不在手边, 先躲安全处不翻崖砍树, 等猎物/天亮再采食` }
  }
  // 材料齐先合石核心件再躲/猎(2026-12-18 00:00真机: 血3饥饿8圆石24木棍5原木47,
  // hide两轮252秒砍树血没回, 石镐石剑一件没合评分卡死): 合成只要几秒且+18分,
  // 怪不贴脸/饥饿不紧急时不许hide/hunt截胡, 锁定合完核心件再下一步
  if (st.ranged24 && cobble >= 3 && (!stoneCoreReady || tier('axe') < 2 || tier('shovel') < 2 || !has('furnace'))) return { action: 'flee', stage, reason: '远程怪24格内先拉开28格/找掩体, 不原地合成石件当靶子(08:04骷髅20格外追上连死)' }
  if (!stoneCoreReady && !st.hostileNear && food > 6 && cobble >= 3 && (inv.iron_ingot || 0) < 3) {
    // 没工作台且木板原木凑不出4木板做台: 先砍树, 不反复合石剑报没工作台死循环(01:10真机圆石5木板1)
    if (!has('crafting_table') && !st.tableNear && planks + logs * 4 < 4)
      return { action: 'collect_log', count: 2, stage, reason: `圆石${cobble}够合石件但木板${planks}做不了工作台, 先砍2原木补木板做台再合石套` }
    if ((inv.stick || 0) < 2 && samePlanks >= 2) return { action: 'craft', item: 'stick', count: 4, stage, reason: `圆石${cobble}够合石核心件, 先补木棍合石镐石剑, 残血也不砍树空转` }
    if ((inv.stick || 0) < 2 && samePlanks < 2 && logs >= 1) {
      const logName = shieldLogPick() || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: `圆石${cobble}够合石核心件, 先合木板补木棍, 不hide砍树` }
    }
    if ((inv.stick || 0) < 2 && samePlanks < 2 && logs < 1) return { action: 'collect_log', count: 2, stage, reason: `木板混色${planks}块合不了棍, 先砍2原木补同色木板, 不craft stick空转` }
    if (tier('pickaxe') < 2 && (inv.stick || 0) >= 2) return { action: 'craft', item: 'stone_pickaxe', stage, reason: `圆石${cobble}木棍够, 立刻合石镐(+10分), 合完再合石剑, 不被hide/hunt截胡` }
    if (tier('sword') < 2 && cobble >= 2 && (inv.stick || 0) >= 1) return { action: 'craft', item: 'stone_sword', stage, reason: `圆石${cobble}木棍够, 立刻合石剑(+8分)自保打猎, 不被hide/hunt截胡` }
  }
  // 核心件齐材料还够: 熔炉/石斧/石锹一并合完再躲/猎(夜里残血hide前几秒合成+12分,
  // 熔炉是烤肉流水线前置; 怪贴脸/饥饿紧急不合)
  if (stoneCoreReady && !st.hostileNear && food > 6 && !(hp <= 6 && st.hostileDist != null && st.hostileDist <= 24)) { // 15:05真机血6僵尸24格内合熔炉被追上打死, 怪在追先躲; 无怪残血合熔炉旧规则保留
    if (!has('crafting_table') && !st.tableNear && planks + logs * 4 < 4 && ((tier('axe') < 2 && cobble >= 3 && (inv.stick || 0) >= 2) || (tier('shovel') < 2 && cobble >= 1 && ((inv.stick || 0) >= 2 || planks >= 2)) || (!has('furnace') && cobble >= 8)))
      return { action: 'collect_log', count: 2, stage, reason: `补石套/熔炉缺工作台木板${planks}不够, 先砍2原木做台` }
    if (!has('furnace') && !st.furnaceNear && cobble >= 8) return { action: 'craft', item: 'furnace', stage, reason: `圆石${cobble}够, 先合熔炉备烤肉流水线, 合完再躲/猎` }
    // 缺木棍/木板不许落到hunt(2026-12-18 05:54真机: 石镐石剑+圆石15+原木4+工作台,
    // 木棍0木板0且营地有熔炉, 石斧石锹分支全跳过被hunt截走零收获耗粮): 先合木板->木棍补齐石套
    const stoneToolSticks = (tier('axe') < 2 && cobble >= 3 ? 2 : 0) + (tier('shovel') < 2 && cobble >= 1 ? 2 : 0)
    if (stoneToolSticks > (inv.stick || 0) && samePlanks >= 2)
      return { action: 'craft', item: 'stick', count: 4, stage, reason: `圆石${cobble}够补石斧石锹但木棍${inv.stick || 0}不够, 先补木棍锁定补齐石套(+12分), 不被hunt截胡` }
    if (stoneToolSticks > (inv.stick || 0) && samePlanks < 2 && logs >= 1) {
      const logName = shieldLogPick() || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: `圆石${cobble}够补石斧石锹但木棍木板都不够, 先合木板补木棍锁定补齐石套(+12分), 不被hunt截胡` }
    }
    if (tier('axe') < 2 && cobble >= 3 && (inv.stick || 0) >= 2 && (inv.iron_ingot || 0) < 3) return { action: 'craft', item: 'stone_axe', stage, reason: `圆石${cobble}够, 合石斧(+6分)补石套` }
    if (tier('shovel') < 2 && cobble >= 1 && (inv.stick || 0) >= 2 && (inv.iron_ingot || 0) < 1) return { action: 'craft', item: 'stone_shovel', stage, reason: `圆石${cobble}够, 合石锹(+6分)补齐石套` }
  }
  // hunt零收获换方法(2026-12-18 00:55真机: 血8饥饿7石镐石剑石斧缺石锹, hunt连败4轮
  // 打猎0只饥饿9->7评分33.3->32.8, 日志说换食物来源代码却继续派hunt): 零收获>=3轮证明
  // 这片没猎物, 先就地挖4圆石补石锹(+6分)再猎, 不空猎耗粮; 猎物手边/怪近/饥饿<=6仍先猎保命
  // 18:28真机零收获54轮: collect_stone补石锹与camp平整吃圆石来回循环, 熟食0饥饿10->9。
  // 删冲突门禁: 核心件齐白天直接hunt换方向步行搜索(visited记忆换向), 石锹后补不挡食物闭环
  // 2026-12-21 04:45真机: coreKitReady=有木剑就算, 零收获>=4分支盖过huntZeroSwitch,
  // 木套在水边拴绳搜完/回营熔断下每4秒秒失败一轮hunt零收获11->21, 石核心件永远不挖。
  // 本分支只认石核心件齐; 没石核心件落到下面挖石合成, 猎物手边/饥饿紧急仍由其它分支先猎
  if ((st.huntZeroStreak || 0) >= 4 && stoneCoreReady && hp > 8 &&
      food > 6 && !st.hostileNear && !st.isNight)
    return { action: 'hunt', stage, reason: `hunt零收获${st.huntZeroStreak}轮, 换方向步行搜索猎物/浆果/钓鱼烤熟存安全箱, 不挖石修营地循环耗粮` }
  if (!st.isNight && hp >= 8 && food < 18 && !foodItems && !st.hostileNear && coreKitReady && !huntZeroSwitch && !(st.chestFood > 0) && (st.huntZeroStreak || 0) < 4) return { action: 'hunt', stage, reason: `白天血${Math.round(hp)}>=8饥饿${food}<18没食物, 去采食打猎不hide死锁回不了血` }
  if (hp <= 8 && food >= 18 && !st.hostileNear) return { action: 'hide', stage, reason: `血量${Math.round(hp)}残血饥饿${food}能回血, 边干活边回血到16+, 饥饿满不吃不傻站` }
  if (hp <= fleeHp && !foodItems && (st.isNight || st.hostileNear)) return { action: 'hide', stage, reason: `血量${Math.round(hp)}残血没食物且夜里/怪近, 先躲安全处等天亮/怪散再采食, 不残血打猎送死(监测教训)` }
  // 极残白天核心件齐: hide饥饿<18回不了血只会饿死, 落到下面hunt近猎补食物; 没核心件才躲
  if (hp <= 4 && !edibleNow && !st.preyNear && food > 6 && !coreKitReady && logs < 2 && planks < 4 && tier('sword') < 1 && tier('axe') < 1) return { action: 'hide', stage, reason: `血量${Math.round(hp)}极残没石核心件且猎物不在手边, 先躲藏等怪散/天亮, 不残血远猎被骷髅一箭带走` }
  // 残血白天先取已知箱食物再换区域(14:10真机血8饥饿10箱有面包却hide空转, 食物箱分类外不计数)
  if (hp <= fleeHp && !st.isNight && !st.hostileNear && food < 18 && !foodItems && coreKitReady) {
    const chestFoodFound = chestFind(/^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|cookie|pumpkin_pie)/)
    const gotFood = retrieveMat(chestFoodFound, 8, '残血保命吃回血, 先吃饱顶饥饿18+再发育')
    if (gotFood) return gotFood
  }
  // hunt零收获残血换区域(2026-12-18 06:59真机: 南边血8饥饿11 hunt零收获8轮拴绳搜完,
  // develop仍反复派hunt原地耗粮): 先回营地方向换区域, 途中见猎物hunt反射再停
  if ((st.huntZeroStreak || 0) >= 4 && coreKitReady && !st.preyNear && !st.hostileNear &&
      !st.campUnreachable && // 回营已熔断不可达(04:45真机离营85水面挡)不派camp换个空转, 落到挖石/迁营发育
      !st.isNight && st.hasCamp && st.campDist != null && st.campDist > 8 && st.campDist <= 128) // 已在营地不派camp修围墙耗粮(18:01天亮camp连败), 落到hunt换区
    return { action: st.hasHome ? 'go_home' : 'camp', stage, reason: `hunt零收获${st.huntZeroStreak}轮这片没猎物血${Math.round(hp)}饥饿${food}, 先回营地方向换区域找食, 不原地空猎耗粮` } // 无家标记go_home必失败冷却, 有营地派camp
  if (hp <= fleeHp && !edibleNow && !st.hostileNear && !st.ranged24 && (coreKitReady || food <= 9) && (hp > 8 || st.preyNear) &&
      !(st.isNight && !st.preyNear)) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}残血没食物, 优先采食打猎补食物回血, 不打怪` } // 没核心件且饥饿>8先做工具, 空手远猎只耗血耗饥饿; 夜里无猎物hunt门禁必拒, 落到躲藏
  if (hp <= fleeHp && edibleNow && food < 18) return { action: 'eat', stage, reason: `血量${Math.round(hp)}低, 先吃东西回血, 不打怪不下探` } // 饥饿>=18已能自然回血, 再派eat只会noop空转挡存箱(2026-12-19真机血12饥饿20熟食7反复eat)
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
  if (hp <= fleeHp) {
    if (st.preyNear && !(st.isNight && st.hostile16)) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}低但猎物手边且16格无怪, 近猎补食物回血` }
    // 白天无怪血>8: hide实现会因饥饿<18没食物拒绝空转(10:32真机血10.7连败7次),
    // 就地挖圆石补石核心件推进主线, 不远猎不躲藏死循环
    if (!st.isNight && !st.hostileNear && tier('pickaxe') >= 1 && !coreKitReady) // 删hp>8门槛: 19:08真机血7合好木镐又hide连败空转
      return { action: 'collect_stone', count: 17, stage, reason: `血量${Math.round(hp)}白天无怪没食物, 就地挖圆石合石核心件, 不hide空转不远猎` }
    // 白天血>8没镐(15:11真机血9饥饿15只有1原木, hide连败9次空转): 砍树做木镐推进石套
    // 15:17真机原木41木板11仍派collect_log砍巨树: 材料够先合成木镐, 不再砍
    if (!st.isNight && !st.hostileNear && tier('pickaxe') < 1) { // 删hp>8门槛: 19:03真机血7饥饿12白天无怪hide连败9次空转回不了血
      const plankNeed2 = (has('crafting_table') || st.tableNear ? 0 : 4) + ((inv.stick || 0) >= 2 ? 0 : 2) + 3
      if (planks + logs * 4 >= plankNeed2) {
        if (planks < plankNeed2 && logs > 0) {
          const logName2 = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
          return { action: 'craft', item: logName2.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: `原木${logs}木板${planks}够做木镐, 先合木板不砍树, 残血推进石套` }
        }
        if (!has('crafting_table') && !st.tableNear) return { action: 'craft', item: 'crafting_table', stage, reason: '木板够做工作台做木镐, 不砍树' }
        if ((inv.stick || 0) < 2) return { action: 'craft', item: 'stick', count: 4, stage, reason: '补木棍做木镐, 不砍树' }
        return { action: 'craft', item: 'wooden_pickaxe', stage, reason: '材料够立刻合木镐挖石, 不砍树空转' }
      }
      return { action: 'collect_log', count: 4, stage, reason: `血量${Math.round(hp)}白天无怪没镐没食物, 砍树做木镐挖石合石核心件, 不hide空转` }
    }
    // 白天血<=8饥饿<18没食物: hide实现必拒绝(回不了血)空转(14:10真机血8饥饿10hide连败)。
    // 先取已知箱食物(不限食物箱分类, 面包也算)吃回血; 无箱食且猎物零收获>=2回营地换区域/取箱;
    // 否则白天近猎采食(浆果/钓鱼/苹果在hunt内换源), 怪近/夜里仍hide保命不远猎
    if (!st.isNight && !st.hostileNear && food < 18 && coreKitReady) {
      const chestFoodFound = chestFind(/^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|cookie|pumpkin_pie)/)
      const gotFood = retrieveMat(chestFoodFound, 8, '残血保命吃回血, 先吃饱顶饥饿18+再发育')
      if (gotFood) return gotFood
      if (hp >= 8) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}白天无怪没食物没箱食物, 近猎采食换源(浆果/钓鱼/苹果)补食物回血, 不hide空转饿死` } // 血<8不远猎(DeepSeek评审), 只取箱/回营地/躲藏
    }
    if (!st.isNight && !st.hostileNear && hasWeapon) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}有武器白天无怪没食物, 近猎/采浆果苹果补食回血, 不hide连败空转饿死` } // 20:03真机血4石件齐hide连败
    return { action: 'hide', stage, reason: `血量${Math.round(hp)}没食物猎物不在手边, 躲掩体/回营地不远猎送死(DeepSeek评审+09:00血5hunt教训)` }
  }
  if (food <= eatFood && edibleNow) return { action: 'eat', stage, reason: `饥饿${food}, 先吃东西` }
  // 黄昏/夜里营地闭环优先于打猎: 12:14饥饿9黄昏hunt搜到天黑、回营地途中被僵尸打死; 先回营地睡觉保命, 天亮再猎
  const woolEarly = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  // 床保命优先于hunt/hide(23:39真机白羊毛4+木板8, 夜里怪近被hide/flee截走, 死后羊毛清零):
  // 同色羊毛够就立刻合床, 不等回营地; 怪贴脸(<8格)才先逃, 合床只要几秒
  if (woolEarly && (!st.campBedKnown || st.relocateCamp) && (!st.bedNear || st.relocateCamp) && (st.y == null || st.y >= 55) &&
      (st.hostileDist == null || st.hostileDist >= 8) &&
      !Object.keys(inv).some(n => /_bed$/.test(n) && inv[n] > 0)) {
    const bp2 = bedCraftPlan(inv, { tableNear: st.tableNear })
    if (bp2.action === 'craft_bed') return { action: 'craft', item: bp2.item, stage, reason: bp2.reason + ', 床保命优先于打猎躲藏' }
    if (bp2.action === 'craft_planks') return { action: 'craft', item: bp2.planksItem, count: 4, stage, reason: bp2.reason + ', 不被hunt/hide截走清零' }
    if (bp2.action === 'collect_log' && !st.isNight) return { action: 'collect_log', count: bp2.count, stage, reason: bp2.reason }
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
  const cobbleForCore = !stoneCoreReady && cobble >= 3 && food > 9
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
    { const rd = retrieveFoodDecision({ cooked: cookedFoodCount(inv), chestFood: st.chestFood, chestFoodDist: st.chestFoodDist, bedsideChest: st.bedsideChest, hp, food, ...woodState, isNight: st.isNight, hostileNear: st.hostileNear, hasWeapon: coreKitReady })
      if (rd.action === 'retrieve_food') return { action: 'retrieve_food', stage, reason: `hunt零收获${st.huntZeroStreak}轮饥饿${food}, 回营地取食物箱熟食${st.chestFood}吃掉顶饥饿再扩圈找猎区, 不空猎耗粮` }
      if (rd.action) return { action: rd.action, item: rd.item, count: rd.count, pendingGoal: rd.pendingGoal, subgoal: rd.subgoal, stage, reason: rd.reason } }
  // 取食挂起优先于空猎: 箱粮可达先取到账, 不可达先做前置子目标(Q1)
  { const rd0 = retrieveFoodDecision({ cooked: cookedFoodCount(inv), chestFood: st.chestFood || 0, chestFoodDist: st.chestFoodDist, bedsideChest: st.bedsideChest, hp, food, ...woodState, isNight: st.isNight, hostileNear: st.hostileNear, hasWeapon })
    if (rd0.action && food > 6 && !(st.isNight && (st.bedNear || st.campBedKnown))) return { action: rd0.action, item: rd0.item, count: rd0.count, pendingGoal: rd0.pendingGoal, subgoal: rd0.subgoal, stage, reason: rd0.reason } }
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
  const bedPlan3 = woolName ? bedCraftPlan(inv, { tableNear: st.tableNear }) : null
  if (bedPlan3 && bedPlan3.action === 'craft_planks' && (st.y == null || st.y >= 55) && (!st.campBedKnown || st.relocateCamp) && (!st.bedNear || st.relocateCamp) && !Object.keys(inv).some(n => /_bed$/.test(n) && inv[n] > 0)) {
    return { action: 'craft', item: bedPlan3.planksItem, count: 4, stage, reason: bedPlan3.reason }
  }
  const bedItem = Object.keys(inv).find(n => /_bed$/.test(n) && inv[n] > 0)
  const knownBed = !st.relocateCamp && !!(bedItem || st.bedNear || st.campBedKnown || st.bedKnown) // 迁营时旧床不算新床, 凑羊毛合新床 // 营地/野床记在记忆里也算有床, 远了看不见不等于没床, 不重复猎羊毛做第二张
  // 地下先回地面, 不在洞里反复放床睡觉失败空转
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (st.isNight && (st.y == null || st.y >= 55) && (bedItem || st.bedNear) && st.sleepCooldown)
    return { action: st.hasCamp && st.campDist != null && st.campDist <= 24 ? 'camp' : 'hide', stage, reason: '刚试睡失败/未跳夜冷却中, 不反复派sleep走不到空转, 躲藏夜班保命天亮再睡' }
  if (st.isNight && (st.y == null || st.y >= 55) && (bedItem || st.bedNear)) return { action: 'sleep', stage, reason: '夜里有床尝试睡觉设重生点; 有玩家在线不一定跳夜, 超时起床夜班不把跳夜当保命前提' }
  if (st.isNight && (st.y == null || st.y >= 55) && st.campBedKnown && st.hasCamp && (st.campDist == null || st.campDist <= 256) && hp > 8 && food > 6) {
    return st.sleepCooldown ? { action: st.campDist != null && st.campDist <= 24 ? 'camp' : 'hide', stage, reason: '刚试睡失败/未跳夜冷却中, 不反复派sleep走不到空转, 躲藏夜班保命天亮再睡' } : { action: 'sleep', stage, reason: `夜里营地有床(距营地${st.campDist == null ? '?' : Math.round(st.campDist)}格), 回营地尝试睡设重生点, 有玩家不一定跳夜超时夜班` }
  }
  if (st.isNight && (st.y == null || st.y >= 55) && st.hasCamp && st.campDist != null && st.campDist <= 24 && !bedItem && !st.bedNear) {
    if (!coreKitReady && !woolName && (hp <= 12 || st.hostileNear)) return { action: 'hide', stage, reason: '夜里在营地没床没羊毛没石核心件且残血/怪近, 垫高躲藏等天亮, 不反复扫床空转被怪打' }
    // 夜里营地无床不修围墙(2026-12-18 06:31真机: 石套齐夜里反复camp平整围墙,
    // 怪进营地打死石套清零): 没羊毛做不了床就垫高躲到天亮保石套, 白天再建营地打猎
    if (coreKitReady && !woolName) return { action: 'hide', stage, reason: '夜里已在营地没床没羊毛, 垫高躲到天亮保石套, 不夜里修围墙暴露被怪群打死清零' }
    if (woolName) return { action: 'camp', stage, reason: '夜里已在营地羊毛够, 扫床/做床睡觉, 不出去凑羊毛' }
    // 血够无怪没核心件: 不整夜挂机也不反复扫床, 落到石套主线就地挖石/砍树(用户: 晚上也干活)
  }
  if (st.isNight && (st.y == null || st.y >= 55) && woolName && bedPlan3 && bedPlan3.action === 'craft_bed' && !st.hostileNear) {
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
  if ((st.y == null || st.y >= 55) && !knownBed && woolName && bedPlan3 && bedPlan3.action === 'craft_bed') {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛够了优先做床, 夜里睡觉跳夜设重生点' }
  }
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (!knownBed && !woolName) {
    const chestWool = Object.entries(chestItems).find(([n, c]) => /_wool$/.test(n) && c >= 3)
    if (chestWool && chestNear) return retrieveMat(chestWool, 3, '做床睡觉设重生点')
  }
  // 生肉先烤熟再凑羊毛做床(2026-12-21隔离实证: 生羊肉7熟食0, 凑羊毛分支截胡烤肉,
  // 猎物打空采生海带白忙, 石套/铁套全堵后面): 有生肉且熟食<8不派凑羊毛hunt, 落到下方烤肉链挖石合炉
  const rawMeatEarly = countOf(inv, RAW_MEAT_RE)
  if (!knownBed && !woolName && st.sheepNear && (tier('sword') >= 1 || tier('axe') >= 1) &&
    !(rawMeatEarly > 0 && cookedFoodCount(inv) < 8)) { // 有武器就能猎羊凑同色羊毛做床, 不等石套齐(业主拍板)
    return { action: 'hunt', needWool: true, stage, reason: '附近有羊, 优先收集同色羊毛凑3做床(灰2白1凑不齐就继续打羊)' }
  }
  if (st.hostileNear && hp < 14) return { action: 'flee', stage, reason: '附近有怪且血不满, 先避开' }
  // 2 食物储备规则: 身上常备>=16熟食/面包, 箱子储备>=32, 低于就补; 多余生肉烤熟存食物箱
  const cooked = cookedFoodCount(inv)
  const rawMeat = countOf(inv, /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/)
  const chestFood = st.chestFood || 0
  if (rawMeat > 0 && cooked < 8 && !has('furnace') && cobble < 8 && tier('pickaxe') >= 1 && !st.isNight) {
    return { action: 'collect_stone', count: 8 - cobble, stage, reason: `生肉${rawMeat}熟食${cooked}<8背包没熔炉(furnaceNear不可靠21:37连败), 先挖${8 - cobble}圆石合熔炉立刻烤` }
  }
  if (rawMeat > 0 && st.furnaceBusy && !st.furnaceDue) {
    return { action: 'hunt', stage, reason: `熔炉正烧${st.furnaceBusy.item}x${st.furnaceBusy.count}没到时, 先打猎等取炉, 不派smelt空转` }
  }
  if (rawMeat > 0 && cooked < 8) {
    const fp = furnacePrereqDecision({ inventory: inv, furnaceNear: st.furnaceNear, tableNear: st.tableNear })
    if (!fp.ready && fp.action === 'collect_log') return { action: 'collect_log', count: fp.count, stage, reason: fp.reason }
    if (!fp.ready && fp.action === 'collect_stone' && tier('pickaxe') >= 1 && !st.isNight)
      return { action: 'collect_stone', count: fp.count, stage, reason: fp.reason }
  }
  if (rawMeat > 0 && (has('furnace') || st.furnaceNear || cobble >= 8)) {
    const rawName = Object.keys(inv).find(n => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(n))
    const fuel = smeltFuelDecision({ inventory: inv, count: rawMeat, item: rawName, coalNear: st.coalNear,
      pickTier: tier('pickaxe'), cooked, torch: inv.torch || 0, chestFuel: (chestFind(FUEL_RE) || [])[0] })
    if (fuel.action !== 'smelt') return { ...fuel, stage }
    return { action: 'smelt', item: rawName, stage, reason: `生肉${rawName}烤熟补储备(常备熟食${cooked}/2 床边箱粮${chestFood})` }
  }
  // 生肉在手没熔炉圆石不够8: 直接挖够圆石合熔炉烤, 不落到hunt内部慢慢凑(21:23真机生羊肉1圆石2转hunt)
  if (rawMeat > 0 && cooked < 8 && tier('pickaxe') >= 1 && cobble < 8 && !st.isNight) {
    return { action: 'collect_stone', count: 8 - cobble, stage, reason: `生肉${rawMeat}熟食${cooked}<8没熔炉, 先挖${8 - cobble}圆石合熔炉立刻烤, 不带生肉继续猎` }
  }
  // 工具重复>=3白天安全先整理存安全箱去重(业主截图4木镐3石镐2木剑): 只留最好一把
  const dupSurplus = duplicateToolPlan(Object.entries(inv).map(([name, count]) => ({ name, count }))).reduce((x, i) => x + i.count, 0)
  if (dupSurplus >= 3 && !st.isNight && hp > 12 && !st.hostileNear && !st.packedForTravel) {
    return { action: 'organize', stage, reason: `重复工具多余${dupSurplus}把, 整理存安全箱去重只留最好一把, 不占背包` }
  }
  // 没熔炉没圆石时不死磕烤肉: 先走木镐->挖石->熔炉, 再回来烤(防 smelt 空转死循环)
  // 铁锭已在手时盾是廉价保命件, 不等熟食达标才排队(2026-12-20 12:31真机: 铁锭3木板5熟食0,
  // 只差1木板却因planks<6落到hunt, 盾无限后排): 白天安全先凑木板合盾, 再猎烤存取
  if (!has('shield') && (inv.iron_ingot || 0) >= 1 && hp > 12 && !st.isNight && !st.hostileNear) {
    if (samePlanks >= 6) return { action: 'craft', item: 'shield', stage, reason: '1铁6同种木板先合盾防骷髅, 再存粮发育' }
    const shieldLog = shieldLogPick()
    if (shieldLog) return { action: 'craft', item: shieldLog.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 8, stage, reason: `铁锭在手缺${6 - planks}木板合盾, 先合原木凑6不先打猎` }
    return { action: 'collect_log', count: 2, stage, reason: `铁锭在手木板${planks}/6合盾, 砍2原木凑木板先合盾防骷髅` }
  }
  // 存粮已在主线前段硬规则处理(>=4留2); 取食只在常备<2时补到2, 防存完立刻取回循环
  // 远箱不取: 20:03死亡重生离存粮箱数百格, retrieve_food连败3次卡住脱困失败还顶着骷髅赶路连死;
  // 箱距>128就地重新发育猎烤, 存粮留作回到附近时取用, 不为2块熟食跨图送死
  // 夜里/怪近不跨怪区取食(2026-12-20 01:16-01:27真机: 夜里满血满饥饿retrieve_food连死3次, 死亡27->30):
  // 常备<2不是紧急, 饥饿>6且夜里先就地发育/躲藏天亮再取; 箱在16格内且无怪才夜取
  // 白天无武器也不跨怪区取食(01:33-01:34重生点骷髅x3僵尸x2, retrieve连死): 没武器先补武器/石套, 箱在24格内才空手取
  const retrieveDec = retrieveFoodDecision({ cooked, chestFood, chestFoodDist: st.chestFoodDist, bedsideChest: st.bedsideChest, hp, food, ...woodState,
    isNight: st.isNight, hostileNear: st.hostileNear, hasWeapon })
  if (retrieveDec.action) return { action: retrieveDec.action, item: retrieveDec.item, count: retrieveDec.count, pendingGoal: retrieveDec.pendingGoal,
    subgoal: retrieveDec.subgoal, stage, reason: retrieveDec.reason }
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
  // 旧营地废弃后不原地建营地: 落到下面打猎烤熟, 新营地等远离掠夺者/有猎物/平坦新点再建
  if (cooked < 4 && !(cooked >= KEEP_COOKED && chestFood >= 2 && !st.isNight && hp >= 14) && coreKitReady && tier('pickaxe') >= 1 && !huntZeroSwitch) { // 常备2+床边箱2+白天血>=14铁盾插队(Q3), 不被hunt批量截走整夜排不上(2026-12-20 10:23存箱后连hunt远程撤退); 没镐先木镐石套, 不拿木剑空猎攒粮; hunt零收获>=2没石核心件先挖石
    return { action: 'hunt', stage, reason: `石套+营地完成, 批量采食补储备(常备熟食${cooked}/2, 床边箱粮${chestFood}), 不远行` }
  }
  // 顺序硬规则(DeepSeek harness评审): 猎羊->床睡->烤熟16->挖1铁做盾->食物箱32。
  // 盾排食物箱前: 继续猎/钓防骷髅; 白天血够才挖铁, 夜里/残血不为盾送死。
  if (ironShieldGateDecision({ cooked, chestFood, isNight: st.isNight, hp }).ok && tier('pickaxe') >= 2 && !has('shield') && food > 6) { // Q3门槛: 常备2+箱2+白天+血>=14, 露头铁在mine前再查
    const chestShield = chestFind(/^shield$/)
    if (chestShield) return retrieveMat(chestShield, 1, '取盾防骷髅, 不重复挖铁')
    if ((inv.iron_ingot || 0) >= 1 && samePlanks >= 6) return { action: 'craft', item: 'shield', stage, reason: '常备达标, 1铁6同种木板先做盾防骷髅' }
    if ((inv.iron_ingot || 0) >= 1 && samePlanks < 6 && logs > 0) {
      const logName = shieldLogPick()
      if (logName) return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 8, stage, reason: '有铁做盾缺木板, 先合木板凑6' }
    }
    if ((inv.iron_ingot || 0) >= 1 && samePlanks < 6) return { action: 'collect_log', count: 2, stage, reason: '有铁做盾缺同种木板, 砍2原木凑木板' }
    if ((inv.raw_iron || 0) >= 1) {
      const fuel = smeltFuelDecision({ inventory: inv, count: 1, item: 'raw_iron', coalNear: st.coalNear, pickTier: tier('pickaxe'), cooked, torch: inv.torch || 0, chestFuel: (chestFind(FUEL_RE) || [])[0] })
      if (fuel.action !== 'smelt') return { ...fuel, stage }
      return { action: 'smelt', item: 'raw_iron', count: 1, stage, reason: '冶炼1粗铁做盾, 盾优先于囤粮' }
    }
    const chestIron = retrieveMat(chestFind(/^(raw_iron|iron_ingot)$/), 1, '做盾防骷髅')
    if (chestIron) return chestIron
    // 火把<16先火把步骤再挖铁做盾(DeepSeek二轮: 盾分支靠前+mine补给门禁=火把死锁)
    if ((inv.torch || 0) < 16) {
      const tp = retrieveMat(chestFind(/^(coal|charcoal)$/), 4, '做火把再挖铁做盾') || torchPlanDecision(inv, st)
      if (tp) return { ...tp, stage, reason: tp.reason + '; 火把够16再挖铁做盾' }
    }
    // 镐耐久/空位也查(DeepSeek二轮): 只解火把, 镐快坏/背包满 mine 仍被门禁拒空转
    if (st.pickDurabilityPct != null && st.pickDurabilityPct <= 30)
      return { action: 'craft', item: 'stone_pickaxe', stage, reason: `镐耐久${Math.round(st.pickDurabilityPct)}%<=30, 先补新镐再挖铁做盾` }
    if ((st.freeSlots != null ? st.freeSlots : st.emptySlots) != null && (st.freeSlots != null ? st.freeSlots : st.emptySlots) < 8)
      return { action: 'organize', stage, reason: '背包空位<8, 先整理存箱再挖铁做盾, 不被下井门禁拒' }
    if (st.surfaceIronNear === false) return { action: 'hunt', stage, reason: '铁盾门槛齐但附近无露头铁, 不深挖送死, 先猎烤存取边走边找露头铁' }
    return { action: 'mine', ore: 'iron_ore', count: 2, stage, reason: '铁盾门槛齐(常备2+床边箱2+白天+血>=14)火把够, 挖露头铁1块做盾不深挖' }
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
  
  if (!foodItems && food <= 10 && coreKitReady && !huntZeroSwitch) return { action: 'hunt', stage, reason: '饥饿且石套完成, 采食补储备' } // 没石套先做石套, 紧急饥饿<=6上面已处理
  // 3 木阶段: 没武器且熟食<4先木剑再猎羊(业主顺序武器→羊肉羊毛→床), 有存粮才直奔木镐
  if (tier('pickaxe') < 1) {
    const needSwordFirst = tier('sword') < 1 && tier('axe') < 1 && cooked < 4
    const plankNeed = (has('crafting_table') || st.tableNear ? 0 : 4) + ((inv.stick || 0) >= (needSwordFirst ? 3 : 2) ? 0 : 2) + 3 + (needSwordFirst ? 2 : 0)
    if (planks + logs * 4 < plankNeed) {
      const needLogs = Math.max(1, Math.ceil((plankNeed - planks) / 4))
      return retrieveMat(chestFind(/(_log|_wood|_stem|_hyphae)$/), needLogs, '合木板做木镐') ||
        { action: 'collect_log', count: needLogs, stage, reason: '砍原木够工作台+木棍+木镐就停, 不多砍夜里耗着掉血' }
    }
    if (planks < plankNeed && logs > 0) {
      const logName = shieldLogPick() || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: '先把原木合成木板再做工作台/木棍/木镐' }
    }
    if (!has('crafting_table') && !st.tableNear) return { action: 'craft', item: 'crafting_table', stage, reason: '做工作台做木镐' }
    if ((inv.stick || 0) < (needSwordFirst ? 3 : 2)) return { action: 'craft', item: 'stick', count: 4, stage, reason: needSwordFirst ? '补木棍先做木剑猎羊' : '补木棍做木镐' }
    if (needSwordFirst) return { action: 'craft', item: 'wooden_sword', stage, reason: '没武器先木剑, 再猎羊肉羊毛做床, 不空手换区' }
    return { action: 'craft', item: 'wooden_pickaxe', stage, reason: '有武器/存粮, 做木镐挖石头' }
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
        const logName = shieldLogPick() || 'oak_log'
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
    if (tier('pickaxe') >= 2 && tier('sword') >= 2 && !sk.furnaceMissing && cooked < 4) {
      return { action: 'hunt', stage, reason: `核心件齐, 先采食补常备(常备熟食${cooked}/2), 石斧石锹后补` }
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
        const logName = shieldLogPick() || 'oak_log'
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
  if (cooked < 4 && !(cooked >= KEEP_COOKED && chestFood >= 8)) return { action: 'hunt', stage, reason: `身上熟食${cooked}箱存${chestFood}, 近猎烤熟>=4留2存余攒存粮底座` }
  if (cobble < sk.reserveTarget) {
    return retrieveMat(chestFind(/^cobblestone$/), sk.reserveTarget - cobble, '补圆石储备') ||
      { action: 'collect_stone', count: sk.reserveTarget - cobble, stage,
        reason: `石套完成但圆石储备${cobble}/${sk.reserveTarget}, 补储备再出发` }
  }
  if (target === 'stone') return { action: 'collect_log', stage, reason: '石套+圆石储备完成, 继续收集原木材料' }
  if ((inv.torch || 0) < 16) {
    const tp = ((inv.coal || 0) + (inv.charcoal || 0) < 4 ? retrieveMat(chestFind(/^(coal|charcoal)$/), 4, '做火把/燃料') : null) ||
      torchPlanDecision(inv, st)
    if (tp) return { ...tp, stage }
  }
  // 5 第一阶段铁套满分(业主2026-12-20): 铁甲全套+铁工具全套(镐剑斧锹锄+盾)+食物储备32+垫脚64=100分
  const ironNeed = 3 + 2 + 3 + 1 + 2 + 1 + 5 + 8 + 7 + 4 // 镐剑斧锹锄盾+全套甲=36
  const ironHave = (inv.iron_ingot || 0) + (inv.raw_iron || 0)
  const armorDone = ['helmet', 'chestplate', 'leggings', 'boots'].every(p => has('iron_' + p) || has('diamond_' + p) || has('netherite_' + p))
  const toolsDone = ['pickaxe', 'sword', 'axe', 'shovel', 'hoe'].every(p => tier(p) >= 3) && has('shield')
  if (!toolsDone || !armorDone) {
    if ((inv.raw_iron || 0) > 0 && (inv.iron_ingot || 0) < ironNeed) {
      const fuel = smeltFuelDecision({ inventory: inv, count: inv.raw_iron, item: 'raw_iron', coalNear: st.coalNear,
        pickTier: tier('pickaxe'), cooked, torch: inv.torch || 0, chestFuel: (chestFind(FUEL_RE) || [])[0] })
      if (fuel.action !== 'smelt') return { ...fuel, stage }
      return { action: 'smelt', item: 'raw_iron', stage, reason: '冶炼粗铁成铁锭' }
    }
    if (ironHave < ironNeed) return retrieveMat(chestFind(/^(raw_iron|iron_ingot)$/), ironNeed - ironHave, '冶炼/合成铁套') ||
      { action: 'mine', ore: 'iron_ore', count: Math.min(24, ironNeed - ironHave + 4), stage, reason: '挖铁矿做铁套' }
    if (tier('pickaxe') < 3) return { action: 'craft', item: 'iron_pickaxe', stage, reason: '做铁镐(第一阶段铁工具全套)' }
    if (tier('sword') < 3) return { action: 'craft', item: 'iron_sword', stage, reason: '做铁剑(第一阶段铁工具全套)' }
    if (tier('axe') < 3) return { action: 'craft', item: 'iron_axe', stage, reason: '做铁斧(第一阶段铁工具全套)' }
    if (tier('shovel') < 3) return { action: 'craft', item: 'iron_shovel', stage, reason: '做铁锹(第一阶段铁工具全套)' }
    if (tier('hoe') < 3) return { action: 'craft', item: 'iron_hoe', stage, reason: '做铁锄(第一阶段铁工具全套)' }
    if (!has('shield')) return { action: 'craft', item: 'shield', stage, reason: '做盾(第一阶段铁工具全套)' }
    for (const piece of ['iron_chestplate', 'iron_leggings', 'iron_helmet', 'iron_boots']) {
      if (!has(piece) && !has(piece.replace('iron_', 'diamond_')) && !has(piece.replace('iron_', 'netherite_')))
        return { action: 'craft', item: piece, stage, reason: '做铁甲全套 ' + piece }
    }
  }
  // 第一阶段收尾: 食物储备(熟食+箱粮)32 + 垫脚方块64, 实数验收满分才算完成
  if (cooked + chestFood < 32) return { action: 'hunt', stage, reason: `第一阶段食物储备${cooked + chestFood}/32(熟食${cooked}+箱粮${chestFood}), 打猎烤熟存箱补满` }
  if (scaffoldCountOf(inv) < 64) return { action: 'collect_stone', count: 64 - scaffoldCountOf(inv), stage,
    reason: `第一阶段垫脚方块${scaffoldCountOf(inv)}/64, 挖圆石补满垫脚储备` }
  if (target === 'iron') return { action: 'hunt', stage, reason: '第一阶段全部完成100分, 补食物储备' }
  // 6 钻石: 铁镐+铁甲+食物血量都够才下探, 否则先补给
  if (hp < 16 || food < 14 || !foodItems) return { action: 'hunt', stage, reason: '下探钻石前先吃饱回血补食物' }
  if ((inv.diamond || 0) >= 3 && tier('pickaxe') < 4) return { action: 'craft', item: 'diamond_pickaxe', stage, reason: '钻石够了做钻石镐' }
  return { action: 'mine_diamond', stage, reason: '下探挖钻石(保命: 岩浆/怪/血低立刻撤)' }
}

/* SayCan可行集出口(2026-12-18 DeepSeek harness评估落地): developPlan表化行为树的
 * 每个计划动作先过可行集, 危险/不可行(夜猎远猎/有怪外出/没镐挖铁/残血远猎)
 * 根本不生成, 按效用分换安全候选, 不再靠事后拦截补边界。 */
function developPlan (st = {}) {
  const plan = chestPlanGate(developPlanRaw(st), st) // 箱子按归属: 自己箱自主存取, 玩家/未知不自主拿
  const args = { ore: plan.ore, item: plan.item, nearOnly: !!st.preyNear }
  const action = plan.action === 'mine_diamond' ? 'mine' : plan.action
  const checkArgs = plan.action === 'mine_diamond' ? { ore: 'diamond_ore' } : args
  const f = feasibleSet.actionFeasibility(action, checkArgs, st)
  if (f.feasible) return plan
  const safe = feasibleSet.feasibleCandidates([
    { skill: 'flee', reason: '怪近先撤' },
    { skill: 'eat', reason: '吃东西回血' },
    ...(!st.isNight && !st.hostileNear && !st.ranged24 ? [] : [{ skill: 'hide', reason: '躲藏等天亮/怪散' }]), // 白天无怪hide零进展死循环(16:08真机满血空手hide连派), 白天改砍树推进石套
    { skill: 'collect_log', reason: '白天无怪砍树做工具' }
  ], st).feasible
  // flee只在真有怪时效用最高; 无怪时hide/collect_log优先, 不空逃
  const pick = (st.hostileNear || st.ranged24 || (st.hostileDist != null && st.hostileDist <= 24))
    ? safe[0]
    : (safe.find(c => c.skill !== 'flee') || safe[0] || { skill: 'hide' })
  return { action: pick.skill, stage: plan.stage, feasibleExcluded: plan.action,
    reason: `可行集排除 ${plan.action}(${f.reason}), 按效用改 ${pick.skill}: ${pick.reason}` }
}

// P1-3 home结构化: {x,y,z,dimension,door,bed,confirmed}; 旧places/note兼容迁移, 判断用字段不用名字
function migrateHome (mem = {}) {
  if (mem.campAbandoned) return null // 旧营地/家废弃, go_home不派发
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
  const tight = (st.emptySlots != null && st.emptySlots <= 2) || (st.cooked != null && st.cooked < 2) // 留2常备不算补给吃紧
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
    : (st.cooked != null && st.cooked < 2) && (st.chestFood || 0) >= 16 ? '常备<2, 回家食物箱补给' : null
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
const URGENT_SKILLS = new Set(['flee', 'eat', 'stop', 'hunt']) // hunt找食不被任务锁堵(业主删冲突), 保命反射仍更高层拦截 // come/follow/goto 只有玩家指令(force)才抢占
function skillPriority (name, args = {}) {
  if (URGENT_SKILLS.has(name) || args.urgent || args.force || args.playerCommand) return 3
  if (LOW_PRIORITY_SKILLS.has(name)) return 0
  return 1
}
function dispatchDecision (currentName, name, args = {}, currentPlanAction = null) {
  if (!currentName) return 'run'
  if (name === 'stop') return 'preempt'
  if (currentName === name && !args.force) return 'duplicate'
  // 2026-12-21 07:48真机: develop子步骤已是hunt, 外部生存循环又派hunt抢占,
  // 内层hunt每轮第1段被打断、外层第2段回空箱营地交差, 乒乓耗粮饥饿5->3零收获92轮。
  // 同一件事已在做就不抢占(玩家强制指令除外), 外部派发锁定退避等内层做完。
  if (name === 'hunt' && currentName === 'develop' && currentPlanAction === 'hunt' &&
      !args.force && !args.playerCommand) return 'locked'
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
// 瞬间返回熔断(2026-12-20 13:28-13:45真机: flee任务锁占用时调用方无sleep紧循环派
// develop, 每次瞬间被任务锁拒绝且写多行日志, 17分钟刷8.2GB面板被拖死):
// 任何技能/拒绝瞬间返回(<3秒且非success)记streak, 拒绝延迟退避1s->2s->4s->5s封顶
// 才返回(调用方await被节流, 紧循环自动变慢); 同键拒绝日志10秒只落一条带抑制计数。
// 保命例外: flee且怪24格内/血<=12、eat饥饿<=6、玩家指令/force/_resume不吃熔断延迟。
const INSTANT_RETURN_MS = 3000
function instantBackoffWaitMs (streak) { return Math.min(5000, 1000 * Math.pow(2, Math.max(0, (streak || 1) - 1))) }
// 熔断键带参数区分: 同技能换目标/换原因真重试不误拦(go_home异原因), 同参数紧循环才熔断
function instantKeyOf (name, args = {}) {
  return taskCooldownKey(name, args || {}) + (args && args.reason ? ':' + String(args.reason).slice(0, 24) : '')
}
function recordInstantReturn (records, key, durationMs, verdict, now = Date.now()) {
  if (!records || !key) return null
  if (durationMs >= INSTANT_RETURN_MS || verdict === 'success') { delete records[key]; return null }
  const streak = ((records[key] && records[key].streak) || 0) + 1
  const waitMs = instantBackoffWaitMs(streak)
  records[key] = { streak, waitMs, until: now + waitMs, at: now }
  return records[key]
}
function instantBackoffDecision (records, key, now = Date.now(), opts = {}) {
  if (opts.bypass) return { blocked: false, waitMs: 0, reason: '保命/玩家指令不吃瞬间返回熔断' }
  const rec = records && records[key]
  if (rec && now < rec.until) return { blocked: true, waitMs: rec.until - now, streak: rec.streak,
    reason: `${key} 瞬间返回连${rec.streak}次熔断退避${Math.ceil((rec.until - now) / 1000)}秒, 不紧循环空转刷日志` }
  return { blocked: false, waitMs: 0, reason: '不在瞬间返回熔断' }
}
// 拒绝日志节流: 同键10秒只落一条, 下一条带抑制计数(任务锁/重复派发/未进服共用)
function throttledLogDecision (state, key, now = Date.now(), windowMs = 10000) {
  if (!state) return { log: true, suppressed: 0 }
  const rec = state[key]
  if (rec && now - rec.at < windowMs) { rec.suppressed = (rec.suppressed || 0) + 1; return { log: false, suppressed: rec.suppressed } }
  const suppressed = rec ? (rec.suppressed || 0) : 0
  state[key] = { at: now, suppressed: 0 }
  return { log: true, suppressed }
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
  if (damage > 0 && damage >= hp - reserve) return { ok: false, damage, reason: `预计摔伤${damage}血${Math.round(hp)}留不够${reserve}血余量, 不跳` } // 零摔伤下落不查余量: 血1时0>=-1恒真会把人钉死崖边(13:29真机edge_stop刷屏)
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

// 两格高差不搭桥(业主): 高差<=2直接跳/走下去(掉2格无摔伤), 搭桥垫块只用于深沟/岩浆/水域无路可走

// 潜行白名单(业主反复指出莫名下蹲): 只搭桥防掉/掩体躲怪/崖边急停/下船/玩家指令潜行;
// 放方块/没怪原地/日常移动一律不潜行, 其余强制松开并日志记录原因验收
const SNEAK_ALLOWED = new Set(['bridge','cover','edge_stop','dismount','player_sneak','cliff_cooldown'])

// 夜里不站桩(业主:晚上站着不动): 回营地睡觉/地洞发育/带火把干活, 卡住看门狗夜里生效
function nightActivityDecision (st = {}) {
  if (!st.isNight) return { act: 'develop', reason: '白天主线发育' }
  if (st.stuckMs >= 30000) return { act: 'unstuck', reason: `夜里卡住${Math.round(st.stuckMs/1000)}秒看门狗脱困换动作, 不站桩` }
  if (st.campBedKnown && st.campDist != null && st.campDist <= 96) return { act: 'camp_sleep', reason: '夜里回营地睡觉设重生点' }
  if (st.rawFood > 0 || st.hasPick) return { act: 'burrow', reason: '夜里地洞发育:封顶烧东西挖煤铁, 不站桩挂机' }
  if (st.hasTorch && st.hp > 10) return { act: 'work_torch', reason: '夜里带火把照明干活(砍树挖石近营地)' }
  return { act: 'hide_work', reason: '夜里垫高/地洞庇护内整理烤肉轻活, 不站地面挂机' }
}

function sneakDecision (st = {}) {
  if (SNEAK_ALLOWED.has(st.reason)) return { sneak: true, reason: `潜行允许:${st.reason}` }
  return { sneak: false, reason: `潜行禁止:${st.reason || '无原因'}莫名下蹲强制松开` }
}

function bridgeDecision (st = {}) {
  const drop = st.heightDiff == null ? 0 : st.heightDiff
  if (st.landing === 'lava' || st.landing === 'water_deep') return { act: 'bridge', reason: '落点岩浆/深水才搭桥' }
  if (drop <= 2) return { act: 'walk_down', reason: `高差${drop}格直接跳/走下去, 不搭桥不垫块` }
  if (st.hasDetour) return { act: 'detour', reason: `高差${drop}格先绕路, 不搭桥` }
  return { act: 'bridge', reason: `深沟高差${drop}格无绕路才搭桥` }
}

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
    allow1by1towers: !!st.escapeDrop, // 平时禁垫柱搭桥乱搭, 脱困才开
    canOpenDoors: true,
    canDig: !!st.allowDig, // 默认禁挖, 只有脱困/回地面才开
    digCost: st.digCost == null ? 10 : st.digCost,
    placeCost: st.escapeDrop ? 2 : 100, // 平时放块代价拉满不乱搭; 第3级脱困放行垫块上陡坡(14:41营地崖下卡死: placeCost100寻路宁可无路也不垫)
    // 脱困受控下崖(2026-12-17正式服悬崖边卡死实证): 第3级脱困放宽到3格=原版无摔伤上限,
    // 寻路器算出的落点才走, 不是盲跳; 再高会掉血, 残血绝不放宽过3; 摔死过脱困上限也收紧
    maxDropDown: st.escapeDrop ? Math.min(escapeCap, (hp <= 8 || food <= 6) ? 2 : 3)
      : Math.min(Math.max(dropCap, 2), hp <= 8 ? 1 : 2), // 掉2格无摔伤直接走下去不搭桥, 残血才只掉1
    infiniteLiquidDropdownDistance: false, // 不许为落水无限下坠
    dontCreateFlow: true,
    liquidCost: th.liquidCost == null ? 10 : th.liquidCost // 游泳路径加价: 优先绕岸/搭桥, 不轻易下水(溺水/被冲走)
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
  // Q5六核心路径catch计数节流落日志(保命反射作用域bug被吞教训), 其余路径静默
  function logCoreCatch (path, e) {
    const d = coreCatchDecision(globalThis.__bbCoreCatch, path, e, Date.now())
    if (!CORE_CATCH_PATHS.includes(path)) return
    globalThis.__bbCoreCatch = d.state
    if (d.log) log(`[core-catch] ${d.reason}: ${String((e && e.message) || e || '').replace(/-?\d+,-?\d+,-?\d+/g, '<pos>').slice(0, 120)}`)
  }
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
  function invMapSafe () { const m = {}; try { for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count; mergeEquippedIntoMap(m, bot.inventory.slots) } catch {} return m }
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
      if (opts.digLeavesOnly) { // 只挖树叶藤蔓: 其余全部禁挖, 保护区也不拦挖叶开路
        mv.canDig = true
        if (mv.blocksCantBreak) for (const b of Object.values(bot.registry.blocksByName || {}))
          if (b && !digLeavesOnlyBlock(b.name)) mv.blocksCantBreak.add(b.id)
      } else if (protectedZone()) mv.canDig = false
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
    { const dropDec = maxDropTightenDecision({ hp: bot.health, food: bot.food, escapeActive: Date.now() <= escapeDropUntil })
      if (currentMovements.maxDropDown > dropDec.cap) {
        currentMovements.maxDropDown = dropDec.cap
        log(`[防跳崖] ${dropDec.reason}`)
      } }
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
      const feet = pos().floored()
      const under = bot.blockAt(feet.offset(0, -1, 0))
      // 自己垫的柱(木板/土石)在保护区也允许挖除缓降, 否则柱顶卡死; 建筑本体仍禁挖
      const ownScaffold = under && (/^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(under.name) || /_planks$/.test(under.name))
      if (protectedZone() && !ownScaffold) return false
      if (!under || under.boundingBox !== 'block') return false
      // 自己垫的木板柱可挖缓降(2026-12-18柱顶卡死: 木板柱被人造禁挖堵死下降); 保护区已在上面拦
      if ((isManMadeBlock(under.name) && !/_planks$/.test(under.name)) || /^(bedrock|obsidian|lava|water)$/.test(under.name)) return false
      if (!/^(dirt|grass_block|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|netherrack|tuff|andesite|diorite|granite|sand|gravel|sandstone)$/.test(under.name) &&
        !/(_log|_wood|_stem|_hyphae|_planks)$/.test(under.name)) return false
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
  let descendActive = false // descend在develop/hunt内直调时current仍是外层技能, 防掉洞须认这个标记不误拦受控下降
  let currentPlan = null // develop 当前计划, 聊天汇报与实际技能绑定
  let fleeStuck = null // {x,z,until} 悬崖边flee移不动冷却, 防反复hopAside
  let lastShoreAt = 0 // 最近一次真上岸干地时刻, 上岸后隔水远目标冷却防回水乒乓
  let fleeFailStreak = { n: 0, at: 0 } // flee连败计数(5分钟过期), 无进展熔断用, 成功清零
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
        if (!Array.isArray(mem.deathLog)) mem.deathLog = []
        mem.deathLog.push({ at: new Date().toISOString(), cause: entry.cause, text: entry.text,
          hpBefore: snap0.hp, food: snap0.food, skill: snap0.skill || null, gear: snap0.gear || null,
          attacker: lastAttacker ? { type: lastAttacker.type, name: lastAttacker.name || lastAttacker.username || null, damage: lastAttacker.damage } : null })
        mem.deathLog = mem.deathLog.slice(-20) // 死亡独立落盘ring, 日志轮转不断片(三次死因靠猜教训)
        mem.totalDeaths = (mem.totalDeaths || Math.max(0, (mem.deathLog || []).length - 1)) + 1 // deaths落盘跨重启, 首次以deathLog播种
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
        try { const sl = slangLine('death', Date.now() % 997, { hp: 20 }); if (sl) chatIfPlayers(sl, { key: 'slang-death' }) } catch {} // 口语语料真调用: 死亡带一句, chatGate同类10分钟冷却
        log(`[death-review] 参数阈值已改: 打猎饥饿<=${adaptive.huntFood} 吃东西饥饿<=${adaptive.eatFood} 撤退血<=${adaptive.fleeHp} 打架血>=${adaptive.fightMinHp} 下落上限${adaptive.maxDropCap}格 氧气触发<=${adaptive.oxygenTrigger} 禁疾跑饥饿<=${adaptive.sprintFoodGate} 液体代价${adaptive.liquidCost}`)
        try { applyMovements() } catch {}
      } catch (e) { log('[death-review] 复盘失败: ' + e.message) }
      // 死亡立刻取消当前/排队技能: 防重生后 flee/hunt 拿重生位移报假成功、又冲回死地
      lastDeathAt = Date.now(); globalThis.__bbLastDeathAt = lastDeathAt; generation++; try { lastReflexAt = 0 } catch {} // 重生立刻能反射, 不吃5秒冷却被连杀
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
    if (!extra.quiet) log('[skill-result] ' + JSON.stringify(r)) // quiet=拒绝类结果, 日志走10秒节流不逐条刷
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
  function updateChestMemory (chestPos, itemsMap, note, category, owner, ownerSource) {
    const mem = loadMemory()
    const entry = recordChestInMemory(mem, chestPos, itemsMap, note, category, owner, ownerSource)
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
      return chestSummaryOrder(mem.chests, pos())
        .map(c => ({ x: c.x, y: c.y, z: c.z, category: c.category || null, owner: c.owner || null, items: c.items || {}, updatedAt: c.updatedAt || null }))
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
      inventory: inv, places: findPlaces(loadMemory()).slice(0, 20), routes: (loadMemory().routes || []).map(r => ({ name: r.name, waypoints: (r.waypoints || []).length })), foodReserve: foodReserveStatus(inv, campChestFoodOf(loadMemory(), p).campFood), chests: chestSummary(), players, hostiles, animals: animals.slice(0, 6),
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
      deathStreak: (loadMemory().deathStreak || {}).count || 0, totalDeaths: loadMemory().totalDeaths || 0,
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
  function waterOnRoute (tx, tz) {
    // 直线采样当前位置->目标: 任一点水面(水格上为空气)算路线隔水
    const p = pos(); const dist = Math.hypot(tx - p.x, tz - p.z)
    const steps = Math.min(64, Math.max(1, Math.floor(dist / 4)))
    for (let i = 1; i < steps; i++) {
      const x = Math.floor(p.x + (tx - p.x) * i / steps); const z = Math.floor(p.z + (tz - p.z) * i / steps)
      for (let dy = -2; dy <= 2; dy++) {
        const b = bot.blockAt(new Vec3(x, Math.floor(p.y) + dy, z))
        const above = bot.blockAt(new Vec3(x, Math.floor(p.y) + dy + 1, z))
        if (b && b.name === 'water' && above && (above.name === 'air' || above.name === 'cave_air')) return true
      }
    }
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
      let waterSince = 0; let waterStartDist = null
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
        const noPathRaw = lastPath.status === 'noPath' && lastPath.at >= goalAt &&
          !(bot.pathfinder.isMoving && bot.pathfinder.isMoving())
        // noPath宽限内不烧脱困(寻路器还在算/刚换脱困配置还没走): 宽限内卡住计时也不触发
        const noPathDec = noPathEscapeDecision({ goalAgeMs: Date.now() - goalAt, escapes })
        const noPath = noPathRaw && noPathDec.count
        const stuckMs = Date.now() - lastMoveAt
        if (stuckMs > 1200 && stuckMs <= 3000) {
          const beforeStep = pos().clone()
          // 跳台阶/跳沟只有真移动了才算脱困, 原地跳不重置卡住计时(夜里 flee 卡沟边假成功根因)
          if (await stepUpIfNeeded(target) && pos().distanceTo(beforeStep) > 0.4) { lastPos = pos().clone(); lastMoveAt = Date.now(); setGoal() } // 垫格脱坑清过目标, 重新下发寻路
        }
        const circling = Date.now() - lastProgressAt > 15000 && stuckMs > 1000
        const wetGoto = (() => { const f = bot.blockAt(pos().floored()); const h = bot.blockAt(pos().floored().offset(0, 1, 0)); const b = bot.blockAt(pos().floored().offset(0, -1, 0)); return inWaterDecision(f && f.name, h && h.name, b && b.name) })()
        if (wetGoto && !waterSince) { waterSince = Date.now(); waterStartDist = d }
        if (!wetGoto) { waterSince = 0; waterStartDist = null }
        const waterStuck = gotoWaterStuckDecision({ inWater: wetGoto, shoreGoto: !!opts.shoreGoto, noPath, circling, stuckMs,
          waterMs: waterSince ? Date.now() - waterSince : 0, progress: waterStartDist == null ? 0 : waterStartDist - d })
        if (waterStuck.act === 'shore_abort') {
          log('[goto] ' + waterStuck.reason)
          try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {}
          const sr = await moveToShore(gen).catch(e => ({ ok: false, detail: e.message }))
          if (sr.ok) lastShoreAt = Date.now()
          return { ok: false, waterStuck: true, detail: waterStuck.reason + '; 上岸:' + sr.detail }
        }
        if (noPath || (stuckMs > 3000 && !(noPathRaw && !noPathDec.count)) || circling) {
          escapes++
          log(`[stuck] ${noPath ? '算不出路' : circling ? '绕圈没进展' : '3秒没移动'}, 第${escapes}级脱困 pos=${pos().floored()} target=${target}`)
          if (escapes > 3) { bot.pathfinder.setGoal(null); return { ok: false, detail: '卡住了, 脱困3次失败' } }
          if (escapes === 1) await hopAside()
          else if (escapes === 2) await escapeOnce(target)
          else if (pos().y < 55) { applyMovements(20, false, true, true); log('[stuck] 第3级脱困(地下): 高成本允许挖穿+受控下崖3格, 绕路优先不乱挖土') }
          else { // 地面脱困: 无垫块先原木合木板, 放行垫块上陡坡/搭台阶, 不开挖穿乱挖土
            if (scaffoldCount() < 6) { const lg = bot.inventory.items().find(i => /(_log|_wood|_stem|_hyphae)$/.test(i.name) && !/^stripped_/.test(i.name)); if (lg) { try { const pn = lg.name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'); const rec = bot.recipesFor(bot.registry.itemsByName[pn].id)[0]; if (rec) { await bot.craft(rec, Math.min(2, lg.count), null); log('[stuck] 脱困无垫块, 原木合木板垫台阶上坡') } } catch {} } }
            applyMovements(2, false, true, true, { digLeavesOnly: true }); log('[stuck] 第3级脱困(地面): 只许挖树叶藤蔓开路(树冠围困), 受控下崖3格+垫块上陡坡, 禁止寻路挖土抄近道') }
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
  // 接近箱子: 分段XZ+垂直绕行换路+箱边多站位, 不一口气固定Y冲33格noPath就放弃;
  // 到箱4.5格内就能开箱(不要求站到箱子正格); 近箱被自家临时块卡位先拆记账块再换站位
  async function gotoChestApproach (chestPos, gen) {
    const nearChest = () => pos().distanceTo(chestPos) <= 4.5
    if (nearChest()) return { ok: true, detail: `已在箱边${pos().distanceTo(chestPos).toFixed(1)}格` }
    const plan = retrieveApproachPlan(pos(), chestPos)
    let lastDetail = ''
    for (const wp of plan.waypoints) {
      if (gen !== generation) return { ok: false, detail: '被新技能打断' }
      if (Math.hypot(pos().x - wp.x, pos().z - wp.z) <= 4) continue
      let seg = await gotoNearXZ(wp.x, wp.z, 3, gen, 60000)
      if (!seg.ok && !nearChest()) {
        // 段走不到: 垂直方向绕行16格换路再试本段(同hunt回营绕水面), 两侧都试
        for (const det of plan.detours) {
          if (gen !== generation) return { ok: false, detail: '被新技能打断' }
          log('[retrieve] 取食分段走不到, 垂直绕行换路再走')
          const dg = await gotoNearXZ(det.x, det.z, 3, gen, 45000)
          if (dg.ok || nearChest()) { seg = await gotoNearXZ(wp.x, wp.z, 3, gen, 60000); if (seg.ok) break }
        }
      }
      if (!seg.ok && !nearChest()) lastDetail = `取食分段走不到: ${seg.detail}`
      if (nearChest()) break
    }
    if (nearChest()) return { ok: true, detail: `分段走到箱边${pos().distanceTo(chestPos).toFixed(1)}格` }
    let go = await gotoNear(chestPos.x, chestPos.y, chestPos.z, 2, gen, 60000)
    if (go.ok || nearChest()) return { ok: true, detail: `走到箱边${pos().distanceTo(chestPos).toFixed(1)}格` }
    lastDetail = go.detail
    // 箱边站位被自家箱群/临时块卡住: 先拆记账临时块(只拆自己放的), 再换侧面站位
    if (pos().distanceTo(chestPos) <= 12) {
      try { const cl = await cleanupScaffold(gen, { center: chestPos, radius: 6, heuristic: false })
        if (cl.cleaned) log(`[retrieve] 拆自家临时块${cl.cleaned}块清箱边卡位`) } catch {}
    }
    for (const off of plan.offsets) {
      if (gen !== generation) return { ok: false, detail: '被新技能打断' }
      go = await gotoNearXZ(off.x, off.z, 1, gen, 25000)
      if (go.ok || nearChest()) return { ok: true, detail: `换箱边站位走到${pos().distanceTo(chestPos).toFixed(1)}格` }
      lastDetail = go.detail
    }
    return { ok: false, detail: `分段+绕行+多站位仍走不到箱子: ${lastDetail}` }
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
      // 窄沟/坑先垫柱升过墙: 横挖只挖凹槽、原地跳撞墙都出不去(业主视频实证)
      const wallHeights = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => {
        let h = 0
        for (let dy = 0; dy < 6; dy++) { const b = bot.blockAt(feet.offset(dx, dy, dz)); if (b && b.boundingBox === 'block') h++; else break }
        return h
      })
      const trench = trenchEscapeDecision({ wallHeights, scaffold: scaffoldCount() })
      if (trench.act !== 'none' && !globalThis.__bbTrenchPillar && typeof impl !== 'undefined' && impl.pillar) {
        log('[escape] ' + trench.reason)
        if (trench.act === 'dig_then_pillar') {
          // 挖墙面头层天然块凑垫块(挖头层同时降墙高), 只挖天然非人造
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            if (scaffoldCount() >= trench.height) break
            const blk = bot.blockAt(feet.offset(dx, 1, dz))
            if (blk && isNaturalDigBlock(blk.name) && !isManMadeBlock(blk.name) && bot.canDigBlock(blk)) {
              try { await equipBestTool(blk); await digTimeout(blk, 'escape'); await sleep(400) } catch {}
            }
          }
          await pickupNearbyDrops(generation, 4).catch(() => {})
        }
        globalThis.__bbTrenchPillar = true
        try {
          const beforeY = Math.floor(pos().y)
          const pr = await impl.pillar({ height: trench.height }, generation)
          log(`[escape] 窄沟垫柱: ${pr.detail}`)
          if (Math.floor(pos().y) > beforeY) { await hopAside(); return }
        } catch (e) { log('[escape] 窄沟垫柱失败: ' + e.message) } finally { globalThis.__bbTrenchPillar = false }
      }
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
        const surrounding = []
        let blockedDirs = 0
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const cells = [0, 1].map(dy => bot.blockAt(feet.offset(dx, dy, dz)))
          cells.forEach(b => { if (b) surrounding.push(b.name) })
          if (cells.some(b => b && b.boundingBox === 'block')) blockedDirs++
        }
        // 被自家床/箱/树叶围死(22:12真机: 站床上四面noPath, 正面chest, 寻路器起点无效):
        // 先挖相邻/头顶树叶藤蔓开顶, 再手动朝四方向跳迈出(迈过1格高箱/床), 还不行垫柱2格
        const nameCounts = {}; surrounding.forEach(n => { nameCounts[n] = (nameCounts[n] || 0) + 1 })
        log(`[escape] 围困脱困: 四周方块${JSON.stringify(nameCounts)}`)
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [0, 0]]) {
          for (const dy of dx === 0 && dz === 0 ? [2] : [0, 1]) {
            const blk = bot.blockAt(feet.offset(dx, dy, dz))
            if (blk && (/_leaves$/.test(blk.name) || blk.name === 'vine') && bot.canDigBlock(blk)) {
              try { await equipBestTool(blk); await digTimeout(blk, 'escape'); log(`[escape] 挖开围困树叶${blk.name}`) } catch {}
            }
          }
        }
        let steppedOut = false
        for (const [dx, dz] of manualStepDirs(pos(), target)) {
          const ahead = pos().offset(dx * 2, 0, dz * 2).floored()
          const lv = landingVerdictAt(ahead, { maxHeightDiff: 3 })
          if (!lv.verdict.ok) { log(`[escape] 手动迈步方向${dx},${dz}落点不安全(${lv.verdict.reason}/高差${lv.heightDiff}/落点${lv.landing})跳过`); continue }
          const before = pos().clone()
          try { bot.pathfinder.setGoal(null) } catch {}
          bot.setControlState('sneak', false)
          try { await bot.lookAt(pos().offset(dx * 4, 1.62, dz * 4), true) } catch {}
          bot.setControlState('forward', true); bot.setControlState('jump', true); sprintKey(true)
          await sleep(1400); bot.clearControlStates()
          log(`[escape] 手动迈步方向${dx},${dz}位移${pos().distanceTo(before).toFixed(2)}格`)
          if (pos().distanceTo(before) > 0.8) { steppedOut = true; log(`[escape] 手动跳迈出围困${pos().distanceTo(before).toFixed(1)}格`); break }
        }
        if (!steppedOut && scaffoldCount() >= 2 && typeof impl !== 'undefined' && impl.pillar) {
          try { const pr = await impl.pillar({ height: 2 }, generation); log(`[escape] 围困垫柱脱困: ${pr.detail}`) } catch (e) { log('[escape] 围困垫柱失败: ' + e.message) }
        }
        const gate = blockedChatDecision({ surrounding, blockedDirs, diggableDirs: steppedOut ? 1 : dirs.length })
        log(`[escape] 四周没有能挖的天然方块开路(正面${front ? front.name : '空'}), 不挖人造墙; 求助门禁=${gate.reason}`)
        if (gate.say) chatIfPlayers(['我被挡住了, 面前是建筑我不能挖, 能帮我开一下吗?', '救命, 我被墙堵住了, 这墙我不敢挖啊', '我卡在这了, 谁来给我开个门呀'][Math.floor(Math.random() * 3)],
          { key: 'stuck-help' })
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
    try { bot.chat(cleanChatText(text)) } catch {}; return true
  }
  async function forceWake (reason) {
    if (!bot.isSleeping) return true
    log(`[sleep] 强制起床: ${reason}`)
    for (let i = 0; i < 3 && bot.isSleeping; i++) {
      try { await Promise.race([bot.wake(), sleep(3000)]) } catch {}
      await sleep(400)
      if (!bot.isSleeping) break
      try {
        bot.setControlState('sneak', true); await sleep(250); bot.setControlState('sneak', false)
        bot.setControlState('jump', true); bot.setControlState('forward', true); await sleep(450); bot.clearControlStates()
      } catch {}
    }
    const ok = !bot.isSleeping
    log(`[sleep] 起床实查 isSleeping=${!!bot.isSleeping} ${ok ? '已离开床' : '仍卡床, 下一轮继续自救'}`)
    if (ok) globalThis.__bbSleepStartedAt = 0
    return ok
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
  function invMap () { const m = {}; for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count; return mergeEquippedIntoMap(m, bot.inventory.slots) }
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
    // 露头矿石优先全挖: 巷道4格内所有镐够的露头矿(不只目标矿), 矿脉相邻跟挖, 挖完回填墙面不留乱洞
    const pickTier = Math.max(0, ...bot.inventory.items().map(i => pickTierOf(i.name)))
    const before = invMap(); let dug = 0; const holes = []
    const queue = []
    for (const name of ORE_PRIORITY) {
      if (!veinDigDecision({ ore: name, pickTier, exposed: true }).dig) continue
      const id = bot.registry.blocksByName[name] && bot.registry.blocksByName[name].id; if (id == null) continue
      try { for (const p of bot.findBlocks({ matching: id, maxDistance: 5, count: 16 }))
        if ([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(([dx,dy,dz]) => isAirName((blkAt(p.offset(dx,dy,dz)) || {}).name)))
          queue.push({ pos: p, name }) } catch {}
    }
    const seen = new Set()
    while (queue.length && dug < 24 && gen === generation) {
      const { pos: p, name } = queue.shift(); const key = `${p.x},${p.y},${p.z}`
      if (seen.has(key)) continue; seen.add(key)
      const blk = blkAt(p); if (!blk || blk.name !== name) continue
      if (pos().distanceTo(p) > 4.5) continue // 只挖够得着的巷道暴露面, 不寻路乱开洞
      await equipBestTool(blk)
      try { await digTimeout(blk, 'mine-ore'); dug++; holes.push(p) } catch { continue }
      for (const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
        const np = p.offset(dx,dy,dz); const nb = blkAt(np)
        if (nb && nb.name === name && veinDigDecision({ ore: name, pickTier, adjacentToVein: true }).dig) queue.push({ pos: np, name })
      }
    }
    if (!dug) return { ok: false, detail: '巷道暴露面无可挖矿(镐等级/露头)' }
    await sleep(800) // 掉落就在脚边巷道内自动拾取, 不寻路乱走
    let filled = 0
    for (const h of holes) { const b = blkAt(h); if (b && isAirName(b.name)) { const r = await placePatchBlock(h); if (r.ok) filled++ } }
    const gained = Object.entries(invMap()).filter(([n, c]) => c > (before[n] || 0)).map(([n, c]) => `${n}+${c - (before[n] || 0)}`).join(' ')
    if (/diamond|gold|iron/.test(gained)) { const sl = slangLine('good_find', dug, { hp: bot.health }); if (sl) chatIfPlayers(sl, { key: 'slang-find' }) }
    log(`[mine] 露头矿全挖${dug}块 矿石到账:${gained || '掉落未捡到'} 墙洞回填${filled}/${holes.length} 深度y=${Math.floor(pos().y)}`)
    return { ok: !!gained, detail: `露头矿挖${dug}块到账 ${gained || '无'} 墙洞回填${filled}/${holes.length} y=${Math.floor(pos().y)}` }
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
      if (i % 6 === 0) await placeTorchMine() // 火把每6格成排
      const r = await collectExposedOre(ore, count, gen)
      if (r.ok) {
        if (/diamond|emerald|gold/.test(ore)) { const back = await returnFromMine(gen, '贵重矿到手'); return { ok: true, detail: r.detail + '; ' + back.detail } }
        return r
      }
      if (branchLen > 0 && i % 3 === 2) {
        // 分支间距3双侧对称规整鱼骨, 死胡同挖完回填封口不留乱洞
        for (const side of [1, -1]) {
          const perp = { x: mainDir.z * side, z: mainDir.x * side }
          const junction = pos().floored()
          const m3 = loadMemory(); if (m3.mine) { ensureMineRegistry(m3, m3.mine.entrance, m3.mine.targetY); m3.mine.branches.push({ x: junction.x, y: junction.y, z: junction.z, dir: perp, length: branchLen, layerY: ctx.layerY }); saveMemory(m3) }
          log(`[mine] 层y=${ctx.layerY} 分支间距3 ${side > 0 ? '右' : '左'}侧分支${branchLen}格(主道2高1宽直道)`)
          ctx.tunnel = opts.probe ? 'probe-branch' : 'branch'
          let branchDug = 0
          for (let b = 0; b < branchLen && gen === generation; b++) {
            const bs = await digTunnelStep(perp.x, perp.z, gen, ctx)
            if (!bs.ok) { if (bs.leakStop) { const back = await returnFromMine(gen, bs.detail); return { ok: false, leakStop: true, detail: bs.detail + '; ' + back.detail } } break }
            branchDug++
            const rb = await collectExposedOre(ore, count, gen); if (rb.ok && /diamond|emerald|gold/.test(ore)) return rb
          }
          const backJ2 = await gotoNear(junction.x + 0.5, junction.y, junction.z + 0.5, 0, gen, 30000, { exact: true })
          if (backJ2.ok && branchDug > 0) {
            // 死胡同回填: 封分支入口2高, 主道墙面规整
            let sealed = 0
            for (const dy of [0, 1]) { const cell = junction.offset(perp.x, dy, perp.z); const b = blkAt(cell)
              if (b && isAirName(b.name)) { const r = await placePatchBlock(cell); if (r.ok) sealed++ } }
            log(`[mine] 死胡同分支回填封口${sealed}/2格, 主道墙面规整`)
          } else if (!backJ2.ok) log(`[mine] 分支回岔路口失败: ${backJ2.detail}`)
        }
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
        if (steps % 4 === 0) log(`[mine] 楼梯下探深度验收: ${steps}级 y=${Math.floor(pos().y)} 目标y=${targetY} 还差${Math.max(0, Math.floor(pos().y) - targetY)}层`); if (steps % 16 === 0) log(`[mine] 楼梯下探 ${steps}级 y=${Math.floor(pos().y)} 回程朝矿洞入口 ${start.x},${start.z}`)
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
      // grass_block带明确垫块用途放行(2026-12-20 13:08真机: night-hide凑垫块挖grass_block/dirt
      // 被无目的拦截, 垫块永远0就地躲藏被僵尸骷髅围打血20->7.5死亡84); 无目的仍拦
      if (/^(leaf_litter|grass_block|rooted_dirt)$/.test(a.block || '') && !a.purpose && !a.playerCommand) {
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
        // 原木先砍低处主干再高处: 先砍高处凑够数就走会留底段悬空(整树扫描基线也跟着抬高漏底)
        if (/(_log|_wood)$/.test(a.block)) found.sort((p1, p2) => (p1.y - p2.y) || (p1.distanceTo(pos()) - p2.distanceTo(pos())))
        else found.sort((p1, p2) => p1.distanceTo(pos()) - p2.distanceTo(pos()))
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
            const reloc = stoneStairRelocateDecision(globalThis.__bbStoneStairFail, pos())
            if (reloc.relocate) {
              log('[collect_stone] ' + reloc.reason)
              await gotoNearXZ(pos().x + reloc.dx, pos().z + reloc.dz, 2, gen, 60000).catch(() => {})
            }
            const startPos = pos().clone()
            const stair = await digStaircase(Math.floor(pos().y) - 9, gen, newMineCtx(), null, 0)
            log(`[collect_stone] 楼梯下探9级结果 ok=${stair.ok} ${stair.detail}`)
            if (!stair.ok && invCount() - startCount <= 0) {
              const prevF = globalThis.__bbStoneStairFail
              globalThis.__bbStoneStairFail = { x: Math.round(startPos.x), z: Math.round(startPos.z), at: Date.now(),
                count: prevF && Math.hypot(prevF.x - startPos.x, prevF.z - startPos.z) < 12 ? (prevF.count || 1) + 1 : 1 }
            } else if (invCount() - startCount > 0) globalThis.__bbStoneStairFail = null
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
      const wholeTree = wholeTreeDecision({ want, got: invCount() - startCount,
        totalLogs: bot.inventory.items().filter(i => /(_log|_wood)$/.test(i.name)).reduce((x, i) => x + i.count, 0),
        hp: bot.health })
      if (/(_log|_wood)$/.test(a.block) && digs > 0 && !wholeTree.whole) log('[collect] ' + wholeTree.reason)
      if (/(_log|_wood)$/.test(a.block) && digs > 0 && wholeTree.whole && gen === generation) {
        await pickupDrops().catch(() => {})
        const axeDec = axeBootstrapDecision(invMapSafe())
        if (axeDec.craft) {
          const made = await impl.craft({ item: 'wooden_axe', count: 1 }, gen).catch(e => ({ ok: false, detail: e.message }))
          log(`[collect] ${axeDec.reason}: 木斧合成 ok=${made.ok} ${made.detail || ''}`)
        }
        const cols = treeColsMerge(dugSpots)
        for (const col of cols) {
          const baseY = Math.min(...dugSpots.filter(p2 => p2.x >= col.minX && p2.x <= col.maxX && p2.z >= col.minZ && p2.z <= col.maxZ).map(p2 => p2.y))
          const scanRemaining = () => treeConnectedLogs(
            dugSpots.filter(p2 => Math.abs(p2.x - col.x) <= 5 && Math.abs(p2.z - col.z) <= 5),
            (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!(b && /(_log|_wood)$/.test(b.name)) })
            .map(p2 => bot.blockAt(new Vec3(p2.x, p2.y, p2.z))).filter(Boolean)
          for (let attempt = 0; attempt < 6 && gen === generation; attempt++) {
            const remaining = scanRemaining()
            if (!remaining.length) break
            const top = remaining[remaining.length - 1]
            log(`[collect] 整树砍完: ${col.x},${col.z} 还剩${remaining.length}原木最高y=${top.position.y}, 垫高上去砍(第${attempt + 1}轮)`)
            const sides = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]
            const [sdx, sdz] = sides[attempt % sides.length] // 一侧够不着换一侧垫高, 不只砍下面两格就走
            // 站位锚剩余最高原木(树枝尖)旁垫高: 锚主干柱时树枝尖横距4格+垫高不够必漏最后一根
            await gotoNear(top.position.x + sdx, Math.min(pos().y, baseY), top.position.z + sdz, 0, gen, 20000)
            // 先清挡路树叶(原木四周), 防高处原木隔叶挖失败; 只清+x一侧会漏其他面
            for (const b of remaining) for (const [lx, lz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
              const leaf = bot.blockAt(b.position.offset(lx, 0, lz))
              if (leaf && /_leaves$/.test(leaf.name) && leaf.position.distanceTo(pos()) <= 4.2) {
                try { await equipBestTool(leaf); await digTimeout(leaf, 'collect') } catch {}
              }
            }
            const need = Math.max(0, top.position.y - Math.floor(pos().y) - 2)
            let placedCol = null; let placedN = 0
            if (need > 0) {
              const pr = await impl.pillar({ height: Math.min(need, 32) }, gen)
              placedN = pr.placed || 0; placedCol = pr.column
              if (!pr.ok) log('[collect] 垫高失败: ' + pr.detail + ', 改地面够得着先砍')
            }
            let dugHigh = 0; let protectedFail = false
            for (const b of remaining) {
              const cur = bot.blockAt(b.position)
              if (cur && /(_log|_wood)$/.test(cur.name) && cur.position.distanceTo(pos()) <= 4.6) {
                try { await equipBestTool(cur); await digTimeout(cur, 'collect_log'); digs++; dugHigh++; dugSpots.push(cur.position.clone ? cur.position.clone() : cur.position) } catch (e) { if (/保护区|人造/.test(e.message)) protectedFail = true; log('[collect] 高处原木挖失败 ' + e.message) }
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
            if (!dugHigh && attempt >= 2) break // 多侧都砍不到如实报剩余, 不六轮空转耗天
          }
          // 复查剩余(连通扫描同口径, 树枝底段不漏报)
          for (const b of scanRemaining()) treeRemainSet.add(`${b.position.x},${b.position.y},${b.position.z}`)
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
      // 补给门禁移到真正下井前(DeepSeek二轮火把死锁): 地面露头矿不查火把/熟食门槛
      // 地面露头矿先就地挖(16格内暴露面), 不查补给门禁不先跑矿井入口
      const startY0 = Math.floor(pos().y)
      log(`[mine] 挖矿开始深度y=${startY0} 目标矿${ore}`)
      if (!a.direct) { // 露头矿直接挖(含铁), 可见矿脉跟挖, 不必先下探
        const surface0 = await impl.collect({ block: ore, count }, gen)
        if (surface0.ok) return surface0
      }
      const targetY = a.targetY != null ? Math.max(-64, Math.min(200, Math.floor(a.targetY))) : /diamond|redstone/.test(ore) ? -54 : /gold/.test(ore) ? -16 : /iron/.test(ore) ? 16 : /coal/.test(ore) ? 48 : 16
      // 补给门禁先于跑入口查: 地面露头已试挖, 门禁不过立刻回develop补给, 不白跑长途入口才被拒(11:33真机)
      const shieldShallow = /iron/.test(ore) && count <= 2
      const shallowSurface = /coal/.test(ore) && count <= 12 // 补火把挖煤是浅层目的, 不查深层下井熟食8/火把16(火把不够才挖煤, 查16鸡生蛋)
      const gate0 = mineSupplyGate(invMap(), { freeSlots: freeSlots(), pickDurabilityPct: pickDurabilityPct(), shieldShallow, shallowSurface })
      if (!gate0.ok) return { ok: false, detail: gate0.reason + '; 地面露头矿已试挖, 不跑矿井入口不下井' }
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
      if (plan.action === 'establish') { // 新开入口必须覆盖旧沉没入口登记, 否则下次又跑旧入口
        mem.mine = null; ensureMineRegistry(mem, entrance, targetY)
        if (!Array.isArray(mem.places)) mem.places = []
        mem.places = mem.places.filter(pl => !(pl && pl.category === 'mine' && /人工矿井/.test(pl.name || '')))
        mem.places.push({ name: '人工矿井入口', x: entrance.x, y: entrance.y, z: entrance.z, category: 'mine', note: '固定矿井入口阶梯主巷分支', at: new Date().toISOString() })
      } else {
        if (!mem.mine || !mem.mine.entrance) ensureMineRegistry(mem, entrance, targetY); else mem.mine.targetY = targetY
        if (!Array.isArray(mem.places)) mem.places = []
        if (!mem.places.some(pl => pl && pl.category === 'mine' && /人工矿井/.test(pl.name || '')))
          mem.places.push({ name: '人工矿井入口', x: entrance.x, y: entrance.y, z: entrance.z, category: 'mine', note: '固定矿井入口阶梯主巷分支', at: new Date().toISOString() })
      }
      saveMemory(mem)
      // 入口附近暴露矿先挖(洞穴可见/露天), 不透视; direct=已知入口无露头矿直下矿井
      if (!a.direct && /coal/.test(ore)) {
        const surface = await impl.collect({ block: ore, count }, gen)
        if (surface.ok) return surface
      }
      // 真正下井(挖阶梯/进深层)前才查补给门禁, 地面露头矿已在上面挖过不拦
      const gate = mineSupplyGate(invMap(), { freeSlots: freeSlots(), pickDurabilityPct: pickDurabilityPct(), shieldShallow, shallowSurface })
      if (!gate.ok) return { ok: false, detail: gate.reason + '; 地面露头矿已试挖, 不下井' }
      const depthDec = mineDepthDecision({ y: pos().y, targetY })
      log('[mine] ' + depthDec.reason)
      if (depthDec.act === 'staircase') {
        const stair = await digStaircase(targetY, gen, mineCtx, ore, count)
        log(`[mine] 楼梯下探结果 y=${Math.floor(pos().y)} 目标y=${targetY}: ${stair.detail}`)
        if (!stair.ok) return stair
        const verify = mineDepthDecision({ y: pos().y, targetY })
        if (!verify.ok) return { ok: false, detail: `下探未到目标层 y=${Math.floor(pos().y)}/${targetY}, 不许同层鱼骨冒充挖矿: ${stair.detail}` }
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
      const dupGate = craftDuplicateGate(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])), a.item)
      if (!dupGate.allow && !a.force) return { ok: true, verdict: 'partial', detail: dupGate.reason }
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
        const samePlankMax = Math.max(0, ...Object.entries(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))).filter(([n]) => /_planks$/.test(n)).map(([, c]) => c))
        if (logItem && (plankCount < 3 || (/_bed$/.test(a.item) && samePlankMax < 3))) {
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
        const wetNow = (() => { const f = bot.blockAt(pos().floored()); const b = bot.blockAt(pos().floored().offset(0, -1, 0)); return inWaterDecision(f && f.name, null, b && b.name) })()
        const decision = combatDecision({ hostiles: hs, hp: bot.health, fightMinHp: adaptive.fightMinHp, inWater: wetNow,
          hasSword: combatWeaponReady(bot.inventory.items().map(i => i.name)),
          hasBow: bot.inventory.items().some(i => i.name === 'bow') && bot.inventory.items().some(i => i.name === 'arrow'),
          hasShield: bot.inventory.items().some(i => i.name === 'shield') })
        log(`[fight] 判断 ${decision.act}: ${decision.reason}`)
        if (decision.act === 'none') return { ok: true, verdict: 'noop', detail: '附近16格怪数=0, 无需战斗(未交战)' }
        if (decision.act === 'flee') return impl.flee(a, gen)
        { const pd = combatPillarDecision({ hostiles: hs, pads: scaffoldCount(), inWater: wetNow,
            hasSword: bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name)) })
          if (pd.act === 'pillar_fight' && !a._pillared) { a._pillared = true; log('[fight] ' + pd.reason)
            const pr = await impl.pillar({ height: 3 }, gen); log('[fight] 近战垫高: ' + pr.detail) }
          else if (pd.act === 'no_pillar') log('[fight] ' + pd.reason) }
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
          const cr = await critAttack(target) // 跳劈暴击+绕圈走位
          if (cr && cr.move === 'retreat') { log('[fight] combat熔断/不出手, 撤退不空转'); return impl.flee(a, gen) }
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
      const playerThreatName = a.fromPlayer || (lastAttacker && lastAttacker.type === 'player' &&
        Date.now() - lastAttacker.at < 15000 && playerFleeDecision({ severity: lastAttacker.severity, hp: bot.health, windowDamage: lastAttacker.windowDamage }).act === 'flee'
        ? lastAttacker.username : null)
      const hostiles = () => Object.values(bot.entities || {})
        .filter(e => e && e.position && e.position.distanceTo(pos()) < 32 &&
          (HOSTILES.has(e.name) || (playerThreatName && e.username === playerThreatName))) // 玩家重打也算威胁: 没怪不原地挨打(DeepSeek互查)
      const nearestDist = () => {
        const hs = hostiles()
        return hs.length ? Math.min(...hs.map(e => e.position.distanceTo(pos()))) : 999
      }
      // 没怪不逃: 残血夜里hide分段结束误派flee, 从垫高柱跳下摔到0.5血(01:33真机)
      if (nearestDist() >= 24) {
        log(`[flee] 24格内没怪, 不乱跑不潜行原地站稳 血${Math.round(bot.health)}`)
        bot.clearControlStates(); await sleep(2000)
        return { ok: true, verdict: 'partial', detail: `附近没怪原地站稳不flee乱跑 血${Math.round(bot.health)}饥饿${bot.food}` }
      }
      if (fleeStuck && Date.now() < fleeStuck.until &&
          Math.hypot(pos().x - fleeStuck.x, pos().z - fleeStuck.z) < 4 && nearestDist() >= 6 && bot.health > 8) {
        log(`[flee] 悬崖边卡住冷却中, 最近怪${nearestDist().toFixed(1)}格不贴脸, 潜行躲藏不反复寻路`)
        bot.setControlState('sneak', true); await sleep(2500); bot.clearControlStates()
        return { ok: true, verdict: 'partial', detail: `悬崖边flee卡住冷却躲藏, 最近怪${nearestDist().toFixed(1)}格血${Math.round(bot.health)}, 不反复hopAside摔落` }
      }
      // 白天满血掩体不返回partial死循环(22:09骷髅20格外flee掩体连派零进展): 白天血>12躲完继续方向撤换开阔区猎羊
      // 远程怪掩体(2026-12-18掠夺者三箭打死: 直线flee在开阔地就是活靶子):
      // 先扫9格内视线被方块挡住的落点躲进去, 没掩体才之字方向撤退; 苦力怕贴脸不躲掩体先拉开
      const rangedEnts = hostiles().filter(e => /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') ||
        /^(bow|crossbow)$/.test((e.heldItem && e.heldItem.name) || ''))
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))
      const creeperClose = hostiles().some(e => e.name === 'creeper' && e.position.distanceTo(pos()) < 12)
      const nearestMeleeDist = () => {
        const ms = hostiles().filter(e => !/^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || ''))
        return ms.length ? Math.min(...ms.map(e => e.position.distanceTo(pos()))) : 999
      }
      if (rangedEnts.length && rangedEnts[0].position.distanceTo(pos()) <= 24 && !creeperClose && nearestMeleeDist() >= 6 && coverHideDecision({ hp: bot.health, food: bot.food, nearestMeleeDist: nearestMeleeDist() }).hide) { // 2026-12-21 10:40血20饥饿9判定不躲掩体却每轮先潜行6秒+找掩体+潜行6秒才撤, 白耗19秒/轮; 血够直接之字撤换区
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
          log(`[sneak] 原因=cover掩体躲${shooter.name} 潜行持续监测LOS`)
          bot.setControlState('sneak', true)
          let exposed = false
          for (let i = 0; i < 6 && gen === generation; i++) { await sleep(1000); if (nearestMeleeDist() < 6) { exposed = true; log('[掩体] 近战怪逼近<6格, 中断躲掩体先拉开'); break } if (!losBlocked(pos().offset(0, 1.62, 0))) { exposed = true; break } }
          bot.clearControlStates()
          if (!exposed && coverHideDecision({ hp: bot.health, food: bot.food, nearestMeleeDist: nearestMeleeDist() }).hide) return { ok: true, verdict: 'partial', detail: `躲进掩体视线外持续监测未暴露(${shooter.name}${shooter.position.distanceTo(pos()).toFixed(1)}格) 血${Math.round(bot.health)}` }
          if (!exposed) log('[掩体] 极残饿极躲掩体只喘口气, 继续之字撤换区域采食, 不原地flee循环饿死')
          log('[掩体] LOS暴露, 换掩体/之字撤')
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
            bot.setControlState('sneak', true)
            let exposed = false
            for (let i = 0; i < 6 && gen === generation; i++) { await sleep(1000); if (nearestMeleeDist() < 6) { exposed = true; log('[掩体] 近战怪逼近<6格, 中断躲掩体先拉开'); break } if (!losBlocked(pos().offset(0, 1.62, 0))) { exposed = true; break } }
            bot.clearControlStates()
            if (!exposed && coverHideDecision({ hp: bot.health, food: bot.food, nearestMeleeDist: nearestMeleeDist() }).hide) return { ok: true, verdict: 'partial', detail: `躲进掩体视线挡住持续监测未暴露 血${Math.round(hp0)}->${Math.round(bot.health)}` }
            if (!exposed) log('[掩体] 极残饿极继续撤换区域, 不躲到饿死')
            log('[掩体] LOS暴露, 转之字撤退')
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
            const armed = e.heldItem && armedHeldItem(e.heldItem.name)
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
          else if (!rangedEnts.length && homeF.hasHome && Math.hypot(homeF.x - from.x, homeF.z - from.z) <= 64) { // 远程怪守营时朝家跑=朝怪跑(10:40 flee/camp卡死), 远程在场只按远离怪选向
            score -= Math.hypot(ex - homeF.x, ez - homeF.z) * 1.5
          }
          if (!best || score > best.score) best = { dx, dz, ang, score }
        }
        return best
      }
      const armedFace = armedFaceDecision({ armedDist: Math.min(...hostiles().filter(e => e.heldItem && armedHeldItem(e.heldItem.name)).map(e => e.position.distanceTo(pos())), 999) })
      if (armedFace.jump) { log('[flee] ' + armedFace.reason); try { bot.setControlState('jump', true); setTimeout(() => { try { bot.setControlState('jump', false) } catch {} }, 350) } catch {} }
      applyMovements(10, true) // 逃跑关跑酷、限下落绕坑
      const fleeNp = fleeNoProgressDecision({ streak: Date.now() - fleeFailStreak.at < 300000 ? fleeFailStreak.n : 0,
        hp: bot.health, meleeDist: nearestMeleeDist(), creeperClose })
      if (fleeNp.act === 'relocate') log('[flee] ' + fleeNp.reason)
      let lastAng = null; let legs = 0
      try {
        while (gen === generation && legs < 2) {
          legs++
          const from = pos()
          const best = pickDirection(from, legs > 1 ? lastAng : null)
          lastAng = best.ang
          const leg = fleeLegPlan({ nearestDist: nearestDist(), hp: bot.health,
            creeperNear: hostiles().some(e => e.name === 'creeper' && e.position.distanceTo(pos()) < 10),
            rangedNear: hostiles().some(e => /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position.distanceTo(pos()) < 32),
            armedNear: hostiles().some(e => e.heldItem && armedHeldItem(e.heldItem.name) && e.position.distanceTo(pos()) < 24) })
          const legDist = Math.max(leg.legDist, fleeNp.legDist)
          const away = from.offset(best.dx * legDist, 0, best.dz * legDist)
          log(`[flee] 第${legs}段 无坑方向 score=${Math.round(best.score)} 目标 ${Math.round(away.x)},${Math.round(away.z)} 最近怪${nearestDist() === 999 ? '无' : nearestDist().toFixed(1) + '格'} ${leg.reason}`)
          sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/
          await gotoNearXZ(away.x, away.z, 2, gen, legDist > 32 ? 30000 : 15000) // 只定水平: 固定Y崖边高差大算不出路反复脱困(00:17真机); 熔断加长段给足寻路时间
          bot.setControlState('sprint', false)
          // 寻路算不出路移动0格反复flee失败被贴脸打(23:43真机僵尸2.2格移动0.0连败):
          // 手动朝逃跑方向疾跑跳冲2.5秒脱困, 不站着等死
          if (gen === generation && bot.health > 0 && Math.hypot(pos().x - from.x, pos().z - from.z) < 1 && nearestDist() < leg.safeDist) {
            log('[flee] 寻路移动0格, 手动疾跑跳冲脱困')
            try {
              await bot.lookAt(pos().offset(best.dx * 8, 1.62, best.dz * 8), true)
              sprintKey(true); bot.setControlState('forward', true); bot.setControlState('jump', true)
              await sleep(2500)
            } catch {} finally { try { bot.clearControlStates() } catch {} }
          }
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
      const armedStill = hostiles().some(e => e.heldItem && armedHeldItem(e.heldItem.name))
      const rangedStill = hostiles().some(e => /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || ''))
      const safe = rangedStill ? nd >= 24 : armedStill ? nd >= 20 : (nd >= 12 || (nd >= 10 && moved >= 12)) // 远程安全线24与门禁统一(原28)
      if (safe) fleeFailStreak = { n: 0, at: Date.now() }
      else if (fleeNp.act === 'relocate' && moved >= 32 && bot.health >= hp0) {
        // 熔断脱离判定: 加长段真移动>=32格且全程未掉血, 远程怪打不着/守原地, 不再连派flee;
        // 营地冷却10分钟(复用campUnreachable)逼develop换区找食, 危险区落盘供hunt排除48格
        fleeFailStreak = { n: 0, at: Date.now() }
        globalThis.__bbCampFailUntil = Date.now() + 600000
        try { const re = hostiles().filter(e => /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '')).sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))[0]
          if (re) { const memD = loadMemory(); memD.dangerSpots = dangerSpotRecord(memD.dangerSpots || [], { x: re.position.x, z: re.position.z, kind: re.name }, Date.now()); saveMemory(memD) } } catch {}
        log(`[flee] 无进展熔断脱离判定: 移动${moved.toFixed(1)}格未掉血最近怪${nd.toFixed(1)}格, 营地冷却换区找食`)
        return { ok: true, verdict: 'partial', detail: `flee无进展熔断脱离判定: 移动${moved.toFixed(1)}格血${Math.round(hp0)}未掉最近怪${nd.toFixed(1)}格, 远程怪守营地已记危险区+营地冷却10分钟, 换区找食不回营乒乓` }
      } else fleeFailStreak = { n: (Date.now() - fleeFailStreak.at < 300000 ? fleeFailStreak.n : 0) + 1, at: Date.now() }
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
      // 身上熟食=常备粮拿来吃, 箱里才是储备(旧储备线16已废, 与决策层eatCookedDecision同口径)
      const cookedTotal = items.filter(i => COOKED_RE.test(i.name)).reduce((x, i) => x + i.count, 0)
      const eatDec = eatCookedDecision({ hp: bot.health, food: bot.food, cooked: cookedTotal })
      const emergency = eatDec.eat
      // 牛排时机(默认锁定知识): 饥饿<=12熟牛排/熟猪排回8正好顶满20, 优先吃它不先啃小食物
      const steakFirst = bot.food <= 12 ? (items.find(i => i.name === 'cooked_beef') || items.find(i => i.name === 'cooked_porkchop')) : null
      if (steakFirst) log(`[knowledge] 基础生存·牛排进食: 饥饿${bot.food}<=12吃${steakFirst.name}回8顶满20`)
      const food = steakFirst ||
        items.find(i => !COOKED_RE.test(i.name) && !RAW.test(i.name)) ||
        (emergency ? items.find(i => COOKED_RE.test(i.name)) : null) ||
        (bot.food <= 6 ? items.find(i => RAW.test(i.name)) : null) ||
        // 腐肉最后应急: 饿极没别的食物才吃, 不饿死等打猎(2026-12-17血1饥饿5腐肉x4不吃教训)
        (bot.food <= 6 || (bot.health <= 12 && cookedTotal === 0) ? bot.inventory.items().find(i => EMERGENCY_FOODS.includes(i.name)) : null)
      if (!food && cookedTotal > 0 && eatDec.noop) return { ok: true, verdict: 'noop', detail: eatDec.reason }
      if (!food) return { ok: false, detail: '背包里没吃的' }
      const beforeEat = evidenceSnapshot()
      try {
        for (let eatTry = 0; eatTry < 3; eatTry++) {
          const cur = bot.inventory.items().find(i => i.name === food.name)
          if (!cur) break
          try { bot.pathfinder && bot.pathfinder.setGoal(null) } catch {}
          await bot.equip(cur, 'hand'); await sleep(250)
          await bot.consume().catch(e => log('[eat] consume第' + (eatTry + 1) + '次失败: ' + e.message))
          await sleep(500)
          if (bot.food > beforeEat.food || (bot.inventory.items().find(i => i.name === food.name)?.count || 0) < (beforeEat.inv[food.name] || 0)) break
        }
        const v = judgeSnapshot(beforeEat, evidenceSnapshot(), { kind: 'food_up' })
        return { ok: v.ok, verdict: v.verdict,
          detail: v.ok ? `吃了 ${food.name}, ${v.evidence}` : `吃 ${food.name} 无证据变化(${v.evidence}), 不报吃成功` }
      }
      catch (e) { return { ok: false, detail: '吃东西失败: ' + e.message } }
    },
    async sleep (a, gen) {
      // 夜里放床睡觉跳夜+设重生点; 玩家明确喊睡觉=已确认真去睡, 不再反问等确认; 没床/白天如实回话不假承诺
      const saySleep = text => { if (a && a.playerCommand) { try { bot.chat(text) } catch {} } }
      if (pos().y < 55) { saySleep('我在地下, 先回地面才能放床睡觉设重生点'); return { ok: false, detail: `地下 y=${Math.round(pos().y)} 不放床不睡觉, 先回地面再睡(防重生点设洞里)` } }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (!night) { saySleep('现在白天睡不了, 夜里我去睡设重生点'); return { ok: false, detail: '还没到夜晚, 白天睡不了' } }
      const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
      if (others.length && !a.confirmed && !a.playerCommand) {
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
      const campS = storeAnchorOf(loadMemory())
      const campBedS = campBedOf(loadMemory())
      if ((campS || campBedS) && !a.atCamp) {
        const campDistS = campS ? Math.hypot(campS.x - pos().x, campS.z - pos().z) : 999
        const bedDecS = knownBedSleepDecision({ campBedKnown: !!campBedS,
          bedDist: campBedS ? Math.hypot(campBedS.x - pos().x, campBedS.z - pos().z) : null })
        if (bedDecS.act === 'go_known_bed') {
          const reentry = waterReentryDecision({ sinceShoreMs: lastShoreAt ? Date.now() - lastShoreAt : null,
            targetDist: Math.hypot(campBedS.x - pos().x, campBedS.z - pos().z), waterOnRoute: waterOnRoute(campBedS.x, campBedS.z) })
          if (reentry.act === 'local_shelter') { log('[sleep] ' + reentry.reason); saySleep('我刚上岸, 床在水对岸太远, 先就地躲藏天亮再回'); return { ok: false, detail: reentry.reason } }
          log('[sleep] ' + bedDecS.reason)
          const goBed = await gotoNearXZ(campBedS.x, campBedS.z, 2, gen, 180000)
          if (goBed.ok || Math.hypot(campBedS.x - pos().x, campBedS.z - pos().z) <= 24) {
            bed = await scanCampBed(campBedS) // 按床本身扫, 不扫营地中心
            if (!bed) { // 到床边实查无床才清过期记忆, 审计与sleep口径一致
              const memStale = loadMemory()
              if (memStale.campBed && Math.hypot(memStale.campBed.x - campBedS.x, memStale.campBed.z - campBedS.z) <= 2) {
                memStale.campBed = null; saveMemory(memStale)
                log('[sleep] 到已知床边实查无床实块, 清过期campBed记忆, 再凑羊毛做新床') }
            }
          } else log('[sleep] 已知床走不到, 如实报走不到不报没床: ' + goBed.detail)
        } else if (bedDecS.act === 'known_bed_far') {
          log('[sleep] ' + bedDecS.reason)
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
      let placedWildBed = null // 自有床禁回收, 不再标记回收
      if (!bed) {
        const bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
        if (!bedItem) { const kb = campBedOf(loadMemory())
          if (kb) { const kd = Math.round(Math.hypot(kb.x - pos().x, kb.z - pos().z))
            saySleep(`营地床在${kd}格外太远, 我先就地躲藏天亮回床边`); return { ok: false, detail: `已知营地床距${kd}格太远/走不到, 背包附近无临时床, 就地躲藏不报没床` } }
          saySleep('我没床, 背包和附近都没有, 先凑3羊毛做床再睡'); return { ok: false, detail: '背包没床附近也没床, 先收集3羊毛+3木板做床' } }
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
        if (!bed || !/_bed$/.test(bed.name || '')) { saySleep('床放不下, 我换平坦安全处再试'); return { ok: false, detail: '床放不下, 换平坦安全处再试' } }
        // 自有床放下即实床: 记campBed禁回收(DeepSeek 2026-12-19, 此前野床睡完回收)
        { const memB = loadMemory(); recordCampBed(memB, bed.position, bed.name); memB.wildBed = null; saveMemory(memB); placedWildBed = null
          log(`[bed] 自有床已放下记campBed禁回收 ${bed.position.x},${bed.position.y},${bed.position.z}`) }
      }
      const go = await gotoNear(bed.position.x, bed.position.y, bed.position.z, 2, gen, 60000)
      if (!go.ok) { saySleep('我走不到床边, 先保命换路再试'); return { ok: false, detail: '走不到床边: ' + go.detail } }
      try {
        const before = bot.time.timeOfDay
        if (bot.isSleeping) await forceWake('睡前已卡床先起床再睡')
        await bot.sleep(bed)
        globalThis.__bbSleepStartedAt = Date.now()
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
        await forceWake(skipped ? '跳夜天亮离开床' : waitD.reason)
        if (placedWildBed) await reclaimWildBed(placedWildBed, gen)
        saySleep(skipped ? '睡醒了, 重生点设好了' : '我睡下了, 重生点设好了, 没全员睡不跳夜我先起床保命')
        // 验收分开报: 重生点(睡下即设)/真跳夜/玩家在线夜里安全(起床夜班)
        return { ok: skipped, verdict: skipped ? 'success' : 'partial', respawnSet: true, skipped, othersOnline: others.length > 0, detail: skipped
          ? `重生点已设+真跳夜成功(timeOfDay ${before}->${tod})`
          : `重生点已设(已睡下), 未跳夜: ${waitD.reason}; 玩家在线=${others.length > 0}, 起床回庇护所/营地夜班保命` }
      } catch (e) {
        await forceWake('睡觉出错/中断离开床')
        if (placedWildBed) await reclaimWildBed(placedWildBed, gen) // 睡失败也把自己放的床带走, 不丢地上
        saySleep('睡不了, 附近可能有怪或床被挡, 我先保命'); return { ok: false, detail: '睡不了: ' + e.message + '(附近有怪/床被挡)' }
      }
    },
    async place_bed (a, gen) {
      const bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
      if (!bedItem) return { ok: false, detail: '背包没床' }
      if (campBedOf(loadMemory()) && !(a && a.relocate)) return { ok: true, verdict: 'noop', detail: '已有campBed不重复放' } // 迁营放行新床, 旧床备用不拆
      let placed = false; let placedFoot = null
      try {
        await bot.equip(bedItem, 'hand')
        const feet = pos().floored()
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          if (placed || gen !== generation) break
          const foot = feet.offset(dx * 2, 0, dz * 2); const head = feet.offset(dx * 3, 0, dz * 3)
          const clear = p => ['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(blockNameAt(p))
          const solidBelow = p => { const b = blockNameAt(p.offset(0, -1, 0)); return b && b !== 'air' && !LIQUIDS.has(b) }
          if (!clear(foot) || !clear(head) || !solidBelow(foot) || !solidBelow(head)) continue
          const ref = bot.blockAt(foot.offset(0, -1, 0)); if (!ref) continue
          try {
            bot.setControlState('sneak', true)
            await bot.lookAt(head.offset(0.5, 0.5, 0.5), true)
            await bot.placeBlock(ref, new Vec3(0, 1, 0)); await sleep(400)
            placed = /_bed$/.test(blockNameAt(foot) || '') || /_bed$/.test(blockNameAt(head) || '')
            if (placed) placedFoot = /_bed$/.test(blockNameAt(foot) || '') ? foot : head
          } catch (e) { log('[bed] 放床失败换方向: ' + e.message) }
          bot.setControlState('sneak', false)
        }
      } catch {}
      const bed = (placedFoot && bot.blockAt(placedFoot)) ||
        ((a && a.relocate) ? null : bot.findBlock({ matching: b => b && /_bed$/.test(b.name || ''), maxDistance: 8 })) // 迁营只认刚放的新床, 不误认旧床
      if (!bed || !/_bed$/.test(bed.name || '')) return { ok: false, detail: '床放不下, 换平坦安全处再试' }
      const memB = loadMemory(); recordCampBed(memB, bed.position, bed.name); memB.wildBed = null; saveMemory(memB)
      log(`[bed] 床已放下记campBed禁回收 ${bed.position.x},${bed.position.y},${bed.position.z}`)
      let respawn = '未试睡'
      try {
        await gotoNear(bed.position.x, bed.position.y, bed.position.z, 2, gen, 30000)
        const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
        if (night) { await bot.sleep(bed); await sleep(1500); await forceWake('放床试睡设重生后起床'); respawn = '夜里已睡设重生' }
        else { await bot.activateBlock(bed); respawn = '白天点床设重生点(服务器确认未验)' }
      } catch (e) { respawn = '试睡/点床失败: ' + e.message }
      return { ok: true, detail: `实床已放下记campBed禁回收, ${respawn}` }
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
        if (key === 'chest' && r.ok) updateChestMemory(spot, {}, null, 'misc', 'bot', 'bot_placed') // 自己放下立刻标记owner=bot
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
      { const fb = bot.blockAt(pos().floored()); const hb = bot.blockAt(pos().floored().offset(0, 1, 0))
        const bb = bot.blockAt(pos().floored().offset(0, -1, 0)); if (inWaterDecision(fb && fb.name, hb && hb.name, bb && bb.name)) {
          log('[hunt] 已在水里先真上岸干地再打猎, 水里四侧无实心不误判柱顶descend回水里氧气循环')
          const sr = await moveToShore(gen).catch(e => ({ ok: false, detail: e.message }))
          log('[hunt] 上岸结果: ' + sr.detail)
          if (!sr.ok) return { ok: false, verdict: 'fail', detail: '水里上岸未到干地不打猎空转: ' + sr.detail }
        } }
      const dropsHunt = [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => { let d = 0; while (d < 8) { const b = bot.blockAt(pos().offset(dx, -1 - d, dz)); if (b && b.boundingBox === 'block') break; d++ } return d })
      if (pillarTopDecision(dropsHunt).pillar && !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000)) {
        log('[hunt] 白天站在高柱上先受控下降再打猎, 不在柱顶搜索卡死')
        const dr = await impl.descend({}, gen).catch(e => ({ ok: false, detail: e.message }))
        log('[hunt] 下降结果: ' + dr.detail)
        if (!dr.ok) return { ok: false, verdict: 'fail', detail: '柱顶下降失败不打猎卡死: ' + dr.detail }
      }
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
        : Math.min(Math.max(a.targetCooked || (a.fromDevelop ? 4 : 18), 1), 64) // develop派hunt熟食>=4立刻回develop存床边箱留2(习惯闭环), 不凑旧储备18全背身上送死
      const anchor = pos().clone()
      const invMap = () => mergeEquippedIntoMap(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])), bot.inventory.slots)
      const cookedNow = () => cookedFoodCount(invMap())
      const rawNames = ['beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon', 'potato']
      let killed = 0; let foraged = 0; let huntAttempted = false; const notes = []; const forageTried = new Set() // 树叶/作物采过无收获不反复空转
      const cookedStart = cookedNow() // 本轮熟食增量才算收获, 存量熟食不清零收获计数
      if (Date.now() - (globalThis.__bbLeafAt || 0) < 1800000) forageTried.add('oak_leaves') // 跨hunt轮次树叶30分钟冷却
      const hasWeapon = bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name) || ['bow','crossbow','trident'].includes(i.name))
      const hasCoreKit = hasWeapon // 有武器就能猎, 不再要求石镐+石剑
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
      const gate = huntGateDecision({ food: bot.food, hp: bot.health, hasCoreKit, hasWeapon, hasWoodKit, force: a.force,
        huntZeroStreak: huntZeroStreakNow(), stoneKitCraftable, fromDevelop: !!a.fromDevelop,
        nightHidePreserve: hasCoreKit && !missingAxe && !missingShovel && cookedNow() === 0 && huntZeroStreakNow() >= 1,
        isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000), preyNear: preyNearNow(), hostile16: !!nearestHostile(16), dangerNear: dangerSpotNear(loadMemory().dangerSpots || [], pos().x, pos().z, 24, Date.now(), true) })
      if (!gate.allow) { // 空背包没工具先develop; 有木工具饥饿<=14食物优先不等石套(11:49死循环)
        log('[hunt] ' + gate.reason)
        // 门禁要求撤退(危险区残血/远程怪)必须真撤(2026-12-20 06:24真机: 石套已齐,
        // 撤退被吞成"核心件不齐"连败3次熔断, 冷却期每轮hunt改砍树5分钟空转耗粮)
        if (gate.flee) { await impl.flee({}, gen); return { ok: false, detail: `残血撤退保命: ${gate.reason}, 熟食${cookedNow()}/${targetCooked}` } }
        if (a.fromDevelop) return { ok: false, detail: `hunt门禁未过(${gate.reason}), 已在develop内不嵌套死循环, 回develop重决策` }
        return impl.develop({ target: 'stone', minutes: 3 }, gen)
      }
      // 进猎区前扫24格远程怪(Q4主因): 有骷髅/掠夺者不进, 先撤换场, 不进了才发现
      const rangedScan = () => Object.values(bot.entities || {}).filter(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24)
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))
      const recordRangedDanger = ent => { if (!ent || !ent.position) return; try { const mem = loadMemory(); mem.dangerSpots = dangerSpotRecord(mem.dangerSpots || [], { x: ent.position.x, z: ent.position.z, kind: ent.name }, Date.now()); saveMemory(mem); log(`[danger] hunt撤退记危险区 ${ent.name}, 零收获>=2白天也排除48格内目击点强制换方向`) } catch {}
        // 远程怪守猎区撤退=一轮零收获证据(2026-12-21 01:27真机: 骷髅23格反复撤退,
        // hunt提前return绕过末尾记账+develop本地计数每轮清零, streak永远第1轮,
        // >=2的危险区排除/强制换方向从不触发, 原地来回被射血14->8)。60秒节流防同一次撤退多处重复记。
        if (Date.now() - (globalThis.__bbRangedRetreatStreakAt || 0) >= 60000) { globalThis.__bbRangedRetreatStreakAt = Date.now(); setHuntZeroStreak(huntZeroStreakNow() + 1); log(`[danger] 远程怪撤退记零收获第${huntZeroStreakNow()}轮, 攒满2轮排除危险区换方向`) } }
      { const rs = rangedScan(); const rg0 = huntRangedGateDecision({ hp: bot.health, rangedDist: rs.length ? rs[0].position.distanceTo(pos()) : null })
        if (rg0.abort) { log('[hunt] 进猎区前扫: ' + rg0.reason); recordRangedDanger(rs[0]); await impl.flee({}, gen); return { ok: false, detail: `进猎区前扫到远程怪撤退保命, 熟食${cookedNow()}/${targetCooked}` } } }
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
      async function cookRaw (force = false) { // 凑羊毛也不许带生肉不烤(05:50真机生羊肉3血20->6死亡清零): needWool时targetCooked=0曾让smelt循环秒break
        const rawTotal = rawNames.reduce((n, r) => n + invCount(r), 0)
        const cookTarget = Math.max(targetCooked, Math.min(8, cookedNow() + rawTotal))
        const batch = cookBatchDecision({ raw: rawTotal, cooked: cookedNow(), target: cookTarget, force, msLeft: deadline - Date.now(), hungry: bot.food <= 8 })
        if (!batch.cook) { if (globalThis.__bbHuntCookLog !== batch.reason) { globalThis.__bbHuntCookLog = batch.reason; log('[hunt] ' + batch.reason) } return } // 同因只报一次, 无生肉不每轮刷(19:28空转11915行)
        for (const raw of rawNames) {
          if (cookedNow() >= cookTarget || gen !== generation) break
          if (!invCount(raw)) continue
          // 熔炉前置先补齐再烤(00:17合炉连败3次): 缺圆石挖石/缺台木砍原木,
          // 补两轮仍缺带60秒冷却不派smelt, 不每轮hunt重复合炉失败
          if (Date.now() < (globalThis.__bbCookPrereqFailUntil || 0)) break
          for (let pr = 0; pr < 2; pr++) {
            const invNow = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
            const fp = furnacePrereqDecision({ inventory: invNow,
              furnaceNear: !!bot.findBlock({ matching: b => b && b.name === 'furnace', maxDistance: 12 }),
              tableNear: !!bot.findBlock({ matching: b => b && b.name === 'crafting_table', maxDistance: 32 }) })
            if (fp.ready) break
            log('[hunt] 熔炉前置: ' + fp.reason)
            if (fp.action === 'collect_stone') await impl.collect({ block: 'stone', count: fp.count + 4 }, gen)
            else if (fp.action === 'collect_log') await impl.collect_log({ count: fp.count }, gen)
            if (pr === 1) {
              const inv2 = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
              const fp2 = furnacePrereqDecision({ inventory: inv2,
                furnaceNear: !!bot.findBlock({ matching: b => b && b.name === 'furnace', maxDistance: 12 }),
                tableNear: !!bot.findBlock({ matching: b => b && b.name === 'crafting_table', maxDistance: 32 }) })
              if (!fp2.ready) { globalThis.__bbCookPrereqFailUntil = Date.now() + 60000
                notes.push('熔炉前置未齐冷却60秒:' + fp2.reason); log('[hunt] 熔炉前置补两轮仍缺, 冷却60秒不派smelt连败: ' + fp2.reason); return }
            }
          }
          const r = await impl.smelt({ item: raw }, gen)
          notes.push(`烤${raw}:${r.ok ? 'ok' : r.detail}`); log(`[hunt] 烤${raw} ${r.ok ? 'ok' : '失败:' + r.detail} 熟食${cookedNow()}`)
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
        const scanDec = forageScanDecision({ neg: globalThis.__bbForageNeg, pos: pos() })
        if (!scanDec.scanCrops) log('[hunt] ' + scanDec.reason)
        let anyCropFound = false
        // 生海带不能直接吃(要烤成干海带), 采了不充饥白忙(2026-12-21隔离采15海带), 不采
        for (const crop of ['sweet_berry_bush', 'carrots', 'potatoes', 'wheat', 'beetroots', 'oak_leaves']) { // 树叶最后且只紧急限量采苹果
          if (crop !== 'oak_leaves' && !scanDec.scanCrops) continue
          if (gen !== generation || cookedNow() >= targetCooked) break
          if (forageTried.has(crop)) continue; forageTried.add(crop)
          let leafLimit = 0
          const cid = bot.registry.blocksByName[crop] && bot.registry.blocksByName[crop].id
          if (cid == null) continue
          // hunt零收获>=3轮换食物来源: 浆果/作物搜索48->96格(树叶仍12格限量, 不乱砍叶)
          const cropRadius = crop === 'oak_leaves' ? 12 : (huntZeroStreakNow() >= 3 ? 96 : 48)
          globalThis.__bbLastScan={type:'crop:'+crop,radius:cropRadius,at:Date.now()}; const found = bot.findBlocks({ matching: cid, maxDistance: cropRadius, count: 1 }) // Q5记同步扫描
          if (!found.length) { log(`[hunt] ${cropRadius}格内没${crop}, 浆果/作物换源无目标`); continue }
          if (crop !== 'oak_leaves') anyCropFound = true
          if (crop === 'oak_leaves') {
            const d = leafForageDecision({ food: bot.food, hp: bot.health, cooked: cookedNow(),
              raw: rawNames.reduce((n, r) => n + invCount(r), 0), apples: invCount('apple'),
              hasEdible: bot.inventory.items().some(i => FOODS.includes(i.name)),
              nearestLeafDist: found[0].distanceTo(pos()),
              msSinceLeaf: globalThis.__bbLeafAt ? Date.now() - globalThis.__bbLeafAt : null, huntZeroStreak: huntZeroStreakNow() })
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
        if (scanDec.scanCrops) {
          if (anyCropFound) globalThis.__bbForageNeg = null
          else globalThis.__bbForageNeg = { at: Date.now(), x: pos().x, z: pos().z }
        }
        return gained
      }
      async function fishOnce () {
        if (typeof bot.fish !== 'function') { log('[hunt] 钓鱼不可用: bot.fish缺失'); return false }
        let rod = bot.inventory.items().find(i => i.name === 'fishing_rod')
        if (!rod) { // 没鱼竿先凑线合竿, 不静默跳过钓鱼换源(17:30零收获循环)
          if (invCount('string') < 2) {
            const cobId = bot.registry.blocksByName.cobweb && bot.registry.blocksByName.cobweb.id
            if (cobId != null && bot.findBlocks({ matching: cobId, maxDistance: 32, count: 1 }).length) {
              await impl.collect({ block: 'cobweb', count: 2 }, gen).catch(() => {})
            }
          }
          if (invCount('string') >= 2) {
            if (invCount('stick') < 3) await impl.craft({ item: 'stick', count: 4 }, gen).catch(() => {})
            const r = await impl.craft({ item: 'fishing_rod', count: 1 }, gen).catch(e => ({ ok: false, detail: e.message }))
            notes.push('合鱼竿:' + r.detail); log('[hunt] 合鱼竿 ' + r.detail)
          } else if (!globalThis.__bbHuntFishLogAt || Date.now() - globalThis.__bbHuntFishLogAt > 120000) { globalThis.__bbHuntFishLogAt = Date.now(); log('[hunt] 没鱼竿没线(线' + invCount('string') + '/2), 钓鱼换源暂不可行, 先浆果/作物') } // 2分钟只报一次不刷循环
          rod = bot.inventory.items().find(i => i.name === 'fishing_rod')
          if (!rod) return false
        }
        const waterId = bot.registry.blocksByName.water && bot.registry.blocksByName.water.id
        const waters = waterId != null ? bot.findBlocks({ matching: waterId, maxDistance: 64, count: 8 }) : []
        if (!waters.length) { log('[hunt] 64格内没水, 钓鱼换源不可行'); return false }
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
      const campPos = storeAnchorOf(memCamp) || (memCamp.home && memCamp.home.x != null ? memCamp.home : null)
      const relocateNow = () => huntRelocateDecision({ chestFood: campChestFoodOf(loadMemory(), pos()).chestFood,
        camp: campPos, pos: pos(), hp: bot.health, food: bot.food,
        isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) }).relocate // 就地迁搜时猎物不因离旧营远被拴绳挡掉
      const preyNear = () => Object.values(bot.entities || {}).some(e => e && e.position &&
        (needWool ? e.name === 'sheep' : ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name)) &&
        !preyBlacklist.has(e.id) && Math.abs(e.position.y - pos().y) <= 12 && e.position.distanceTo(pos()) < 44 &&
        (relocateNow() || huntPreyAllowed(pos(), e.position, campPos, 256)))
      let searchIdx = 0; let campFails = 0; let terrainFails = 0; const terrainAvoid = []
      let returnStuck = 0; let bestCampDist = null; let detourSide = 1; let huntLoopIter = 0 // 回营熔断计数(19:28水面停段紧循环)
      async function walkSearch (tx, tz, why, maxStep = 32) {
        { const rs = rangedScan(); if (rs.length) { log(`[hunt] 换方向前扫24格远程怪${rs[0].name}${Math.round(rs[0].position.distanceTo(pos()))}格, 不进这段猎区`); recordRangedDanger(rs[0]); markVisited(rs[0].position.x, rs[0].position.z); for (const sp of (loadMemory().preySpots || [])) if (Math.hypot(sp.x - rs[0].position.x, sp.z - rs[0].position.z) < 64) markVisited(sp.x, sp.z); await sleep(400); return { ok: false, interrupted: true, ranged: true, detail: '进段前扫到远程怪' } } } // 瞬间返回带节流不堵保活
        huntAttempted = true; markVisited(pos().x, pos().z)
        const step = huntStepTarget(pos(), { x: tx, z: tz }, maxStep)
        { // 段前避水采样: 沿段方向每2格查脚下2格内水面, 有水停段换向(06:44进水氧气循环)
          const p0 = pos(); const segDist = Math.hypot(step.x - p0.x, step.z - p0.z)
          let waterAheadDist = null
          for (let d = 2; d <= Math.min(24, segDist); d += 2) {
            const sx = p0.x + (step.x - p0.x) * d / (segDist || 1)
            const sz = p0.z + (step.z - p0.z) * d / (segDist || 1)
            for (let dy = 0; dy >= -2; dy--) {
              const b = bot.blockAt(new Vec3(Math.floor(sx), Math.floor(p0.y) + dy, Math.floor(sz)))
              if (b && b.name === 'water') { waterAheadDist = d; break }
            }
            if (waterAheadDist != null) break
          }
          const feetB = bot.blockAt(p0.floored())
          const wd = huntWaterSegmentDecision({ waterAheadDist, inWater: !!(feetB && feetB.name === 'water'),
            hp: bot.health, food: bot.food })
          if (wd.act === 'move_shore') { log('[hunt] ' + wd.reason + ' 真游上岸不只停段空转')
            const sr = await moveToShore(gen).catch(e => ({ ok: false, detail: e.message }))
            return { ok: false, interrupted: true, water: true, shore: sr.ok, detail: wd.reason + '; 上岸:' + sr.detail } }
          if (wd.stopSegment) { log('[hunt] ' + wd.reason); markVisited(tx, tz); markVisited(step.x, step.z);
            await sleep(400); return { ok: false, interrupted: true, water: true, detail: wd.reason } } // 水面停段瞬间返回带节流, 回营计数熔断见returnCampStep
        }
        const walkStart = pos().clone()
        log(`[hunt] ${why} -> ${Math.round(tx)},${Math.round(tz)} 本段步行到${Math.round(step.x)},${Math.round(step.z)} 途中见猎物立刻停`)
        applyMovements(10, true, false, false, { noSprint: true }) // 搜索真步行不疾跑省饱食度 + safe限下落1格防摔
        const inWaterNow = () => { const b = bot.blockAt(pos().floored()); return !!(b && b.name === 'water') }
        const creeperNear16 = () => Object.values(bot.entities || {}).some(e => e && e.name === 'creeper' && e.position && e.position.distanceTo(pos()) <= 16)
        const go = await gotoNearXZ(step.x, step.z, 3, gen, 45000, { shouldStop: () => preyNear() || !!nearestHostile(12) || creeperNear16() || rangedScan().length > 0 || inWaterNow(), noSprint: true }) // 苦力怕16格停段: 步行不疾跑, 等它进12格再停会被追上贴脸(05:52死亡140)
        applyMovements()
        if (go.interrupted && inWaterNow()) { markVisited(tx, tz); markVisited(step.x, step.z); log('[hunt] 搜索途中进水停段标记已搜换方向, 先上岸不氧气循环') }
        else if (go.interrupted) log(nearestHostile(12) ? '[hunt] 搜索途中近战怪进12格, 停段先处理怪' : '[hunt] 搜索途中发现猎物, 停下打猎')
        else if (!go.ok) { terrainFails++; terrainAvoid.push({ x: step.x, z: step.z }); markVisited(tx, tz); markVisited(step.x, step.z); log(`[hunt] 搜索段走不到(${go.detail})地形失败${terrainFails}次, 标记整片已搜${terrainFails >= 2 ? '换大方向避开64格' : '换方向'}, 不反复撞同片悬崖`) }
        { const moved = Math.hypot(pos().x - walkStart.x, pos().z - walkStart.z)
          const keep = forageTriedAfterMove([...forageTried], moved, Date.now() - (globalThis.__bbLeafAt || 0) < 1800000)
          if (keep.length !== forageTried.size) { forageTried.clear(); for (const c of keep) forageTried.add(c); log(`[hunt] 已移动${Math.round(moved)}格换区, 浆果/作物/树叶采食重查新区域(作物仍受负结果缓存节流)`) } }
        return go
      }
      // 回营一步(19:28熔断): 直走遇水面停段->换方向垂直绕行20格避水->仍无进展熔断交develop取食
      async function returnCampStep (why) {
        if (!campPos) return { act: 'circuit_break', reason: '无营地坐标, 熔断交develop决策' }
        const p0 = pos(); let tx = campPos.x; let tz = campPos.z; let label = why
        const startCampDist = Math.hypot(campPos.x - p0.x, campPos.z - p0.z)
        if (returnStuck >= 1) { // 已无进展过: 斜绕(横移+朝营)避水面, 纯横移离营更远
          const dt = huntReturnDetourTarget(p0, campPos, detourSide); tx = dt.x; tz = dt.z
          label = `${why}; 回营无进展换方向斜绕${detourSide > 0 ? '左' : '右'}避水面再回营取食`
          detourSide = -detourSide
        }
        const go = await walkSearch(tx, tz, label, bot.food <= 6 ? 24 : 32)
        const campDist = Math.hypot(campPos.x - pos().x, campPos.z - pos().z)
        const d = huntReturnCampDecision({ stuckStreak: returnStuck, bestCampDist, startCampDist, campDist })
        returnStuck = d.stuckStreak; bestCampDist = d.bestCampDist
        if (!go.ok) campFails = returnStuck // interrupted水面停段也计数, 不再永远到不了熔断线
        log(`[hunt] 回营判定 ${d.act}: ${d.reason}`)
        if (d.act === 'circuit_break') { notes.push(d.reason)
          globalThis.__bbCampFailUntil = Date.now() + 600000 // 回营熔断落campUnreachable10分钟, develop据此迁营/换任务不反复回旧营
          await sleep(1500) } // 熔断节流交develop, 不紧循环
        return d
      }
      if (!Array.isArray(globalThis.__bbPreyBlacklist)) globalThis.__bbPreyBlacklist = []
      globalThis.__bbPreyBlacklist = preyBlacklistPrune(globalThis.__bbPreyBlacklist)
      const preyBlacklist = { has: id => preyBlacklisted(globalThis.__bbPreyBlacklist, id),
        add: id => { globalThis.__bbPreyBlacklist = preyBlacklistAdd(globalThis.__bbPreyBlacklist, id) } } // 跨轮次拉黑3分钟
      while (gen === generation && Date.now() < deadline && (needWool ? !woolNow().ok : cookedNow() < targetCooked)) {
        if (++huntLoopIter > 60) { log('[hunt] 本轮循环60次熔断交develop回营取食/换任务, 不空转刷日志堵保活'); notes.push('hunt循环60次熔断'); await sleep(1500); break }
        await collectDueFurnace()
        await placeTorchIfDark(gen)
        const emergencyFood = bot.food <= 6 // 紧急食物最高优先: 附近有猎物先打猎, 怪不贴脸不逃跑打断采食
        { const rangedNow = Object.values(bot.entities || {}).filter(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24)
            .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))
          const rg = huntRangedGateDecision({ hp: bot.health, rangedDist: rangedNow.length ? rangedNow[0].position.distanceTo(pos()) : null, rangedCount: rangedNow.length })
          if (rg.abort) { log('[hunt] ' + rg.reason); recordRangedDanger(rangedNow[0]); markVisited(pos().x, pos().z); if (rangedNow[0]) markVisited(rangedNow[0].position.x, rangedNow[0].position.z); for (const sp of (loadMemory().preySpots || [])) if (Math.hypot(sp.x - pos().x, sp.z - pos().z) < 64) markVisited(sp.x, sp.z); await impl.flee({}, gen); return { ok: false, detail: `远程怪撤退保命, 熟食${cookedNow()}/${targetCooked}` } } } // 守猎区远程怪标记已搜20分钟不回同一目击点(04:35真机)
        { const nh8 = nearestHostile(24)
          const preyD8 = Math.min(999, ...Object.values(bot.entities || {}).filter(e => e && e.position && ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name) && !preyBlacklist.has(e.id)).map(e => e.position.distanceTo(pos())))
          const ca8 = huntChaseAbortDecision({ hp: bot.health, preyDist: preyD8,
            hostileDist: nh8 ? nh8.position.distanceTo(pos()) : null,
            rangedPresent: Object.values(bot.entities || {}).some(e => e && e.position && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position.distanceTo(pos()) <= 24),
            creeperNear: Object.values(bot.entities || {}).some(e => e && e.name === 'creeper' && e.position && e.position.distanceTo(pos()) <= 16) })
          if (bot.health <= 8 && nh8 && ca8.abort) { log('[hunt] 残血有怪先撤退保命, 不采食硬扛'); await impl.flee({}, gen); return { ok: false, detail: `残血撤退保命, 熟食${cookedNow()}/${targetCooked}` } } }
        const hostile = nearestHostile(16)
        if (hostile) {
          const hg = huntHostileGateDecision({ hp: bot.health, hostileName: hostile.name, hostileDist: hostile.position.distanceTo(pos()),
            hostileCount: Object.values(bot.entities || {}).filter(e => e && e.position && HOSTILES.has(e.name) && e.position.distanceTo(pos()) <= 16).length,
            hasWeapon: bot.inventory.items().some(i => /sword|axe/.test(i.name)),
            rangedPresent: Object.values(bot.entities || {}).some(e => e && e.position && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position.distanceTo(pos()) <= 24) })
          if (hg.abort) { log('[hunt] ' + hg.reason); await impl[hg.action]({}, gen); if (hg.action === 'flee') return { ok: false, detail: `近战怪撤退保命, 熟食${cookedNow()}/${targetCooked}` }; continue }
        }
        if (bot.food <= 12 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
        await cookRaw()
        if (!needWool && cookedNow() >= targetCooked) break
        if (needWool && woolNow().ok) break
        const wool = Math.max(0, ...aggregateItems(bot.inventory.items()).filter(i => /_wool$/.test(i.name)).map(i => i.count)) // 同色羊毛才做床, 灰2+白1不算够
        { // 记猎物目击点: 下次优先回有猎物平原, 不在营地山地无猎区漂移
          const seen = Object.values(bot.entities || {}).filter(e => e && e.position &&
            ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name) && e.position.distanceTo(pos()) < 56)
          if (seen.length && !Object.values(bot.entities || {}).some(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24) && Date.now() - (globalThis.__bbPreySpotAt || 0) > 60000) { // 远程怪守着的猎区不记目击点, 记了下轮又回送死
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
            e.position.distanceTo(pos()) < 56 && (e.position.distanceTo(pos()) <= 24 || relocateNow() || huntPreyAllowed(pos(), e.position, campPos,
              bot.food <= 6 ? 96 : (bot.health >= 16 && !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) ? 192 : 128))))
          .sort((x, y) => { const rank = n => wool < 3 && n === 'sheep' ? 0 : n === 'cow' ? 1 : n === 'pig' ? 2 : n === 'sheep' ? 3 : 4; return rank(x.name) - rank(y.name) || x.position.distanceTo(pos()) - y.position.distanceTo(pos()) })[0]
        if (prey) { huntAttempted = true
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
            const cur = bot.entities[prey.id]
            if (!cur || !cur.position) break
            const d = cur.position.distanceTo(pos())
            { const nh = nearestHostile(24)
              const ca = huntChaseAbortDecision({ hp: bot.health, preyDist: d,
                hostileDist: nh ? nh.position.distanceTo(pos()) : null,
                rangedPresent: Object.values(bot.entities || {}).some(e => e && e.position && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position.distanceTo(pos()) <= 24),
                creeperNear: Object.values(bot.entities || {}).some(e => e && e.name === 'creeper' && e.position && e.position.distanceTo(pos()) <= 16) })
              if (ca.abort) { preyBlacklist.add(prey.id); log('[hunt] ' + ca.reason + ', 猎物拉黑3分钟不0.5秒重选同一只循环'); break } }
            try { await bot.lookAt(cur.position.offset(0, 0.5, 0), true) } catch {}
            if (d > 2.8) {
              const go = await gotoNear(cur.position.x, cur.position.y, cur.position.z, 1, gen, 10000)
              if (!go.ok && cur.position.distanceTo(pos()) > 7) { preyBlacklist.add(prey.id); terrainFails++; terrainAvoid.push({ x: cur.position.x, z: cur.position.z }); markVisited(cur.position.x, cur.position.z); log(`[hunt] 猎物${prey.name}够不着拉黑换目标, 地形失败${terrainFails}次${terrainFails >= 2 ? '下一段换大方向避开这片地形' : ''}`); break }
            } else {
              const cr = await critAttack(cur, { knockOffLedge: false, crowded: false }) // 打猎求伤害跳劈, 不击退推远猎物(崖边保命仍击退)
              if (cr && (cr.move === 'retreat' || cr.circuitOpen)) { preyBlacklist.add(prey.id); log(`[hunt] combat熔断/不出手, 猎物${prey.name}拉黑3分钟跨轮次换目标不重选`); break }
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
        huntAttempted = true // 换源采食也是真搜食, 零到账才记零收获; 秒停不记
        if (!needWool && huntZeroStreakNow() >= 2 && await fishOnce()) continue // hunt两轮零收获换源: 先钓鱼不空猎(DeepSeek评审)
        if (!needWool && await foragePlants()) continue // 凑床不采树叶浆果, 只找羊
        // 农场: 收成熟作物补种+繁殖, 有收获就继续
        const farmR = needWool ? { ok: false, detail: '凑床跳过农场' } : await impl.farm({}, gen).catch(e => ({ ok: false, detail: e.message }))
        if (farmR.ok) { notes.push('农场:' + farmR.detail); await cookRaw(); continue }
        if (!needWool && await fishOnce()) continue
        // 零收获换源无收获仍步行搜索换区(18:05删提前退出: hunt秒失败循环不移动)
        // hunt拴绳: 紧急<=4段/营地96格, 非紧急<=8段/营地128格; 超限回营地或停搜索交主线,
        // 不清已搜记忆扩大搜索, 不越走越远(11:39搜索12/14段远离营地摔血教训)
        {
          const plan = huntEmergencyPlan({ food: bot.food, hp: bot.health, pos: pos(),
            camp: campPos, anchor, searchIdx, hasCoreKit,
            huntZeroStreak: huntZeroStreakNow(),
            ranged24: Object.values(bot.entities || {}).some(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24),
            timeOfDay: bot.time ? bot.time.timeOfDay : null,
            knownPreySpot: !!(loadMemory().preySpots || []).length,
            dangerGuarded: (loadMemory().preySpots || []).some(sp => dangerSpotNear(loadMemory().dangerSpots || [], sp.x, sp.z, 48, Date.now(), true)), // 已知目击点被危险区守着: 撤后也强制换方向
            chestFood: campChestFoodOf(loadMemory(), pos()).chestFood,
            isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) })
          if (plan.action !== 'search') {
            log(`[hunt] ${plan.reason} 熟食${cookedNow()}/${targetCooked} 血${Math.round(bot.health)} 饥饿${bot.food}`)
            notes.push(plan.reason)
            if (plan.action === 'return_camp' && campPos) {
              const rd = await returnCampStep(`${plan.reason}, 步行回营地找食/取箱`)
              // 到营/熔断结束本轮hunt交develop取箱; 绕行/真进展保持上限状态继续回营不恢复外搜
              if (rd.act === 'arrived' || rd.act === 'circuit_break') break
              searchIdx = plan.maxSegments
              continue
            }
            break // stop_search: 交主线决策, 不原地等死也不扩大搜索
          }
          searchIdx++
          const emergency = bot.food <= 6
          const maxStep = emergency ? 24 : 32
          // 回营地优先: 紧急且离营地>24先朝营地搜, 营地方向走不到2次才在拴绳内换区域
          if (campPos && huntReturnCampFirstDecision({ emergency, returnStuck,
              campDist: Math.hypot(campPos.x - pos().x, campPos.z - pos().z),
              campFood: campChestFoodOf(loadMemory(), pos()).campFood }).returnFirst) {
            notes.push(`饥饿紧急步行回营地方向找食物第${searchIdx}/${plan.maxSegments}段`)
            const rd = await returnCampStep(`饥饿${bot.food}紧急附近无食物, 步行回营地方向找食物第${searchIdx}/${plan.maxSegments}段`)
            if (rd.act === 'arrived' || rd.act === 'circuit_break') break
            continue
          }
          if (await collectDueFurnace()) continue
          const spot = !emergency ? huntPreySpotPick(loadMemory().preySpots || [], pos(), campPos, visited, Date.now(), { maxCampDist: plan.maxCampDist, dangerSpots: loadMemory().dangerSpots || [], dangerActive: dangerActiveDecision({ huntZeroStreak: huntZeroStreakNow(), timeOfDay: bot.time ? bot.time.timeOfDay : null, hostileNear: !!nearestHostile(24), rangedNear: Object.values(bot.entities || {}).some(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24) }), huntZeroStreak: huntZeroStreakNow(), maxSpotDist: plan.explore && plan.explore.explore ? plan.maxCampDist : bot.food <= 12 ? 64 : bot.food < 18 ? 96 : 192 }) : null // 饥饿<18不追180格旧猎区烧粮
          if (spot) {
            notes.push('回已知猎区')
            await walkSearch(spot.x, spot.z,
              `回已知猎物目击点${spot.x},${spot.z}(曾见${spot.count || 1}只)打猎烤肉凑羊毛, 不在无猎区漂移`, maxStep)
            continue
          }
          const waterRatioAt = (cx, cz) => { // Q4候选点9x9采样水面占比
            let water = 0, total = 0
            for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) {
              total++
              for (let dy = -2; dy <= 1; dy++) {
                const b = bot.blockAt(new Vec3(Math.floor(cx) + dx, Math.floor(pos().y) + dy, Math.floor(cz) + dz))
                if (b && b.name === 'water') { water++; break }
              }
            }
            return total ? water / total : 0
          }
          const pick = huntSearchPick(
            huntSearchCandidates(plan.explore && plan.explore.explore && campPos && !plan.relocate ? campPos : pos(),
              plan.explore && !plan.relocate ? plan.explore.radii : undefined).map(c => ({ ...c, waterRatio: waterRatioAt(c.x, c.z) })),
            pos(), visited, Date.now(),
            { camp: plan.relocate ? null : campPos, maxCampDist: plan.maxCampDist, anchor, maxAnchorDist: plan.maxCampDist,
              explore: !!(plan.explore && plan.explore.explore && !plan.relocate), terrainFails, avoid: terrainAvoid, huntZeroStreak: huntZeroStreakNow(), dangerSpots: loadMemory().dangerSpots || [], dangerActive: dangerActiveDecision({ huntZeroStreak: huntZeroStreakNow(), timeOfDay: bot.time ? bot.time.timeOfDay : null, hostileNear: !!nearestHostile(24), rangedNear: Object.values(bot.entities || {}).some(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24) }) })
          if (!pick) {
            log(`[hunt] 拴绳${plan.maxCampDist}格内未搜区域已走完, ${plan.relocate ? '旧营空箱就地交主线换新锚' : campPos ? '回营地' : '停搜索交主线'}, 不清记忆扩大搜索`)
            notes.push(plan.relocate ? '就地迁搜区域搜完交主线换新锚, 不回空箱旧营' : '拴绳内搜完回营地/停搜索')
            if (!plan.relocate && campPos && Math.hypot(campPos.x - pos().x, campPos.z - pos().z) > 24) {
              await returnCampStep('拴绳内搜完, 步行回营地找食/取箱')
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
      if (killed > 0 || foraged > 0 || cooked > cookedStart) setHuntZeroStreak(0) // 存量熟食>0不清零(10:30零收获被存量/回营清掉换区不触发)
      else if (gen === generation && huntAttempted) setHuntZeroStreak(huntZeroStreakNow() + 1) // 真搜真追零到账才记; 拴绳秒停/被保命打断不记
      if (needWool) { const w = woolNow(); return { ok: w.ok,
        detail: `凑床羊毛 ${w.name || '无'}x${w.count}/3${w.ok ? ' 同色够了回营地做床' : ` 还差${w.need}个同色羊毛`} 打羊${killed}只 饥饿${bot.food} 血量${Math.round(bot.health)}` } }
      return { ok: cooked >= targetCooked,
        detail: `采食储备 熟食${cooked}/${targetCooked} ${huntAttempted || killed ? `打猎${killed}只` : '未实际搜猎(拴绳/段数/门禁秒停)'} 采植物${foraged}次 饥饿${bot.food} 血量${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}${notes.length ? '; ' + notes.slice(-5).join('; ') : ''}` }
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
        const busyDec = furnaceBusyDecision(win.inputItem && win.inputItem(), win.outputItem && win.outputItem(), inputName)
        if (busyDec.busy) {
          let took = 0
          if (busyDec.takeOutput) { try { const t = await win.takeOutput(); took = t ? t.count : 0 } catch {} }
          const inpNow = win.inputItem && win.inputItem()
          if (inpNow && inpNow.count > 0) { const memB = loadMemory(); const existB = (memB.furnaces || []).some(f => Math.abs(f.x - furnaceBlock.position.x) < 1 && Math.abs(f.z - furnaceBlock.position.z) < 1); if (!existB) { upsertFurnace(memB, furnaceRecord(furnaceBlock.position, inpNow.name, inpNow.count, Date.now(), !!placedFurnaceSpot)); saveMemory(memB) } } // 已有记录不重置readyAt, 否则炉子永远不到时(09:07 noop循环)
          if (busyDec.takeOutput && !(inpNow && inpNow.count > 0)) {
            log(`[smelt] 熔炉满先取输出${took}个, 输入格已空同炉继续烤${inputName}不合第二台`)
          } else {
            await closeChestWindow(win); win = null
            return { ok: true, verdict: 'noop', detail: busyDec.reason + (took ? `, 已取成品${took}个` : ', 到时collect_furnace取') }
          }
        }
        const inputType = bot.registry.itemsByName[inputName].id
        try { await win.putInput(inputType, null, count) } catch (e) {
          if (!/full/i.test(e.message || '')) throw e
          const t = await win.takeOutput().catch(() => null) // destination full先取输出再塞, 不连败不合第二台
          log(`[smelt] destination full先取输出${t ? t.count : 0}个再重试放${inputName}`)
          await win.putInput(inputType, null, count)
        }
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
    async build_blueprint (a, gen) {
      // 内置蓝图库: 材料预览->缺料先收集->逐层建造->实查验收; 大工程/固定家须确认
      const list = blueprints.loadBlueprints()
      const bp = list.find(b => b.id === (a && a.id)) || list[0]
      const mem0 = loadMemory()
      if (bp.id === 'cabin' && homeStatus(mem0).hasHome) return { ok: false, detail: '已有家不建第二个小屋' }
      if (['cabin','mob_tower_core','iron_farm_core'].includes(bp.id) && !(a && a.confirmedByUser))
        return { ok: false, detail: `${bp.name}须玩家确认选址再建, 材料清单:${JSON.stringify(blueprints.blueprintMaterials(bp))}` }
      const invMap = () => mergeEquippedIntoMap(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])), bot.inventory.slots)
      let missing = blueprints.blueprintMissing(bp, invMap())
      const notes = [`蓝图${bp.name} ${bp.size.width}x${bp.size.depth}x${bp.size.height} 材料${JSON.stringify(blueprints.blueprintMaterials(bp))}`]
      // 缺料先收集可收集项: 原木/圆石/木板合成, 其余如实报缺不半成品乱建
      for (let round = 0; round < 2 && missing.length && gen === generation; round++) {
        const m = missing[0]
        if (/_log$/.test(m.name)) { const r = await impl.collect({ block: 'oak_log', count: m.missing }, gen); notes.push('收集原木:' + r.detail) }
        else if (m.name === 'cobblestone') { const r = await impl.collect({ block: 'stone', count: m.missing }, gen); notes.push('收集圆石:' + r.detail) }
        else if (/_planks$/.test(m.name)) {
          const log = bot.inventory.items().find(i => /(_log|_wood)$/.test(i.name))
          if (log) { const r = await impl.craft({ item: log.name.replace(/(_log|_wood)$/, '_planks'), count: m.missing }, gen); notes.push('合木板:' + r.detail) }
          else { const r = await impl.collect({ block: 'oak_log', count: Math.ceil(m.missing / 4) }, gen); notes.push('砍树补木板:' + r.detail) }
        } else break
        missing = blueprints.blueprintMissing(bp, invMap())
      }
      if (missing.length) notes.push(`边收集边建: 先建手头材料部分, 还缺${missing.map(m => m.name + '缺' + m.missing).join(',')}后续补`)
      const origin = pos().floored().offset(-Math.floor(bp.size.width / 2), 0, -Math.floor(bp.size.depth / 2))
      const steps = blueprints.blueprintPlan(bp, origin)
      let placed = 0; let existing = 0
      for (const st of steps) {
        if (gen !== generation) break
        const target = new Vec3(st.x, st.y, st.z)
        const cur = bot.blockAt(target)
        if (cur && cur.name !== 'air') { placed++; existing++; continue }
        if (target.distanceTo(pos()) > 4) await gotoNear(st.x, st.y, st.z, 3, gen, 30000)
        const item = bot.inventory.items().find(i => i.name === st.name) ||
          bot.inventory.items().find(i => blueprints.countFor({ [i.name]: 1 }, st.name) > 0)
        if (!item) continue
        const r = await placeBlockAt(target, item.name, 'blueprint')
        if (r.ok) placed++
      }
      const ratio = steps.length ? placed / steps.length : 0
      const mem = loadMemory(); if (!Array.isArray(mem.blueprintsBuilt)) mem.blueprintsBuilt = []
      mem.blueprintsBuilt.push({ id: bp.id, at: new Date().toISOString(), placed, total: steps.length, ratio })
      saveMemory(mem)
      return { ok: ratio >= 0.9, verdict: ratio >= 0.9 ? 'success' : placed ? 'partial' : 'fail',
        detail: notes.join('; ') + `; 逐层建造实查${placed}/${steps.length}(${(ratio * 100).toFixed(0)}% 已有${existing})` + (bp.requiresManual.length ? `; 还需玩家配合:${bp.requiresManual.join(',')}` : '') }
    },
    async camp (a, gen) {
      // 安全营地: 标记生存基地+围墙+火把+分类箱存物+床; 夜里回营地睡觉
      // 已有生存基地就回原地维护, 不到处新建营地(死亡循环/多营地教训)
      const existing = campPlaceOf(loadMemory())
      const campYDiff = existing && existing.y != null ? Math.abs(existing.y - pos().y) : 0
      if (existing && (Math.hypot(existing.x - pos().x, existing.z - pos().z) > 6 || campYDiff > 2)) {
        // 高差也算没到营地(14:41崖下水平8格高差5格假装到营地平整): 精确Y寻路, 脱困垫块上坡
        const back = existing.y != null ? await gotoNear(existing.x, existing.y, existing.z, 2, gen, 180000) : await gotoNearXZ(existing.x, existing.z, 2, gen, 180000)
        const stillY = existing.y != null ? Math.abs(existing.y - pos().y) : 0
        if (!back.ok && (Math.hypot(existing.x - pos().x, existing.z - pos().z) > 12 || stillY > 2)) return { ok: false, detail: `回已有生存基地失败(高差${Math.round(stillY)}格): ${back.detail}, 不在崖下假装营地平整, 不另建营地` }
      }
      // 乱搭清理只在已到营地、白天、血粮够时做, 黄昏回营路上不挖树耽误保命(13:55实证)
      try { const tod = bot.time ? bot.time.timeOfDay : 0
        if (tod < 11000 && bot.health > 12 && bot.food > 12) await cleanupScaffold(gen, { radius: 24 }) } catch {}
      const base = existing ? new Vec3(existing.x, existing.y == null ? Math.floor(pos().y) : existing.y, existing.z) : pos().floored()
      const notes = []
      // 到营地饥饿没食物先取箱/开没标记箱找食吃回血, 不修围墙饿着来回hunt(14:29真机营地-hunt循环饥饿10->8)
      if (bot.food < 14 && !bot.inventory.items().some(i => FOODS.includes(i.name))) {
        for (const fn of ['bread', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'baked_potato', 'apple', 'sweet_berries']) {
          const r = await impl.retrieve({ item: fn, count: 8, anyCookedFood: /^(cooked_|bread$|baked_potato$)/.test(fn) }, gen).catch(() => null)
          if (r && r.ok) { notes.push('营地取箱食物:' + r.detail); break }
        }
        if (!bot.inventory.items().some(i => FOODS.includes(i.name))) {
          const rc = await impl.inspect_chest({}, gen).catch(e => ({ detail: e.message }))
          notes.push('营地开箱找食:' + rc.detail)
        }
        if (bot.inventory.items().some(i => FOODS.includes(i.name))) {
          const er = await impl.eat({}, gen).catch(e => ({ detail: e.message }))
          notes.push('营地吃东西回血:' + er.detail)
        }
      }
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
      const invAggCamp = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      const campMat = campMaterialPick(invAggCamp)
      notes.push(`营地统一材质${campMat.name}x${campMat.count}, 不木板圆石泥土乱拼`)
      let dugFlat = 0; let filledFlat = 0; let cleanedPads = 0
      for (let dx = -3; dx <= 3 && gen === generation; dx++) for (let dz = -3; dz <= 3 && gen === generation; dz++) {
        const colX = base.x + dx; const colZ = base.z + dz
        if (Math.hypot(colX - pos().x, colZ - pos().z) > 4) await gotoNearXZ(colX, colZ, 2, gen, 30000)
        for (let dy = 2; dy >= 0; dy--) {
          const target = base.offset(dx, dy, dz)
          const ex = bot.blockAt(target)
          if (!ex || /^(air|cave_air|short_grass|tall_grass|fern|snow)$/.test(ex.name) || CAMP_KEEP_RE.test(ex.name)) continue
          const strayPad = /^(dirt|cobblestone|grass_block)$/.test(ex.name) || /_planks$/.test(ex.name)
          if (!isNaturalDigBlock(ex.name) && !/_leaves$/.test(ex.name) && !strayPad) continue // 人造/玩家方块不拆; 营地内乱垫块清理
          if (strayPad && Math.abs(dx) < 3 && Math.abs(dz) < 3) cleanedPads++
          if (target.x === Math.floor(pos().x) && target.z === Math.floor(pos().z)) continue
          try { await digTimeout(ex, 'camp_flatten'); dugFlat++ } catch {}
        }
        const below = bot.blockAt(base.offset(dx, -1, dz))
        if (!below || /^(air|cave_air|water|lava)$/.test(below.name)) {
          const mat = bot.inventory.items().find(i => i.name === campMat.name)
          if (mat) { const r = await placeBlockAt(base.offset(dx, -1, dz), mat.name, 'camp'); if (r.ok) filledFlat++ }
        }
      }
      notes.push(`地形平整挖${dugFlat}填${filledFlat}清理乱垫块${cleanedPads}`)
      // 围墙一圈2高(留门洞), 平整地面上放, 只用统一材质不乱拼
      let wall = 0
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        if (Math.abs(dx) !== 3 && Math.abs(dz) !== 3) continue
        if (dx === 0 && dz === 3) continue // 门洞
        for (let dy = 0; dy < 2; dy++) {
          const target = base.offset(dx, dy, dz)
          const ex = bot.blockAt(target)
          if (ex && ex.name !== 'air') continue
          const mat = bot.inventory.items().find(i => i.name === campMat.name)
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
          hasCoreKit: bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name) || ['bow','crossbow','trident'].includes(i.name)) })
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
        // 合床统一口径: 同种木板3+没台再4, 混色总量够不算够, 材料不够不反复合床失败
        let bpCamp = bedCraftPlan(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])),
          { tableNear: !!bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 32 }) })
        if (bpCamp.action === 'craft_planks') { await impl.craft({ item: bpCamp.planksItem, count: 4 }, gen)
          bpCamp = bedCraftPlan(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])),
            { tableNear: !!bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 32 }) }) }
        if (bpCamp.action === 'craft_bed') { const r = await impl.craft({ item: bpCamp.item, count: 1 }, gen); notes.push('床:' + r.detail) }
        else notes.push('床材料不够先补: ' + bpCamp.reason)
      }
      bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
      if (!campBedBlock && bedItem && !(bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500)) {
        // 白天把床真正放进营地记坐标, 不带在身上走人后营地又没床
        for (const [dx, dz] of [[2, -2], [-2, -2], [2, 2], [-2, 2], [2, 0], [-2, 0], [0, -2]]) { // 靠边成排不放中间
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
      const floorNames = []; const wallNames = []; const functionalPositions = []; const torchPositions = []; let strayPads = 0
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        const belowB = bot.blockAt(base.offset(dx, -1, dz)); if (belowB) floorNames.push(belowB.name)
        for (let dy = 0; dy < 2; dy++) {
          const b = bot.blockAt(base.offset(dx, dy, dz)); if (!b || b.name === 'air') continue
          if (Math.abs(dx) === 3 || Math.abs(dz) === 3) wallNames.push(b.name)
          else if (CAMP_KEEP_RE.test(b.name)) {
            if (/torch$/.test(b.name)) torchPositions.push({ dx, dz })
            else functionalPositions.push({ dx, dz, name: b.name })
          } else if (/^(dirt|cobblestone|grass_block)$/.test(b.name) || /_planks$/.test(b.name)) strayPads++
        }
      }
      const aesthetic = campAestheticDecision({ floorNames, wallNames, functionalPositions, torchPositions, strayPads })
      notes.push(aesthetic.reason)
      const verdict = campBuiltDecision({ flatColumns, perimeter, chestNear, bedOk, aesthetic })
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
      let retrieveFail = globalThis.__bbRetrieveFail || null; let storeSurplusFailAt = 0 // 取箱失败冷却跨develop轮次(血<=6每轮break清本地变量致同一够不着箱反复派死循环, 03:14真机)
      let huntZeroStreak = huntZeroStreakNow(); let stoneFailStreak = 0 // 本地计数接续持久计数(2026-12-21: 每轮develop清零致远程怪撤退永远第1轮); hunt零收获换挖石/挖石连败换回找食, 两边都不死循环
      let zeroPrev = globalThis.__bbZeroPrev || null; let zeroCircuit = false // 零进展熔断跨develop轮次, 同上每轮清零永远第1次不熔断
      const invMap = () => mergeEquippedIntoMap(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])), bot.inventory.slots)
      while (gen === generation && Date.now() - t0 < minutes * 60000) {
        const plan = developPlan({
          inventory: invMap(), hp: bot.health, food: bot.food, target, y: pos().y,
          isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : false,
          hostileNear: !!nearestHostile(14), hostile16: !!nearestHostile(16), ranged24: Object.values(bot.entities || {}).some(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24), // 名实一致24格: 32格触发flee又说24内没怪原地站稳死循环(22:16真机55连flee零进展), 26格外正常发育怪进24再撤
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
          emptySlots: typeof bot.inventory.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 99, freeSlots: freeSlots(), pickDurabilityPct: pickDurabilityPct(),
          valuable: Object.entries(invMap()).filter(([n]) => /^(diamond|netherite_ingot|emerald|ancient_debris)$/.test(n)).reduce((x, [, c]) => x + c, 0),
          goHomeFail: loadMemory().goHomeFail,
          hasCamp: hasCampPlace(loadMemory()),
          campBuilt: campBuiltOf(loadMemory()),
          campBedKnown: !!campBedOf(loadMemory()), bedKnown: (() => { const m = loadMemory(); return !!(m.wildBed || (m.places || []).some(p => p && p.category === 'bed')) })(), playersOnline: Object.keys(bot.players || {}).some(n => n !== bot.username), sleepCooldown: Date.now() - (globalThis.__bbSleepAttemptAt || 0) < 600000 || Date.now() < (globalThis.__bbSleepFailUntil || 0),
          campDist: (() => { const c = storeAnchorOf(loadMemory()); return c ? Math.hypot(c.x - pos().x, c.z - pos().z) : 999 })(),
          furnaceDue: furnaceDue(loadMemory(), Date.now(), pos()),
          furnaceBusy: (() => { const fs = (loadMemory().furnaces || []).filter(f => f && Math.hypot(f.x - pos().x, f.z - pos().z) <= 48); return fs.length ? fs.sort((a, b) => Math.hypot(a.x - pos().x, a.z - pos().z) - Math.hypot(b.x - pos().x, b.z - pos().z))[0] : null })(),
          furnaceDist: (() => { const f = furnaceDue(loadMemory(), Date.now(), pos()); return f ? Math.hypot(f.x - pos().x, f.z - pos().z) : null })(),
          chestKnown: chestSummary().some(c => Math.hypot(c.x - pos().x, c.z - pos().z) <= 64), // 远处旧箱不算有箱, 就地建安全箱
          chestFood: campChestFoodOf(loadMemory(), pos()).chestFood,
          chestFoodDist: campChestFoodOf(loadMemory(), pos()).chestFoodDist,
          bedsideChest: campChestFoodOf(loadMemory(), pos()).bedsideChest,
          // 箱内全部材料汇总: 主线先取用已收集材料转成品, 不重复收集
          chestItems: chestItemsForPlan(bedsideChestList(loadMemory()).chests, pos(), campBedOf(loadMemory())),
          retrieveFail, storeSurplusFailAt, campUnreachable: Date.now() < (globalThis.__bbCampFailUntil || 0), huntZeroStreak: Math.max(huntZeroStreak, huntZeroStreakNow()), now: Date.now(), thresholds: refreshAdaptive('develop读教训'),
          campUnsafeUntil: (loadMemory().deathStreak || {}).campUnsafeUntil || 0,
          deathStreak: (loadMemory().deathStreak || {}).count || 0,
          hostileDist: nearestHostile(32) ? nearestHostile(32).position.distanceTo(pos()) : null,
          justRespawned: Date.now() - (globalThis.__bbLastDeathAt || 0) < 180000,
          hasWeapon: bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name)),
          dangerNear: dangerSpotNear(loadMemory().dangerSpots || [], pos().x, pos().z, 24, Date.now(), true),
          surfaceIronNear: (() => { // Q3露头铁: 24格内有铁矿且邻空气暴露, 不深挖
            const spots = bot.findBlocks({ matching: b => b && /^(iron_ore|deepslate_iron_ore)$/.test(b.name || ''), maxDistance: 24, count: 8 })
            return spots.some(p2 => [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(([dx,dy,dz]) => {
              const nb = bot.blockAt(p2.offset(dx, dy, dz)); return nb && /^(air|cave_air)$/.test(nb.name || '') }))
          })(),
          relocateCamp: (() => { // Q1迁营判定: 猎区旁三信号齐才立新床
            const memR = loadMemory(); const oldBed = campBedOf(memR)
            if (!oldBed) return false
            const anchorR = storeAnchorOf(memR)
            const forceR = campUnreachableRelocateDecision({
              campUnreachable: Date.now() < (globalThis.__bbCampFailUntil || 0),
              campDist: anchorR ? Math.hypot(anchorR.x - pos().x, anchorR.z - pos().z) : null,
              isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000),
              hostileDist: nearestHostile(32) ? nearestHostile(32).position.distanceTo(pos()) : null })
            if (forceR.relocate) {
              if (Date.now() - (globalThis.__bbRelocateLogAt || 0) > 60000) {
                globalThis.__bbRelocateLogAt = Date.now(); log('[relocate] ' + forceR.reason) }
              return true }
            const spots = (memR.preySpots || []).filter(sp => sp && Date.now() - (sp.at || 0) < 7200000)
            if (!spots.length) return false
            const spot = spots.sort((x, y) => Math.hypot(x.x - pos().x, x.z - pos().z) - Math.hypot(y.x - pos().x, y.z - pos().z))[0]
            const here = bot.blockAt(pos().floored())
            const flatPts = [[4,0],[-4,0],[0,4],[0,-4]].filter(([dx,dz]) => {
              for (let dy = 2; dy >= -2; dy--) { const b = bot.blockAt(pos().floored().offset(dx, dy - 1, dz))
                if (b && b.boundingBox === 'block') return Math.abs(dy) <= 2 } return false }).length
            const dec = relocateCampDecision({ oldBedKnown: true,
              oldBedDistToHunt: Math.hypot(oldBed.x - spot.x, oldBed.z - spot.z),
              huntDist: Math.hypot(spot.x - pos().x, spot.z - pos().z),
              isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000),
              hostileDist: nearestHostile(32) ? nearestHostile(32).position.distanceTo(pos()) : null,
              signals: {
                open: !!(here && here.skyLight >= 14) && !!bot.findBlock({ matching: b => b && b.name === 'grass_block', maxDistance: 16 }),
                prey: Object.values(bot.entities || {}).some(e => e && e.position &&
                  ['pig','cow','sheep','chicken','rabbit'].includes(e.name) && e.position.distanceTo(pos()) <= 32),
                flat: flatPts >= 3 } })
            if (dec.relocate && Date.now() - (globalThis.__bbRelocateLogAt || 0) > 60000) {
              globalThis.__bbRelocateLogAt = Date.now(); log('[relocate] ' + dec.reason)
            }
            return dec.relocate
          })()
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
        if (dd) {
          const ddDist = Math.hypot(dd.x - pos().x, dd.z - pos().z)
          const ddGate = deathDropRecoverDecision({ dist: ddDist, hp: bot.health,
            hasWeapon: bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name)),
            isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000),
            hostileNearDrop: Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position && Math.hypot(e.position.x - dd.x, e.position.z - dd.z) < 24),
            rangedNearDrop: Object.values(bot.entities || {}).some(e => e && /^(skeleton|stray|pillager)$/.test(e.name || '') && e.position && Math.hypot(e.position.x - dd.x, e.position.z - dd.z) < 24),
            dangerNearDrop: dangerSpotNear(loadMemory().dangerSpots || [], dd.x, dd.z, 24, Date.now(), true) })
          if (!ddGate.recover && ddGate.abandon) {
            const mem0 = loadMemory(); mem0.deathDrop = null; saveMemory(mem0)
            log('[death-drop] ' + ddGate.reason); dd = null
          } else if (!ddGate.recover) {
            const mem2 = loadMemory(); if (mem2.deathDrop) { mem2.deathDrop.lastTryAt = Date.now(); saveMemory(mem2) }
            log('[death-drop] ' + ddGate.reason + ', 先主线发育'); dd = null
          }
        }
        const campUnsafeNow = ((loadMemory().deathStreak || {}).campUnsafeUntil || 0) > Date.now()
        if (dd && campUnsafeNow && bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) {
          log('[respawn-safe] 重生点不安全夜里不回去捡掉落送死, 先保命躲到天亮')
        } else if (dd && Date.now() - dd.at < 270000 && bot.health > 6 && !(dd.lastTryAt && Date.now() - dd.lastTryAt < 30000)) {
          const dist = Math.hypot(dd.x - pos().x, dd.z - pos().z)
          const nightNow = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
          if ((nightNow && dist > 8) || (dist > 32 && bot.food <= 14)) {
            // 夜里/饥饿低远掉落不耗粮送死(11:48距68格夜里反复去捡, 饥饿20->17): 记录保留, 先食物/主线
            const mem2 = loadMemory(); if (mem2.deathDrop) { mem2.deathDrop.lastTryAt = Date.now(); saveMemory(mem2) }
            log(`[death-drop] 掉落距${Math.round(dist)}格且${nightNow ? '夜里' : ''}饥饿${bot.food}, 先食物优先不远捡耗粮`)
          } else
          if (dist > 3 && dist <= 64) {
            const armedAtDrop = Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position &&
              e.heldItem && armedHeldItem(e.heldItem.name) &&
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
        // 自有床禁回收(DeepSeek 2026-12-19): 旧wildBed记录若是自有床, 转记campBed不清床
        if (loadMemory().wildBed && !campBedOf(loadMemory())) {
          const wb = loadMemory().wildBed; const memB = loadMemory()
          recordCampBed(memB, wb, 'white_bed'); memB.wildBed = null; saveMemory(memB)
          log('[bed] 旧野床记录转campBed禁回收')
        }
        if (globalThis.__bbZeroCooldown && globalThis.__bbZeroCooldown.until > Date.now() &&
            zeroProgressKey(plan) === globalThis.__bbZeroCooldown.key && !['flee', 'eat', 'hide', 'respawn_safe', 'store_food'].includes(plan.action)) { // store_food保命底座不改砍树循环, 槽位清格后立刻重试存
          const repl = zeroCooldownReplacement(plan, invMap(), !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000), { food: bot.food, hp: bot.health })
          log(`[zero-progress] ${plan.action}熔断冷却中, 本轮改${repl.action}换候选不空转`)
          plan.action = repl.action; plan.count = repl.count; plan.reason = repl.reason
        }
        currentPlan = { action: plan.action, item: plan.item || null, reason: plan.reason, at: Date.now() }
        const stPreyChase = Object.values(bot.entities || {}).some(e => e && e.position && ['pig','cow','sheep','chicken','rabbit'].includes(e.name) && e.position.distanceTo(pos()) <= 32) // Q7追猎判定
        const snapBefore = { inv: invMap(), invTotal: Object.values(invMap()).reduce((x, v) => x + v, 0), hp: Math.round(bot.health), food: bot.food, x: pos().x, z: pos().z }
        await placeTorchIfDark(gen)
        const chestFoodNow = campChestFoodOf(loadMemory(), pos()).campFood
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
            const oreGate = orePreemptDecision({ ore, hp: bot.health,
              rawFood: ['beef','porkchop','chicken','mutton','rabbit','cod','salmon','potato'].reduce((n, r) => n + invCount(r), 0),
              cooked: cookedFoodCount(invMap()) })
            if (!oreGate.preempt) { if (globalThis.__bbOreGateLog !== oreGate.reason) { globalThis.__bbOreGateLog = oreGate.reason; log('[develop] 露头矿不劫持: ' + oreGate.reason) } continue }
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
          const dropsNow = [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => { let d = 0; while (d < 8) { const b = bot.blockAt(pos().offset(dx, -1 - d, dz)); if (b && b.boundingBox === 'block') break; d++ } return d })
          const feetBlkDev = bot.blockAt(pos().floored()); const headBlkDev = bot.blockAt(pos().floored().offset(0, 1, 0))
          const belowBlkDev = bot.blockAt(pos().floored().offset(0, -1, 0)); const inWaterDev = inWaterDecision(feetBlkDev && feetBlkDev.name, headBlkDev && headBlkDev.name, belowBlkDev && belowBlkDev.name)
          if (inWaterDev && !['hide','respawn_safe','flee'].includes(plan.action)) {
            log('[develop] 已在水里先真上岸干地再发育, 不误判柱顶descend回水里氧气循环')
            const shoreR = await moveToShore(gen).catch(e => ({ ok: false, detail: e.message }))
            log('[develop] 上岸结果: ' + shoreR.detail)
            // 上岸只是保命前置, 不是原计划(sleep/camp等)完成: 记失败触发
            // sleep失败冷却就地躲藏, 不记成功后下一轮又派隔水远目标跳回水里
            r = { ok: false, detail: `已上岸干地(${shoreR.detail}), 原计划${plan.action}未执行, 就地重决策不立刻回水` }
          } else if (pillarTopDecision(dropsNow).pillar && !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) && !['hide','respawn_safe','flee'].includes(plan.action)) {
            log('[develop] 白天站在高柱上先受控下降再发育, 不在柱顶 hunt/collect 卡死')
            r = await impl.descend({}, gen).catch(e => ({ ok: false, detail: e.message }))
            log('[develop] 下降结果: ' + r.detail)
          } else if (plan.action === 'respawn_safe') {
            // 远离危险点+垫高/躲藏等天亮: 怪近先flee(方向避开危险点), 没怪也离营地32格外等, 有方块垫3格防僵尸
            const danger = loadMemory().respawnDanger || {}
            if (nearestHostile(16) && bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) {
              // 21:52真机空背包夜里骷髅守重生连死: flee躲掩体被箭穿, 正常玩家空手下洞封顶, 失败再逃
              r = await impl.burrow({ emergency: true }, gen).catch(e => ({ ok: false, detail: e.message }))
              log('[respawn-safe] 夜里怪近先地洞封顶: ' + r.detail)
              if (!r.ok) { // 挖洞挖到的土够垫块先垫高, 不在骷髅射程里裸跑挨箭(05:17血20->2)
                const padsFb = bot.inventory.items().filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
                if (padsFb >= 3 && !nearestHostile(4)) { const pr = await impl.pillar({ height: 3 }, gen).catch(e => ({ ok: false, detail: e.message })); log('[respawn-safe] 挖洞未封顶改垫高: ' + pr.detail); r = pr.ok ? { ok: true, detail: '挖洞未封顶改垫高3格庇护 ' + pr.detail } : await impl.flee({}, gen) }
                else r = await impl.flee({}, gen)
              }
            } else if (nearestHostile(16)) r = await impl.flee({}, gen)
            else if (danger.x != null && Math.hypot(danger.x - pos().x, danger.z - pos().z) < 32) {
              const ang = Math.atan2(pos().z - danger.z, pos().x - danger.x)
              const tx = Math.round(pos().x + Math.cos(ang) * 24), tz = Math.round(pos().z + Math.sin(ang) * 24)
              log(`[respawn-safe] 远离危险点${danger.x},${danger.z} -> ${tx},${tz}`)
              const go = await gotoNearXZ(tx, tz, 3, gen, 30000)
              r = { ok: go.ok, detail: `远离不安全重生点到${Math.round(pos().x)},${Math.round(pos().z)} ${go.detail || ''}` }
            } else {
              const pads = bot.inventory.items().filter(i => /^(dirt|grass_block|netherrack|gravel|sand)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
              const shelterMark = globalThis.__bbRespawnShelter || {}
              const nearMark = Math.hypot((shelterMark.x || 0) - pos().x, (shelterMark.z || 0) - pos().z) < 8 && Date.now() - (shelterMark.at || 0) < 10 * 60 * 1000
              const isNightNow = !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000)
              const shelterDec = respawnShelterDecision({ isNight: isNightNow, pads,
                alreadyPillared: nearMark && shelterMark.kind === 'pillar',
                alreadyBurrowed: nearMark && shelterMark.kind === 'burrow' })
              log('[respawn-safe] ' + shelterDec.reason)
              if (shelterDec.act === 'pillar') {
                const pr = await impl.pillar({ height: 3 }, gen)
                if (pr.ok) { globalThis.__bbRespawnShelter = { x: Math.round(pos().x), z: Math.round(pos().z), at: Date.now(), kind: 'pillar' }; globalThis.__bbNightShelter = globalThis.__bbRespawnShelter }
                log('[respawn-safe] 垫高3格防僵尸等天亮: ' + pr.detail)
                if (!pr.ok) { const br = await impl.burrow({ emergency: true }, gen).catch(e => ({ ok: false, detail: e.message })); log('[respawn-safe] 垫高失败换挖洞: ' + br.detail); if (br.ok) globalThis.__bbRespawnShelter = { x: Math.round(pos().x), z: Math.round(pos().z), at: Date.now(), kind: 'burrow' }; else r = await impl.flee({}, gen) }
              } else if (shelterDec.act === 'burrow') {
                const br = await impl.burrow({ emergency: true }, gen).catch(e => ({ ok: false, detail: e.message }))
                log('[respawn-safe] 没垫块挖洞封顶: ' + br.detail)
                if (br.ok) globalThis.__bbRespawnShelter = { x: Math.round(pos().x), z: Math.round(pos().z), at: Date.now(), kind: 'burrow' }
                else { // 挖洞挖到的土够垫块先垫高, 不裸跑挨箭(05:17血20->2)
                  const padsFb = bot.inventory.items().filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
                  if (padsFb >= 3 && !nearestHostile(4)) { const pr = await impl.pillar({ height: 3 }, gen).catch(e => ({ ok: false, detail: e.message })); log('[respawn-safe] 挖洞未封顶改垫高: ' + pr.detail); if (pr.ok) { globalThis.__bbRespawnShelter = { x: Math.round(pos().x), z: Math.round(pos().z), at: Date.now(), kind: 'pillar' }; globalThis.__bbNightShelter = globalThis.__bbRespawnShelter } else r = await impl.flee({}, gen) }
                  else r = await impl.flee({}, gen)
                }
              }
              if (!r.detail) {
                // 监测等待: 每秒查怪/掉血, 怪进16格或掉血立刻打断交下一轮保命, 不睡死8秒被僵尸贴脸
                const hpWait = bot.health; let interrupted = false
                for (let i = 0; i < 8 && gen === generation; i++) {
                  if (nearestHostile(16) || bot.health < hpWait) { interrupted = true; break }
                  await sleep(1000)
                }
                r = { ok: !interrupted && !nearestHostile(12), detail: `重生点不安全夜里${shelterDec.act === 'monitored_wait' ? '已庇护监测' : '庇护后监测'}等待天亮/怪散${interrupted ? '(怪靠近/掉血打断)' : ''} 血${Math.round(bot.health)}` }
              }
            }
          }
          else if (plan.action === 'leave_danger') {
            const spots = (loadMemory().dangerSpots || []).filter(d => d && d.kind !== 'player' && Math.hypot(d.x - pos().x, d.z - pos().z) <= 48)
              .sort((a, b) => Math.hypot(a.x - pos().x, a.z - pos().z) - Math.hypot(b.x - pos().x, b.z - pos().z))
            const d0 = spots[0]
            if (d0) {
              const ang = Math.atan2(pos().z - d0.z, pos().x - d0.x)
              const tx = Math.round(pos().x + Math.cos(ang) * 32), tz = Math.round(pos().z + Math.sin(ang) * 32)
              log('[leave-danger] 撤离危险区换区域找食')
              const go = await gotoNearXZ(tx, tz, 3, gen, 60000)
              r = { ok: go.ok, detail: `撤离危险区 ${go.detail || ''} 血${Math.round(bot.health)}饥饿${bot.food}` }
            } else r = { ok: true, detail: '已不在危险区, 继续发育' }
          }
          else if (plan.action === 'eat') r = await impl.eat({}, gen)
          else if (plan.action === 'sleep') r = await impl.sleep({}, gen)
          else if (plan.action === 'fight') r = await impl.fight({}, gen)
          else if (plan.action === 'hide') {
            const nightHide = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
            if (nightHide) {
              // 附近有床先试睡设重生点(有玩家不指望跳夜), 睡不成垫高, 不因有床落到没食物拒绝空转(10:36真机)
              if (bot.findBlock({ matching: b => b && /_bed$/.test(b.name), maxDistance: 32 })) {
                const sr = await impl.sleep({}, gen).catch(e => ({ ok: false, detail: e.message }))
                log('[night-hide] 附近有床试睡: ' + sr.detail)
                if (sr.ok) r = sr
              }
              if (!r.detail) {
              // 夜里没床躲藏: 有垫块垫高3格防僵尸, 分段等天亮; 怪贴脸才逃, 不远猎不乱跑耗饥饿
              let sheltered = false
              const lastShelter = globalThis.__bbNightShelter || {}
              const pads = bot.inventory.items()
                .filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name) || /(_planks|_log|_wood)$/.test(i.name))
                .reduce((x, i) => x + i.count, 0)
              const dropsPre = [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => { let d = 0; while (d < 8) { const b = bot.blockAt(pos().offset(dx, -1 - d, dz)); if (b && b.boundingBox === 'block') break; d++ } return d })
              const feetBlk0 = bot.blockAt(pos().floored()); const headBlk0 = bot.blockAt(pos().floored().offset(0, 1, 0))
              const shelterDec = nightShelterDecision({ pads, drops: dropsPre, inWater: !!(feetBlk0 && feetBlk0.name === 'water'),
                headInWater: !!(headBlk0 && headBlk0.name === 'water'),
                hostileDist: nearestHostile(16) ? nearestHostile(16).position.distanceTo(pos()) : null })
              if (shelterDec.act === 'move_shore' && gen === generation) {
                log('[night-hide] ' + shelterDec.reason)
                // 扫20格内最近干地: 实心顶+上方空气且脚层不是水, 游过去再垫高
                let shore = null
                const fp = pos().floored()
                for (let dx = -24; dx <= 24; dx++) for (let dz = -24; dz <= 24; dz++) {
                  const d2 = dx * dx + dz * dz; if (d2 > 576 || (shore && d2 >= shore.d2)) continue
                  for (let dy = 6; dy >= -4; dy--) {
                    const top = bot.blockAt(fp.offset(dx, dy, dz)); const above = bot.blockAt(fp.offset(dx, dy + 1, dz))
                    if (top && top.boundingBox === 'block' && !/water|lava|magma/.test(top.name) &&
                        above && (above.name === 'air' || above.name === 'cave_air')) { shore = { x: fp.x + dx, z: fp.z + dz, d2 }; break }
                  }
                }
                const sr = await moveToShore(gen).catch(e => ({ ok: false, detail: e.message }))
                log('[night-hide] 上岸结果: ' + sr.detail + (sr.ok ? ' 脚下干才垫高' : ' 未到干地不垫高不挖洞'))
              }
              if (shelterDec.act === 'collect_pads' && gen === generation) {
                log('[night-hide] ' + shelterDec.reason)
                // 必须带purpose:'pillar'过collect无目的挖土门禁; 先挖地表grass_block(掉dirt),
                // 埋在草下的dirt寻路/视线常被挡, 不够再补挖dirt, 不夜里四方向乱搜耗血
                try { await impl.collect({ block: 'grass_block', count: shelterDec.need + 2, purpose: 'pillar' }, gen) } catch {}
                const padsMid = bot.inventory.items()
                  .filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name) || /(_planks|_log|_wood)$/.test(i.name))
                  .reduce((x, i) => x + i.count, 0)
                if (padsMid < 3 && gen === generation) {
                  try { await impl.collect({ block: 'dirt', count: 5 - padsMid, purpose: 'pillar' }, gen) } catch {}
                }
              }
              const padsNow = bot.inventory.items()
                .filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name) || /(_planks|_log|_wood)$/.test(i.name))
                .reduce((x, i) => x + i.count, 0)
              const dropsNow = [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => { let d = 0; while (d < 8) { const b = bot.blockAt(pos().offset(dx, -1 - d, dz)); if (b && b.boundingBox === 'block') break; d++ } return d })
              const belowSolid = pillarTopDecision(dropsNow).pillar
              const headAboveBlk = bot.blockAt(pos().floored().offset(0, 2, 0))
              const sealedAbove = [2,3,4].some(dy => { const b = bot.blockAt(pos().floored().offset(0, dy, 0)); return !!(b && b.boundingBox === 'block') })
              const shelteredDec = hideShelteredDecision({ belowSolid, sealedAbove,
                headAboveSolid: !!(headAboveBlk && headAboveBlk.boundingBox === 'block'),
                markAgeMs: lastShelter.at ? Date.now() - lastShelter.at : null,
                markDist: lastShelter.at ? Math.hypot((lastShelter.x || 0) - pos().x, (lastShelter.z || 0) - pos().z) : null })
              if (shelteredDec.sheltered) { sheltered = true; log('[night-hide] ' + shelteredDec.reason) }
              const wetHide = (() => { const f = bot.blockAt(pos().floored()); const b = bot.blockAt(pos().floored().offset(0,-1,0)); return inWaterDecision(f && f.name, null, b && b.name) })()
              if (wetHide) log('[night-hide] 仍在水里不垫高不挖洞, 等上岸/天亮重决策')
              if (padsNow >= 3 && !sheltered && !wetHide && !nearestHostile(6)) { // 已庇护(柱顶/封顶洞)不重复垫; 掉下柱出洞标记再新也重新垫, 不被旧标记挡10分钟露天等
                const pr = await impl.pillar({ height: 3 }, gen)
                sheltered = !!pr.ok
                globalThis.__bbPillarFail = sheltered ? 0 : (globalThis.__bbPillarFail || 0) + 1
                if (!sheltered && gen === generation && !nearestHostile(6)) {
                  // 垫高失败1次立刻紧急挖洞(带emergency过无肉门禁), 不地面露天等60秒(02:25死亡116)
                  const br = await impl.burrow({ emergency: true }, gen).catch(e => ({ ok:false, detail:e.message }))
                  sheltered = !!br.ok; log('[night-hide] 垫高失败立刻挖洞庇护: ' + br.detail)
                  if (sheltered) globalThis.__bbPillarFail = 0
                }
                if (sheltered) globalThis.__bbNightShelter = { x: Math.round(pos().x), z: Math.round(pos().z), at: Date.now() }
                log('[night-hide] 夜里没床垫高躲藏: ' + pr.detail)
              }
              // 营地内轻活: 垫高/营地内血饥饿够就整理+烤生肉, 不整夜不动挂机
              const campNow = campPlaceOf(loadMemory())
              const lightDec = nightShelterDecision({ pads: padsNow, sheltered: sheltered || !!(campNow && Math.hypot(campNow.x - pos().x, campNow.z - pos().z) <= 32),
                hp: bot.health, food: bot.food, burrowSheltered: sheltered && sealedAbove, campDist: campNow ? Math.hypot(campNow.x - pos().x, campNow.z - pos().z) : null,
                hostileDist: nearestHostile(16) ? nearestHostile(16).position.distanceTo(pos()) : null })
              if (lightDec.act === 'light_work' && gen === generation) {
                log('[night-hide] ' + lightDec.reason)
                try { await impl.organize({}, gen) } catch {}
                const rawMeat = bot.inventory.items().find(i => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(i.name))
                if (rawMeat && gen === generation) { try { await impl.smelt({ item: rawMeat.name, count: rawMeat.count }, gen) } catch {} }
              }
              const tNight = Date.now()
              let starveBreak = false
              while (gen === generation && bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000 &&
                     Date.now() - tNight < 60000) {
                // 等待中饥饿掉到<=2且离天亮还远: 立刻结束hide交develop紧急夜猎,
                // 不在庇护里等到饥饿0掉血(2026-12-21 12:08真机)
                if (bot.food <= 2 && bot.time.timeOfDay < 21500 &&
                    !bot.inventory.items().some(i => FOODS.includes(i.name))) { starveBreak = true; break }
                const h = nearestHostile(10)
                if (h && h.position.distanceTo(pos()) < (sheltered ? 4 : 12)) { r = await impl.flee({}, gen); break } // 未庇护怪进12格就逃, 不等贴脸8格才跑卡水边
                if (bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
                await sleep(2000)
              }
              const dawn = !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000)
              if (dawn && sheltered && gen === generation) {
                const dr = await impl.descend({}, gen).catch(e => ({ ok: false, detail: e.message }))
                log('[night-hide] 天亮受控下降: ' + dr.detail)
              }
              if (!r.detail) r = { ok: !starveBreak && sheltered && bot.health > 6, // 未垫高未挖洞露天等不报hide成功, 交develop重决策
                detail: starveBreak ? `夜里饥饿${bot.food}<=2离天亮还远, 结束hide交紧急夜猎不饿死在庇护里 血${Math.round(bot.health)}`
                  : `夜里${sheltered ? '已庇护(柱顶/封顶洞)' : '就地'}躲藏${dawn ? '到天亮' : '60秒分段等待'} 血${Math.round(bot.health)} 饥饿${bot.food} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
              }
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
            if (!r.ok) { const w = await impl.wander({ purpose: '找树砍原木' }, gen)
              // wander到达不算砍树成功(07:10真机ok=true到达距目标2.6格却原木零到账,
              // develop立刻重派collect_log翻崖耗粮): 零到账如实报失败进熔断, 白天改hunt
              r = { ok: false, detail: `砍树零到账: 附近树砍不到, 换地方搜索${w.ok ? '已到达' : '也失败'}仍无原木到账` } }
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
            // 按最近箱取, 床边64/顺路32统一口径(Q6), 与develop门禁同口径
            const knownFood = retrieveFoodOrder(loadMemory(), pos()).filter(retrieveFoodReachable)
            r = { ok: false, detail: '可达范围(床边箱64/顺路箱32)内没找到熟食, 旧远箱不专门跑先回床边' }
            for (const f of knownFood) { const rr = await impl.retrieve({ item: f.item, count: 2, anyCookedFood: true, maxDist: f.camp ? BEDSIDE_CHEST_RADIUS : 32, campOnly: f.camp }, gen); if (rr.ok) { r = rr; break } r = rr }
          }
          else if (plan.action === 'retrieve_material') {
            // 取的是熟食就不锁品种: 计划锁cooked_mutton、箱里只有熟牛肉也取牛肉
            r = await impl.retrieve({ item: plan.item, count: plan.count || 16,
              anyCookedFood: /^(cooked_|bread$|baked_potato$)/.test(plan.item || ''),
              maxDist: /^(cooked_|bread$|baked_potato$)/.test(plan.item || '') ? 128 : undefined }, gen)
          }
          else if (plan.action === 'store_surplus') {
            r = await impl.store({ allMaterials: true }, gen)
          }
          else if (plan.action === 'store_food') {
            const cookedItems = aggregateItems(bot.inventory.items()).filter(i => COOKED_RE.test(i.name))
              .sort((x, y) => y.count - x.count)
            let excess = cookedItems.reduce((sum, i) => sum + i.count, 0) - 2 // 留2常备
            r = { ok: false, detail: '熟食<4不触发存箱' }
            for (const ci of cookedItems) {
              if (excess <= 0) break
              const n = Math.min(excess, ci.count)
              const rr = await impl.store({ item: ci.name, count: n }, gen)
              r = rr; excess -= n
              if (!rr.ok) break
            }
          }
          else if (plan.action === 'place_bed') r = await impl.place_bed({ relocate: !!plan.relocate }, gen)
          else if (plan.action === 'organize') r = await impl.organize({}, gen) // 去重派发真执行, 无分支时秒ok空转(21:42真机)
          else if (plan.action === 'mine_diamond') {
            r = await impl.mine({ ore: 'deepslate_diamond_ore', count: 4 }, gen)
            if (!r.ok) r = await impl.mine({ ore: 'diamond_ore', count: 4 }, gen)
          }
        } catch (e) { logCoreCatch(plan.action, e); r = { ok: false, detail: e.message } } // Q5六核心路径计数节流
        if (r.ok) okSteps++; else failSteps++
        if (plan.action === 'retrieve_material') { retrieveFail = retrieveFailRecord(retrieveFail, plan.item, r.ok); globalThis.__bbRetrieveFail = retrieveFail }
        if (plan.action === 'sleep' && !r.ok) { globalThis.__bbSleepFailUntil = Date.now() + 300000
          log('[develop] sleep失败冷却5分钟改躲藏, 不反复派sleep走不到空转送死') }
        if (plan.action === 'store_surplus' && !r.ok) storeSurplusFailAt = Date.now()
        log(`[develop] ${plan.action} 结果 ok=${r.ok} ${r.detail}`)
        { const curr = { key: zeroProgressKey(plan), ok: r.ok, detail: r.detail,
            invTotal: Object.values(invMap()).reduce((x, v) => x + v, 0), hp: Math.round(bot.health), food: bot.food, x: pos().x, z: pos().z }
          // 位置/背包与步前比: 动了/到账了不算零进展
          const movedOrGained = zeroProgressGain(plan, snapBefore.inv || {}, invMap(), { chasing: plan.action === 'hunt' && !!stPreyChase, dist: Math.hypot(pos().x - snapBefore.x, pos().z - snapBefore.z) }) // 只认目标物到账: 挖土/丢垃圾/补墙吃圆石不算进展(2026-12-20 collect_stone连败被清熔断)
          // 收集/合成类只认目标物到账: 报ok但零到账(wander到达冒充砍树)照样计零进展熔断;
          // 躲藏/逃跑/睡觉等无到账口径的动作不传gain, 沿旧判定不误熔断
          const gainTracked = ['collect_log', 'collect_stone', 'hunt', 'smelt', 'craft'].includes(plan.action) || /^mine/.test(plan.action)
          if (gainTracked) curr.gain = movedOrGained
          const zd = zeroProgressDecision(zeroPrev, curr)
          zeroCircuit = zd.circuitOpen
          zeroPrev = { ...curr, streak: zd.streak }; globalThis.__bbZeroPrev = zeroPrev
          if (!r.ok || curr.gain === false) log(`[zero-progress] ${zd.reason}`)
          if (zeroCircuit) { globalThis.__bbZeroCooldown = { key: curr.key, until: Date.now() + 300000 }; zeroPrev = null; globalThis.__bbZeroPrev = null } }
        if (plan.action === 'camp') {
          if (r.ok) { globalThis.__bbCampFailUntil = 0 } // 2026-12-21 10:30真机: 回营成功清hunt零收获使零收获2轮换区永不触发, 回营不是食物证据只清营地冷却, 零收获只认猎到/采到/烤到
          else if (/卡住|脱困|算不出路|失败/.test(r.detail || '')) {
            globalThis.__bbCampFailUntil = Date.now() + 600000
            log('[develop] 回营地寻路走不通, 营地闭环冷却10分钟, 先就地合成挖石发育不空转')
          }
        }
        if (plan.action === 'hunt') {
          const hz = huntZeroIncrementDecision(r.detail || '')
          if (r.ok || hz.clear) { if (hz.clear) log('[develop] ' + hz.reason + ', hunt零收获计数清零'); huntZeroStreak = 0; setHuntZeroStreak(0) }
          else if (/远程怪撤退|进猎区前扫到远程怪/.test(r.detail || '')) huntZeroStreak = Math.max(huntZeroStreak, huntZeroStreakNow()) // 远程怪撤退已在recordRangedDanger记持久计数, 本地只同步不重复记
          else if (hz.increment) { huntZeroStreak = Math.max(huntZeroStreak, huntZeroStreakNow()); if (huntZeroStreak === huntZeroStreakNow() && !/打猎0只/.test(r.detail || '')) huntZeroStreak++; setHuntZeroStreak(huntZeroStreak) // 单一计数源: hunt末尾已记的不重复记, hunt未记的早退由develop补记落持久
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
          const fb = zeroCircuit ? (skillFallbackDecision(plan.action, 3, r.detail) || { action: 'wander', reason: '零进展熔断无专用阶梯, 换地方交develop重决策' }) : null
          if (fb && gen === generation) {
            log(`[develop] ${plan.action}连败${failStreak}次, 失败阶梯换法->${fb.action}: ${fb.reason}`)
            if (plan.action === 'camp') globalThis.__bbCampFailUntil = Date.now() + 600000
            if (plan.action === 'collect_stone') { huntZeroStreak = 0; setHuntZeroStreak(0) }
            try { // 阶梯动作映射真实impl: collect_log/collect_stone走collect, hide靠营地冷却后主线决策垫高
              if (fb.action === 'hunt') await impl.hunt({ count: 3, force: true, fromDevelop: true }, gen)
              else if (fb.action === 'collect_stone') await impl.collect({ block: 'stone', count: 4 }, gen)
              else if (fb.action === 'collect_log') {
                const nearLog = bot.findBlocks({ matching: b => b && /(_log|_wood)$/.test(b.name), maxDistance: 48, count: 4 })
                  .sort((a, b) => a.distanceTo(pos()) - b.distanceTo(pos()))[0]
                const lt = nearLog && bot.blockAt(nearLog) && bot.blockAt(nearLog).name
                if (lt) await impl.collect({ block: lt, count: 2 }, gen)
                else await impl.wander({ purpose: '找树砍原木当燃料/补木板' }, gen)
              }
              else if (fb.action === 'wander') await impl.wander({ purpose: '换地方再试' }, gen)
              else if (fb.action === 'organize') await impl.organize({}, gen)
              // hide: 营地已冷却, 下一轮developPlan垫高庇护
            } catch (e) { log(`[develop] 阶梯兜底${fb.action}异常: ${e.message}`) }
            failStreak = 0; failKey = ''
          } else if (zeroCircuit && ['collect_log', 'collect'].includes(plan.action) && gen === generation) {
            log(`[develop] ${key} 连败${failStreak}次, 换地方搜索, 不原地死循环`)
            await impl.wander({ purpose: '换地方找目标' }, gen)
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
            if (bridgeBlk && bridgeBlk.name !== 'air') { placed++; recordScaffold(targetPos, bridgeBlk.name, 'bridge') }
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
      const height = Math.min(Math.max(a.height || 3, 1), 32) // 高树整树垫高可达20+, 16封顶砍不到树顶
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
        // 10:41真机: 跳起固定280ms就放块, 经ViaProxy服务器端位置还没升起,
        // 方块与身体相交被拒(Server refused...still air)且整段放弃。
        // 改: 先站方块中心, 等身体升过脚下格(y>=脚层+0.55)再放, 被拒重试3次实查。
        let lastErr = null
        for (let attempt = 0; attempt < 5 && gen === generation; attempt++) {
          try {
            const cx = supportPos.x + 0.5, cz = supportPos.z + 0.5
            if (Math.hypot(pos().x - cx, pos().z - cz) > 0.25) {
              try { await gotoNearXZ(cx, cz, 0, gen, 4000) } catch {}
            }
            await bot.equip(blockItem, 'hand')
            try { await bot.lookAt(supportPos.offset(0.5, 1, 0.5), true) } catch {}
            const feetY = Math.floor(pos().y)
            bot.setControlState('jump', true)
            const tJump = Date.now()
            const pd = pillarPlaceDecision({ attempt }); while (gen === generation && Date.now() - tJump < 700 && pos().y < feetY + pd.threshold) await sleep(30)
            await bot.placeBlock(ref, new Vec3(0, 1, 0))
            bot.setControlState('jump', false)
            await sleep(350)
            const placedBlock = bot.blockAt(supportPos.offset(0, 1, 0))
            if (!placedBlock || placedBlock.name === 'air') throw new Error('放后实查仍是空气')
            placed++; recordScaffold(supportPos.offset(0, 1, 0), placedBlock.name, 'pillar'); lastErr = null
            break
          } catch (e) {
            lastErr = e
            bot.clearControlStates()
            await sleep(400)
          }
        }
        if (lastErr) {
          bot.clearControlStates()
          return { ok: false, verdict: placed > 0 ? 'partial' : 'fail', placed, column: pos().floored(), detail: `垫脚第${i + 1}格重试5次失败: ${lastErr.message}, 已放${placed}/${height}格 y ${startY}->${Math.floor(pos().y)}` }
        }
      }
      bot.clearControlStates()
      const pillarGain = Math.floor(pos().y) - startY
      const pillarV = verdictCount(height, pillarGain)
      return { ok: pillarV.ok, verdict: pillarV.verdict, placed, column: pos().floored(),
        detail: `垫脚实升${pillarGain}/${height}格(放块${placed}) y ${startY}->${Math.floor(pos().y)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}${pillarV.ok ? '' : ' 未升满不报垫脚完成'}` }
    },
    async burrow (a, gen) {
      // 地下发育点(业主): 楼梯下挖3层封顶, 放工作台熔炉烧肉/木炭/铁, 挖煤铁石凑盾, 记位置复用
      const start = pos().floored(); const startY = start.y
      const below = bot.blockAt(start.offset(0,-1,0))
      const adjWater = [[1,0],[-1,0],[0,1],[0,-1]].filter(([dx,dz]) => { const b = bot.blockAt(start.offset(dx,-1,dz)); const f = bot.blockAt(start.offset(dx,0,dz)); return (b && b.name === 'water') || (f && f.name === 'water') }).length
      const shoreDec = shoreShelterDecision({ inWater: !!(bot.blockAt(start) && bot.blockAt(start).name === 'water'), belowWater: !!(below && below.name === 'water'), adjacentWater: adjWater })
      if (shoreDec.act !== 'shelter') return { ok: false, detail: shoreDec.reason }
      const rawCount = bot.inventory.items().filter(i=>/^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(i.name)).reduce((x,i)=>x+i.count,0)
      const gate = burrowGateDecision({ food: bot.food, raw: rawCount, cooked: cookedFoodCount(invMap()), emergencyShelter: !!(a && a.emergency) })
      if (!gate.ok) return { ok: false, detail: gate.reason }
      const dec = burrowShelterDecision({ groundName: below && below.name, preferBurrow: true,
        hostileDist: nearestHostile(16) ? nearestHostile(16).position.distanceTo(pos()) : null })
      if (dec.act !== 'burrow') return { ok: false, detail: dec.reason }
      const dirs = [[1,0],[0,1],[-1,0],[0,-1]]
      let dir = null
      for (const d of dirs) {
        let safe = true
        for (let i=1;i<=3;i++) for (const dy of [-i,-i+1,-i+2]) {
          const b = bot.blockAt(start.offset(d[0]*i, dy, d[1]*i))
          if (b && /water|lava|sand|gravel|bedrock|obsidian|pale_moss/.test(b.name)) safe = false
          if (b && b.boundingBox === 'block' && MAN_MADE_BLOCK_RE.test(b.name)) safe = false // 玩家建筑区不挖洞, 换方向/换地面(23:25 pale_moss保护区连败)
        }
        if (safe) { dir = d; break }
      }
      if (!dir) return { ok: false, detail: '四周下挖有水岩浆沙砾或人造方块, 不挖洞换地面远离建筑区' }
      const notes = []
      { // 天然洞穴预检: 下挖方向大面积洞穴空气就封口不下
        let caveAir=0, airVol=0
        for (let i=1;i<=4;i++) for (let dy=-3;dy<=1;dy++) { const b=bot.blockAt(start.offset(dir[0]*i,dy,dir[1]*i)); if(b&&b.name==='cave_air')caveAir++; if(b&&/^(air|cave_air)$/.test(b.name))airVol++ }
        const cd=naturalCaveDecision({caveAirCount:caveAir, airVolume:airVol})
        if (cd.act==='seal_return' && caveAir>=6) return { ok:false, detail: cd.reason }
      }
      // 楼梯下挖3层: 每步挖前方脚/头层, 走下台阶
      for (let step=0; step<3 && gen===generation; step++) {
        const p = pos().floored(); const front = p.offset(dir[0],0,dir[1])
        for (const bp of [front.offset(0,1,0), front, front.offset(0,-1,0)]) {
          const blk = bot.blockAt(bp)
          if (blk && blk.boundingBox==='block' && !/water|lava|sand|gravel|bedrock/.test(blk.name)) {
            await equipBestTool(blk); try { await digTimeout(blk,'burrow') } catch(e){ notes.push('挖洞拦截:'+e.message) }
          }
        }
        await gotoNear(front.x, front.y-1, front.z, 0, gen, 8000).catch(()=>{})
        await sleep(300)
      }
      const depth = startY - Math.floor(pos().y)
      if (depth < 2) return { ok: false, verdict:'partial', detail:`挖洞只下${depth}层未封顶, 不报庇护成功 ${notes.join(';')}` }
      // 封顶: 入口最高一层填上(原地面脚层), 留火把
      const seal = start.offset(dir[0],0,dir[1])
      const sealMat = bot.inventory.items().find(i=>/^(dirt|cobblestone|stone|.*_planks)$/.test(i.name))
      let sealed=false
      if (sealMat) { const r=await placeBlockAt(seal, sealMat.name).catch(e=>({ok:false,detail:e.message})); sealed=!!r.ok; notes.push('封顶:'+r.detail) }
      if (invCount('torch')) { const spot=pos().floored().offset(-dir[0],0,-dir[1]); await placeBlockAt(spot,'torch').catch(()=>{}) }
      // 记地洞位置本机复用(坐标只存本机记忆)
      try { const mem=loadMemory(); mem.burrows=(mem.burrows||[]).filter(b=>Math.hypot(b.x-start.x,b.z-start.z)>8);
        mem.burrows=mem.burrows.filter(b=>Date.now()-(b.at||0)<86400000); mem.burrows.push({x:start.x,y:start.y,z:start.z,dir,at:Date.now(),temporary:true,expiresAt:Date.now()+86400000}); mem.burrows=mem.burrows.slice(-4); saveMemory(mem) } catch {} // 临时点1天过期, 不是家/营地不存贵重
      // 地下发育: 挖露头煤/铁/石
      for (const ore of ['coal_ore','deepslate_coal_ore','iron_ore','deepslate_iron_ore','stone']) {
        if (gen!==generation) break
        const found = bot.findBlocks({matching:b=>b&&b.name===ore,maxDistance:8,count:4})
        for (const q of found.slice(0,4)) { const blk=bot.blockAt(q); if(blk){ await equipBestTool(blk); try{await digTimeout(blk,'burrow'); notes.push('地下挖'+ore)}catch(e){ notes.push('地下挖拦截'+ore+':'+e.message) } } }
      }
      await pickupNearbyDrops(gen).catch(()=>{})
      // 烧制: 生肉/原木木炭/raw_iron, 熔炉复用smelt
      const rawMeat = bot.inventory.items().find(i=>/^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(i.name))
      if (rawMeat) { const r=await impl.smelt({item:rawMeat.name,count:rawMeat.count},gen).catch(e=>({detail:e.message})); notes.push('地洞烤肉:'+r.detail) }
      if (invCount('raw_iron')) { const r=await impl.smelt({item:'raw_iron',count:invCount('raw_iron')},gen).catch(e=>({detail:e.message})); notes.push('地洞冶铁:'+r.detail) }
      // 凑盾: 铁锭>=1木板>=6合盾
      { const planks = bot.inventory.items().filter(i=>/_planks$/.test(i.name)).reduce((x,i)=>x+i.count,0)
        const sd = burrowShieldDecision({ cooked: cookedFoodCount(invMap()), ironIngot: invCount('iron_ingot'), hasShield: invCount('shield')>0, planks })
        notes.push('地洞盾判定:'+sd.reason)
        if (sd.craft) { const r=await impl.craft({item:'shield',count:1},gen).catch(e=>({detail:e.message})); notes.push('地洞合盾:'+r.detail) } }
      // 临时发育完带走熔炉/工作台成品, 不留家当
      try { const cf=await impl.collect_furnace({},gen); if(cf&&cf.detail) notes.push('带走熔炉:'+cf.detail) } catch {}
      const tableBlk=bot.findBlock({matching:b=>b&&b.name==='crafting_table',maxDistance:6})
      if(tableBlk){ try{await equipBestTool(tableBlk); await digTimeout(tableBlk,'repair'); await pickupNearbyDrops(gen); notes.push('带走工作台')}catch{} }
      const brd = burrowResultDecision({ emergency: !!(a && a.emergency), sealed, depth })
      return { ok: brd.ok, sealed, depth, detail:`临时挖洞庇护下${depth}层${sealed?'已封顶':'封顶未成'}${brd.ok?'':'('+brd.reason+')'}地下发育带走成品回营地 ${notes.join('; ')} 血${Math.round(bot.health)}饥饿${bot.food}` }
    },
    async descend (a, gen) { descendActive = true; try { return await impl.descendInner(a, gen) } finally { descendActive = false } },
    async descendInner (a, gen) {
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
      log(`[descend] 方向${dx},${dz} 下落${scan.heightDiff}格 落点${scan.landing} 脚下${(bot.blockAt(feet0.offset(0,-1,0))||{}).name} 可挖柱=${canDigDownColumn()} 垫块=${scaffoldCount()} 决策=${decision.action}: ${decision.reason}`)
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
        const startXZ = pos().clone()
        for (let t = 0; t < 3 && gen === generation; t++) {
          bot.clearControlStates()
          try { await bot.lookAt(pos().offset(dx * 4, 0, dz * 4), true) } catch {}
          bot.setControlState('sneak', false); bot.setControlState('sprint', false)
          await sleep(150)
          bot.setControlState('forward', true)
          const t0 = Date.now()
          while (Date.now() - t0 < 2000 && gen === generation && bot.entity.onGround &&
            Math.hypot(pos().x - startXZ.x, pos().z - startXZ.z) < 0.9) await sleep(80)
          bot.clearControlStates()
          if (!bot.entity.onGround || Math.hypot(pos().x - startXZ.x, pos().z - startXZ.z) >= 0.9) return true
          log(`[descend] 走出边缘第${t + 1}次没动, 重试`)
          await sleep(400)
        }
        return !bot.entity.onGround || Math.hypot(pos().x - startXZ.x, pos().z - startXZ.z) >= 0.9
      }
      if (decision.action === 'direct' && a.y != null && pos().y - a.y > (scan.heightDiff || 0) + 1) {
        log(`[descend] 相邻落点只降${scan.heightDiff}格, 离目标层y=${a.y}还远, 不冒充下降完成, 寻路绕行`)
        const go = await gotoNear(+a.x, +a.y, +a.z, 2, gen, 120000)
        return { ok: go.ok && bot.health >= hp0, detail: `绕路下降${go.ok ? '到达' : '未到达'}: ${go.detail || ''} 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
      }
      if (decision.action === 'direct') {
        let moved = await walkOff(); await waitLand()
        if (!moved && canDigDownColumn()) {
          log('[descend] 走出边缘没动, 改挖自己脚下柱缓降不空转')
          let dug = 0
          while (gen === generation && dug < 6 && canDigDownColumn()) {
            const feet = pos().floored(); const under = bot.blockAt(feet.offset(0, -1, 0))
            try { await equipBestTool(under); await digTimeout(under, 8000, 'repair') } catch { break }
            dug++; await sleep(400)
            if (pos().y < feet0.y) { moved = true; break }
          }
          await waitLand(4000)
        }
        const progressed = moved && (Math.hypot(pos().x - feet0.x - 0.5, pos().z - feet0.z - 0.5) >= 0.9 || pos().y < feet0.y)
        return { ok: progressed && bot.health >= hp0, detail: progressed ? `直接下${scan.heightDiff}格无摔伤, 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` : `下降没移动不冒充成功(落点${scan.landing}下落${scan.heightDiff}格), 交develop失败阶梯换法 血${Math.round(bot.health)}` }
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
      if ((r.summary.freeSlots <= 1 || duplicateToolPlan(bot.inventory.items()).length) && a.autoStore !== false && !loadMemory().packedForTravel && gen === generation) {
        const plan = depositPlan(bot.inventory.items(), { allMaterials: true })
        if (plan.length) {
          const s = await impl.store({ allMaterials: true }, gen) // 存自己箱子自主
          autoStoreOk = s.ok
          detail += `; 自动存多余工具/材料: ${s.detail}`
        }
      }
      const orgOk = r.verified && autoStoreOk
      return { ok: orgOk, verdict: orgOk ? 'success' : 'partial', detail, summary: r.summary }
    },
    async store (a, gen) {
      if (a && a.playerCommand && a.explicitChest) { const td = storeTargetDecision({ chests: loadMemory().chests || [], pos: pos(), chestPos: a.chestPos })
        if (!td.ok) return { ok: false, verdict: 'blocked', detail: td.reason } // 找不到明说不静默换自己箱
        const cand = td.chest, cd = chestAccessDecision({ action: 'store', owner: cand.owner, playerCommand: true, explicitChest: true }); if (!cd.allow) return { ok: false, verdict: 'blocked', detail: cd.reason }
        const target = new Vec3(cand.x, cand.y, cand.z); const go = await gotoNear(target.x, target.y, target.z, 2, gen, 60000); if (!go.ok) return { ok: false, detail: `玩家箱子走不到: ${go.detail}` }
        const r = await depositIntoChest(target, a.item ? { item: a.item, count: a.count } : { allMaterials: true }, gen, null); return { ok: r.ok, verdict: r.ok ? 'success' : 'partial', detail: `按玩家指令存玩家/未知箱子(${td.reason}, 归属不变): ${r.detail}` } }
      if (loadMemory().packedForTravel && !a.force) return { ok: false, detail: '已打包赶路, 不存箱也不沿途乱放箱子; 到达安家后再存' }
      let camp0 = storeAnchorOf(loadMemory())
      const anchorDist0 = camp0 ? Math.hypot(camp0.x - pos().x, camp0.z - pos().z) : 999
      if (camp0 && a.item && /^(cooked_|bread|baked_potato)/.test(a.item)) {
        const choice = storeAnchorChoice({ dist: anchorDist0, source: camp0.source,
          isNight: !!(bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500), hp: bot.health })
        log(`[store] 锚点判定: ${choice.reason}`)
        if (!choice.useAnchor) camp0 = null
      }
      if (camp0 && camp0.source === 'campBed') { // 安全箱锚点向床收拢落盘, 不再随位置漂移
        const m0 = loadMemory()
        if (!m0.safeChest || Math.hypot(m0.safeChest.x - camp0.x, m0.safeChest.z - camp0.z) > 16) {
          m0.safeChest = { x: camp0.x, y: camp0.y, z: camp0.z, at: new Date().toISOString() }; saveMemory(m0)
          log('[store] 存粮锚点向campBed收拢, 床箱同址')
        }
      }
      if (!camp0) { const m0 = loadMemory(); if (!m0.safeChest || Math.hypot(m0.safeChest.x - pos().x, m0.safeChest.z - pos().z) > 64) { m0.safeChest = { x: Math.floor(pos().x), y: Math.floor(pos().y), z: Math.floor(pos().z), at: new Date().toISOString() }; saveMemory(m0); log('[store] 就地一个安全箱全存, 锚点记记忆清单') } camp0 = { name: '安全箱', x: m0.safeChest.x, y: m0.safeChest.y, z: m0.safeChest.z } }
      const baseArgs = a.item ? { item: a.item, count: a.count } : { allMaterials: true }
      const plan0 = depositPlan(bot.inventory.items(), a.category ? { ...baseArgs, category: a.category } : baseArgs)
      if (!plan0.length) {
        return { ok: false, detail: a.item
          ? `背包里没有 ${a.item} 或留作随身储备(熟食常备16), 没东西可存, 不放空箱子`
          : '没有可存的(工具/随身熟食16/火把留随身, 多余的才存分类箱子), 不放空箱子' }
      }
      const campDist = Math.hypot(camp0.x - pos().x, camp0.z - pos().z)
      if (campDist > 12) {
        const go = await gotoNear(camp0.x, camp0.y == null ? Math.round(pos().y) : camp0.y, camp0.z, 3, gen, campDist > 128 ? 420000 : 180000)
        if (!go.ok) return { ok: false, detail: `回营地存箱失败(${go.detail}), 不沿途乱放箱子, 东西先带身上稍后再存` }
      }
      const cats = a.category ? [a.category]
        : a.item ? [chestCategory(a.item)]
        : [...new Set(plan0.map(i => chestCategory(i.name)))]
      const results = []; let catsOk = 0; const usedKeys = new Set()
      for (const cat of cats) {
        if (gen !== generation) break
        const args = { ...baseArgs, category: cat } // 锚点已选定(camp0: 床边或本地安全箱), 分类槽位全程同锚
        if (!depositPlan(bot.inventory.items(), args).length) continue
        let chestPos = null
        for (let attempt = 0; attempt < 2 && !chestPos; attempt++) {
          const decision = chestStoreDecision(loadMemory(), cat, camp0)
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
            if (Math.hypot(spot.x - pos().x, spot.z - pos().z) > 3) await gotoNear(spot.x, spot.y, spot.z, 2, gen, 60000)
            if (spot.clearName) { const cb = bot.blockAt(spot); if (cb && cb.name === spot.clearName) { await equipBestTool(cb); await digTimeout(cb, 'camp_flatten').catch(e => log('[store] 清箱位失败: ' + e.message)); log(`[store] 清一格${spot.clearName}放床边箱`) } }
            const placed = await placeBlockAt(spot, 'chest')
            if (!placed.ok) { results.push(`${CHEST_CATEGORIES[cat]}营地槽位放不下: ${placed.detail}, 不换地方乱放`); break }
            chestPos = spot
            updateChestMemory(spot, {}, null, cat, 'bot', 'bot_placed') // 放下那刻标记owner=bot进memory, 重启可区分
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
        try { reclaimed = await reclaimEmptyCampChests(camp0, usedKeys, gen) } catch (e) { log('[store] 回收空箱失败: ' + e.message) }
      }
      const ok = catsOk === cats.length && cats.length > 0
      return { ok, verdict: ok ? 'success' : catsOk > 0 ? 'partial' : 'fail',
        detail: (results.join(' | ') || '没存进去') + ` [分类存好${catsOk}/${cats.length}]` + (reclaimed ? ` 回收营地空箱x${reclaimed}` : '') }
    },
    async inspect_chest (a, gen) {
      const inspectCd = chestAccessDecision({ action: 'inspect_chest', playerCommand: a && a.playerCommand, explicitChest: a && a.explicitChest }); if (!inspectCd.allow) return { ok: false, verdict: 'blocked', detail: inspectCd.reason } // 未知可看报告, take才拿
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
        const plan = inspectCd.take ? chestLootPlan(inside, {}) : { take: [], leave: inside } // 未知默认玩家: 只看报告不拿, 玩家叫拿才拿有用物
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
        updateChestMemory(chestPos, aggregateToMap(after), `发现的未知箱子已看并报告(默认玩家, 未标记owner), ${inspectCd.take ? '玩家同意拿了[' + (taken.join(',') || '无') + ']' : '没拿, 拿要问玩家'}`)
        const mem = loadMemory(); if (!Array.isArray(mem.places)) mem.places = []
        if (!mem.places.some(pl => pl.name === '发现箱子' && pl.x === chestPos.x && pl.z === chestPos.z))
          mem.places.push({ name: '发现箱子', x: chestPos.x, y: chestPos.y, z: chestPos.z, category: 'other', note: `y=${chestPos.y}; 已检查标记, 剩余: ${itemsText(aggregateToMap(after))}`, at: new Date().toISOString() })
        saveMemory(mem)
        log(`[chest] 没标记箱子 ${chestPos.x},${chestPos.y},${chestPos.z} 里面[${itemsText(aggregateToMap(inside))}] 拿[${taken.join(',')}] 留[${plan.leave.map(x => x.name + 'x' + x.count).join(',')}] 已标记记录`)
        return { ok: true, detail: `未知箱子(${chestPos.x},${chestPos.y},${chestPos.z})打开看了并报告: 里面${itemsText(insideMap)}; ${inspectCd.take ? '玩家同意拿背包到账' + (taken.join(',') || '无') : '没拿(默认玩家箱子, 拿要问玩家)'}; 已记录剩余${itemsText(aggregateToMap(after))}` }
      } catch (e) { await closeChestWindow(win); return { ok: false, detail: '打开没标记箱子失败: ' + e.message } }
    },
    async retrieve (a, gen) {
      // 按归属: 自己箱子自主取; 玩家/未知须玩家明确指令
      if (!a.item) return { ok: false, detail: 'retrieve 要指定 item, 如 {"item":"oak_log","count":16}' }
      const mem = loadMemory()
      let candidates = findChestsForItem(mem, a.item, pos())
      // 取食不锁品种: 记忆里没记指定品种、或记的品种已吃完换了别的熟食,
      // 也把可达范围内的已知箱子列为候选开箱按实有取, 不因记忆品种对不上就放弃
      if (a.anyCookedFood) {
        const seen = new Set(candidates.map(c => `${c.x},${c.y},${c.z}`))
        const rest = (Array.isArray(mem.chests) ? mem.chests : [])
          .filter(c => c && c.x != null && !seen.has(`${c.x},${c.y},${c.z}`) &&
            Object.entries(c.items || {}).some(([n, v]) => v > 0 && /^(cooked_|bread$|baked_potato$)/.test(n)))
          .sort((x, y) => Math.hypot(x.x - pos().x, x.z - pos().z) - Math.hypot(y.x - pos().x, y.z - pos().z))
        candidates = candidates.concat(rest)
      }
      if (a.maxDist != null || a.campOnly) {
        const bed2 = campBedOf(mem); const camp2 = bed2 || campPlaceOf(mem)
        candidates = candidates.filter(c => {
          const d = Math.hypot(c.x - pos().x, c.z - pos().z)
          // 床边口径与retrieveFoodOrder统一64格(旧16格会把床边17-64格的存粮箱滤掉取不到)
          const isCamp = !!(camp2 && Math.hypot(c.x - camp2.x, c.z - camp2.z) <= BEDSIDE_CHEST_RADIUS)
          return (a.maxDist == null || d <= a.maxDist) && (!a.campOnly || isCamp)
        })
      }
      candidates = candidates.filter(c => chestAccessDecision({ action: 'retrieve', owner: c.owner, playerCommand: a.playerCommand, explicitChest: a.explicitChest }).allow)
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
        const go = await gotoChestApproach(chestPos, gen)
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
          const insideMapRet = aggregateToMap(inside)
          // 取食按箱实有品种: 锁cooked_mutton但箱里是熟牛肉就取牛肉, 指定品种不够其它熟食补满
          const picks = a.anyCookedFood
            ? retrieveFoodPick(insideMapRet, a.item, want)
            : (insideMapRet[a.item] > 0 ? [{ item: a.item, count: Math.min(want, insideMapRet[a.item]) }] : [])
          if (!picks.length) {
            updateChestMemory(chestPos, insideMapRet)
            lastDetail = `箱子(${c.x},${c.y},${c.z})里实际没有 ${a.item}${a.anyCookedFood ? '也没有其它熟食' : ''}, 已按实际内容更新记忆`
            continue
          }
          const invBeforeRet = windowInvMap(win)
          const takenNames = []
          for (const pick of picks) {
            const take = Math.min(pick.count, inventorySpaceFor(pick.item))
            if (take <= 0) continue
            const type = (inside.find(i => i.name === pick.item) || {}).type ??
              (bot.registry.itemsByName[pick.item] && bot.registry.itemsByName[pick.item].id)
            await win.withdraw(type, null, take)
            takenNames.push(`${pick.item}x${take}`)
            await sleep(200)
          }
          if (!takenNames.length) return { ok: false, detail: '背包满了塞不下熟食, 先 store 把材料存进箱子再 retrieve' }
          await sleep(300)
          const after = readContainerItems(win)
          updateChestMemory(chestPos, aggregateToMap(after))
          const retTransfer = judgeTransfer(invBeforeRet, windowInvMap(win),
            insideMapRet, aggregateToMap(after), a.anyCookedFood ? null : a.item)
          const gainedRet = retTransfer.verified
          const retV = verdictCount(want, gainedRet)
          return { ok: retV.ok, verdict: retV.verdict,
            detail: `从${CHEST_CATEGORIES[c.category || chestCategory(a.item)]}(${c.x},${c.y},${c.z})按箱实有取出 ${takenNames.join(',')} 背包到账${gainedRet}/${want}(双向${retTransfer.evidence}); 箱内剩余: ${itemsText(aggregateToMap(after))}${retV.ok ? '' : ' 未取满不报取物完成'}` }
        } catch (e) {
          lastDetail = `从箱子(${c.x},${c.y},${c.z})取 ${a.item} 失败: ${e.message}`
        } finally { await closeChestWindow(win) }
      }
      return { ok: false, detail: lastDetail || `没能取出 ${a.item}` }
    },
    async pack (a, gen) {
      // pack只收自己箱子家当, 玩家/未知箱子不动
      // 收拾营地全部家当出发: 营地周边分类箱逐件取回(食物/装备/铁锭优先, 杂物有空位才带), 穿甲带盾整理
      const mem = loadMemory(); mem.packedForTravel = true; saveMemory(mem)
      const base = findPlaces(mem).find(x => ['survival_base', 'base', 'home'].includes(x.category) && x.x != null)
      const cx = base ? base.x : pos().x, cz = base ? base.z : pos().z
      const chests = (Array.isArray(mem.chests) ? mem.chests : [])
        .filter(c => c.owner === 'bot' && Math.hypot(c.x - cx, c.z - cz) <= 64)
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
      const left = (loadMemory().chests || []).filter(c => c.owner === 'bot' && Math.hypot(c.x - cx, c.z - cz) <= 64)
        .flatMap(c => Object.entries(c.items || {}).map(([n, v]) => `${n}x${v}`))
      const leftImportant = (loadMemory().chests || []).filter(c => c.owner === 'bot' && Math.hypot(c.x - cx, c.z - cz) <= 64)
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
    return bot.inventory.items().filter(i => i.name === name).reduce((s, i) => s + i.count, 0) +
      equippedItems(bot.inventory.slots).filter(i => i.name === name).reduce((s, i) => s + (i.count || 1), 0)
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

  // 放方块记账: 临时块进memory.scaffoldLedger落盘, 重启不忘; 清理只拆账上+孤柱
  function recordScaffold (target, name, kind) {
    const d = scaffoldRecordDecision({ name, kind }); if (!d.record) return false
    try { const mem = loadMemory(); if (!Array.isArray(mem.scaffoldLedger)) mem.scaffoldLedger = []
      const key = `${target.x},${target.y},${target.z}`
      if (!mem.scaffoldLedger.some(e => `${e.x},${e.y},${e.z}` === key))
        mem.scaffoldLedger.push({ x: target.x, y: target.y, z: target.z, name, kind: kind || 'temp', at: Date.now() })
      if (mem.scaffoldLedger.length > 500) mem.scaffoldLedger = mem.scaffoldLedger.slice(-500)
      saveMemory(mem); return true } catch { return false }
  }
  function unrecordScaffold (target) {
    try { const mem = loadMemory(); if (!Array.isArray(mem.scaffoldLedger)) return
      mem.scaffoldLedger = mem.scaffoldLedger.filter(e => !(e.x === target.x && e.y === target.y && e.z === target.z)); saveMemory(mem) } catch {}
  }
  async function cleanupScaffold (gen, opts = {}) {
    const camp = campPlaceOf(loadMemory()); const center = opts.center || camp || pos().floored()
    const mem = loadMemory(); const dec = scaffoldCleanupDecision(mem.scaffoldLedger || [],
      { center, radius: opts.radius || 24, botPos: pos(), force: !!opts.force, limit: 32 })
    let cleaned = 0
    for (const e of dec.list) {
      if (gen !== generation) break
      const t = new Vec3(e.x, e.y, e.z); const blk = bot.blockAt(t)
      if (!blk || blk.name === 'air') { unrecordScaffold(t); continue }
      if (blk.name !== e.name) { unrecordScaffold(t); continue } // 块已变(玩家改过)不拆
      try { if (pos().distanceTo(t) > 4.5) await gotoNearXZ(t.x, t.z, 2, gen, 6000).catch(() => {})
        const b2 = bot.blockAt(t); if (b2 && b2.name === e.name) { await equipBestTool(b2); await bot.dig(b2); cleaned++ }
        unrecordScaffold(t) } catch { /* 够不着留下轮 */ }
    }
    // 孤柱扫描(营地周边16格): 记账前的旧乱搭
    let heuristic = 0
    if (camp && opts.heuristic !== false) {
      const baseY = camp.y == null ? Math.floor(pos().y) : camp.y
      outer: for (let dx = -16; dx <= 16 && heuristic < 12; dx++) for (let dz = -16; dz <= 16; dz++) {
        if (gen !== generation) break outer
        if (Math.abs(dx) <= 3 && Math.abs(dz) <= 3) continue // 营地本体不动
        const col = []; let topY = null
        for (let y = baseY + 4; y >= baseY; y--) { const b = bot.blockAt(new Vec3(camp.x + dx, y, camp.z + dz))
          if (b && b.name !== 'air') { if (topY == null) topY = y; col.push(b.name) } else if (topY != null) break }
        if (!col.length || topY == null) continue
        let adj = 0; let func = false
        for (const [ax, az] of [[1,0],[-1,0],[0,1],[0,-1]]) { const b = bot.blockAt(new Vec3(camp.x + dx + ax, topY, camp.z + dz + az))
          if (b && b.name !== 'air') { adj++; if (CAMP_KEEP_RE.test(b.name)) func = true } }
        const hd = scaffoldHeuristicDecision({ column: col, adjacentStructure: adj, hasFunctional: func, inCampStructure: false })
        if (!hd.clean) continue
        log(`[scaffold] ${hd.reason} @${camp.x + dx},${topY},${camp.z + dz}`)
        for (let y = topY; y > topY - col.length; y--) { const t = new Vec3(camp.x + dx, y, camp.z + dz); const b = bot.blockAt(t)
          if (!b || b.name === 'air') continue
          try { if (pos().distanceTo(t) > 4.5) await gotoNearXZ(t.x, t.z, 2, gen, 6000).catch(() => {})
            const b2 = bot.blockAt(t); if (b2 && SCAFFOLD_MAT_RE.test(b2.name)) { await equipBestTool(b2); await bot.dig(b2); heuristic++ } } catch {} }
      }
    }
    if (cleaned || heuristic) log(`[scaffold] 乱搭清理完成: 记账拆${cleaned}块 孤柱拆${heuristic}块, 只拆自己放的没碰玩家建筑`)
    return { cleaned, heuristic }
  }
  async function placeBlockAt (target, itemName, kind) {
    const item = bot.inventory.items().find(i => i.name === itemName)
    if (!item) return { ok: false, detail: `背包里没有 ${itemName}` }
    const ref = bot.blockAt(target.offset(0, -1, 0))
    if (!ref) return { ok: false, detail: '下面没有实地垫着' } // 下面是空气也能贴侧面方块放(树冠悬空放台)
    try {
      await bot.equip(item, 'hand') // 放方块不潜行(莫名下蹲源)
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
            recordScaffold(target, itemName, kind)
            return { ok: true, detail: `已放在 ${target.x},${target.y},${target.z}` }
          }
          lastErr = `放完检查是 ${blockNameAt(target) || '未知'}`
        } catch (e) { lastErr = e.message }
      }
      return { ok: false, detail: lastErr || '所有面都放不上' }
    } catch (e) { return { ok: false, detail: e.message } }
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
    const offsets = campChestOffsets(category, 6)
    const baseY = camp.y == null ? Math.floor(pos().y) : camp.y
    const adjacentChestAt = target => [[1,0],[-1,0],[0,1],[0,-1]].some(([ax, az]) => {
      const b = bot.blockAt(target.offset(ax, 0, az)); return b && /^(chest|barrel)$/.test(b.name)
    })
    for (const dy of [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5]) {
      for (const [dx, dz] of offsets) {
        const target = new Vec3(camp.x + dx, baseY + dy, camp.z + dz)
        const blk = bot.blockAt(target)
        const below = bot.blockAt(target.offset(0, -1, 0))
        if (!blk || !below || !chestSpotCandidateOk(blk.name, below.name)) continue
        if (adjacentChestAt(target)) continue
        return target
      }
    }
    // 没现成空位: 清一格天然软方块(树叶/土)同址放箱, 不无限连败改砍树
    for (const dy of [0, -1, 1, -2, 2]) {
      for (const [dx, dz] of offsets) {
        const target = new Vec3(camp.x + dx, baseY + dy, camp.z + dz)
        const blk = bot.blockAt(target)
        const below = bot.blockAt(target.offset(0, -1, 0))
        if (!blk || !below || !chestSpotClearableOk(blk.name, below.name)) continue
        if (adjacentChestAt(target)) continue
        target.clearName = blk.name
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
      updateChestMemory(chestPos, inside, null, category) // 存入不改归属: 自己箱子放下时已标记, 复用未知箱子不洗成自己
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
    const campFlatOwn = purpose === 'camp_flatten' && (isNaturalDigBlock(blk.name) || /_planks$/.test(blk.name)) &&
      (() => { const c = campPlaceOf(loadMemory()); return c && Math.hypot(blk.position.x - c.x, blk.position.z - c.z) <= 5 })() // 7x7营地对角4.24格+乱垫木板清理, 不被自家保护区拦(13:35真机)
    // 脱困挖天然方块(原木/树叶/土石)豁免保护区半径/密集拦截: 05:39真机卡树冠, escapeDiggable已筛天然+非人造, digTimeout再拦等于永远出不去; 人造方块本身仍禁挖
    const escapeNatural = purpose === 'escape' && !isManMadeBlock(blk.name) &&
      (isNaturalDigBlock(blk.name) || (/(_log|_wood|_stem|_hyphae)$/.test(blk.name) && !/^stripped_/.test(blk.name)))
    const ownPillar = purpose === 'repair' && blk.position.x === Math.floor(pos().x) && blk.position.z === Math.floor(pos().z) && blk.position.y === Math.floor(pos().y) - 1 && (/^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(blk.name) || /_planks$/.test(blk.name))
    const ownTemp = escapeNatural || campFlatOwn || ownPillar || (purpose === 'repair' && (['crafting_table','furnace','torch','wall_torch'].includes(blk.name) || /_bed$/.test(blk.name) || ownShelter)) || (purpose === 'reclaim_chest' && /^(chest|barrel)$/.test(blk.name))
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
    const cb = campBedOf(loadMemory())
    if (cb && Math.abs(cb.x - spot.x) <= 1 && Math.abs(cb.z - spot.z) <= 1) { log('[bed] campBed禁回收拦截'); return false }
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
      if (bot.heldItem && bot.heldItem.name === w.name) return w.name // 已握最强武器不重复equip刷屏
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
    const cs = chargeSwitchDecision({ at: lastAttackAt, weapon: lastAttackWeapon }, weapon, Date.now())
    lastAttackAt = cs.at; lastAttackWeapon = cs.weapon // 换武器重置充能且更新武器名, 防充能永远4%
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
  let combatNoAttackStreak = 0
  async function critAttack (target, ctx = {}) {
    // 先选招再装备: 残血不出手时不equip刷屏; 不出手节流600ms+连续3次熔断
    const decision = attackMoveDecision({ ...attackContext(target), charge: 1, ...ctx })
    if (decision.move === 'retreat') {
      combatNoAttackStreak++
      const th = combatThrottleDecision({ consecutiveNoAttack: combatNoAttackStreak })
      if (combatNoAttackStreak === 1 || th.circuitOpen) log(`[combat] 不出手(${combatNoAttackStreak}次${th.circuitOpen ? ', 熔断交上层撤退/换目标' : ''}): ${decision.reason}`)
      await sleep(th.waitMs)
      return { ok: false, move: 'retreat', circuitOpen: th.circuitOpen, detail: decision.reason }
    }
    const weapon = await equipWeapon()
    if (decision.move === 'sprint_knockback') { const r = await sprintKnockbackAttack(target, decision.reason); if (r.ok) combatNoAttackStreak = 0; else { combatNoAttackStreak++; await sleep(600); r.circuitOpen = combatNoAttackStreak >= 3 } return r }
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
      combatNoAttackStreak++
      if (combatNoAttackStreak === 1 || combatNoAttackStreak >= 3) log(`[combat] 跳劈取消不出手(${combatNoAttackStreak}次): ${gate ? gate.reasons.join('/') : '无状态'} weapon=${weapon || '空手'}`)
      bot.clearControlStates(); await sleep(600)
      return { ok: false, move: 'crit', circuitOpen: combatNoAttackStreak >= 3, detail: `暴击条件不满足未出手: ${gate ? gate.reasons.join('/') : ''}` }
    }
    const chargeAtHit = currentCharge(weapon)
    bot.attack(target); combatNoAttackStreak = 0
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
  async function swimToward (target, gen, timeoutMs, opts = {}) {
    const t0 = Date.now(); let lastPos = pos().clone(); let lastMoveAt = Date.now()
    while (gen === generation && Date.now() - t0 < timeoutMs) {
      const p = pos()
      const d = p.distanceTo(target)
      if (d < 0.6) break
      if (d < 1.1 && headBlockName() !== 'water') break // 头还在水里不算到达, 继续跳着把头顶出水面
      if (!opts.toShore && headBlockName() !== 'water' && (bot.oxygenLevel == null || bot.oxygenLevel >= OXYGEN_RECOVER)) break // 上岸模式头出水不算到, 游到岸才停(08:45真机岸距4游一半停)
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
  // 2026-12-20 06:44真机: 白天hunt掉进水里, 氧气保命上浮补满就恢复develop,
  // develop又下降回水里, 氧气0-18循环空转猎获零。换气成功后先游上岸干地再恢复原技能。
  async function moveToShore (gen) {
    const feet = bot.blockAt(pos().floored()); const below = bot.blockAt(pos().floored().offset(0, -1, 0))
    const head = bot.blockAt(pos().floored().offset(0, 1, 0))
    // 08:34真机: develop判水含头部、这里不含, 头在水里时上岸秒回已在干地,
    // 计划永不执行craft/hunt零进展紧循环10次/秒。两处判水必须同口径含头部。
    const wet = inWaterDecision(feet && feet.name, head && head.name, below && below.name)
    // 可站立面: 实心顶+头顶两格空, 非水岩浆树叶; 连通面积认真陆地
    const standableAt = (x, y, z) => {
      const top = bot.blockAt(new Vec3(x, y, z)); const a1 = bot.blockAt(new Vec3(x, y + 1, z)); const a2 = bot.blockAt(new Vec3(x, y + 2, z))
      return !!(top && top.boundingBox === 'block' && !/water|lava|magma|leaves|vine|lily/.test(top.name) &&
        a1 && (a1.name === 'air' || a1.name === 'cave_air') && a2 && (a2.name === 'air' || a2.name === 'cave_air'))
    }
    const ownScaffoldAt = (x, y, z) => {
      try { return (loadMemory().scaffoldLedger || []).some(e => e.x === x && e.y === y && e.z === z) } catch { return false }
    }
    const landSizeAt = (x, y, z) => landComponentSize({ x, y, z }, standableAt, 64)
    if (!wet) {
      // 站悬空单块/自己垫的泥土上脚下干也不算上岸, 周围是水就继续找连通陆地
      const fp0 = pos().floored(); const groundY = fp0.y - 1
      const size = landSizeAt(fp0.x, groundY, fp0.z)
      const nearWater = [[2, 0], [-2, 0], [0, 2], [0, -2]].some(([dx, dz]) => {
        const b = bot.blockAt(new Vec3(fp0.x + dx, groundY, fp0.z + dz)); return b && b.name === 'water'
      })
      if (shoreLandDecision({ landSize: size, ownScaffold: ownScaffoldAt(fp0.x, groundY, fp0.z) }).ok || !nearWater)
        return { ok: true, detail: '已在干地' }
      log(`[氧气保命] 站悬空块连通面积${size}格不算岸, 继续找连通陆地`)
    }
    const fp = pos().floored(); const shores = []
    // 先找水面高度再扫岸: 脚在水下数格时按脚扫+2格扫不到水面以上的岸(2026-12-20 08:43真机y57氧气循环上岸连败)
    let surfY = fp.y
    while (surfY < fp.y + 24) { const b = bot.blockAt(new Vec3(fp.x, surfY, fp.z)); if (!b || b.name !== 'water') break; surfY++ }
    for (let dx = -48; dx <= 48; dx++) for (let dz = -48; dz <= 48; dz++) {
      const d2 = dx * dx + dz * dz; if (d2 > 2304) continue
      for (let dy = 2; dy >= -3; dy--) {
        const top = bot.blockAt(new Vec3(fp.x + dx, surfY + dy, fp.z + dz)); const above = bot.blockAt(new Vec3(fp.x + dx, surfY + dy + 1, fp.z + dz)); const above2 = bot.blockAt(new Vec3(fp.x + dx, surfY + dy + 2, fp.z + dz))
        if (top && top.boundingBox === 'block' && !/water|lava|magma|leaves|vine|lily/.test(top.name) &&
            above && (above.name === 'air' || above.name === 'cave_air') && above2 && (above2.name === 'air' || above2.name === 'cave_air')) {
          const score = d2 + dy * dy * 25 // 岸选贴水面低岸, 不选6格高崖游不到
          if (!(dx === 0 && dz === 0)) shores.push({ x: fp.x + dx, y: surfY + dy, z: fp.z + dz, d2, score })
          break }
      }
    }
    if (!shores.length) return { ok: false, detail: '48格内没扫到贴水面干地岸边' }
    shores.sort((a, b) => a.score - b.score)
    // 候选岸过连通陆地门禁: 悬空单块/自己垫的泥土排除, 只留真陆地
    const landShores = []
    for (const s of shores.slice(0, 60)) {
      s.landSize = landSizeAt(s.x, s.y, s.z)
      const dec = shoreLandDecision({ landSize: s.landSize, ownScaffold: ownScaffoldAt(s.x, s.y, s.z) })
      if (dec.ok) landShores.push(s)
      if (landShores.length >= 6) break
    }
    if (!landShores.length) return { ok: false, detail: '48格内只有悬空单块/小岛, 没扫到连通陆地岸边' }
    shores.length = 0; shores.push(...landShores)
    // 2026-12-20 11:50真机溺水死亡80: 只走到距岸0.8格就停、脚仍在水里,
    // 同一岸反复重试3分钟。必须精确踩上岸块中心, 脚下干才算上岸, 失败换下一个候选岸。
    const isDry = () => { const fp2 = pos().floored(); const f = bot.blockAt(fp2); const b = bot.blockAt(fp2.offset(0, -1, 0))
      if (inWaterDecision(f && f.name, null, b && b.name)) return false
      // 脚下干+连通陆地>=12才算上岸, 站悬空泥土不算
      return shoreLandDecision({ landSize: landSizeAt(fp2.x, fp2.y - 1, fp2.z),
        ownScaffold: ownScaffoldAt(fp2.x, fp2.y - 1, fp2.z) }).ok }
    let lastDetail = ''
    for (const shore of shores.slice(0, 6)) {
      if (gen !== generation || !(bot.health > 0)) break
      log(`[氧气保命] 换气后先上岸干地再恢复, 岸距${Math.sqrt(shore.d2).toFixed(0)}格 精确踩上岸块中心失败换岸`)
      await swimToward(new Vec3(shore.x + 0.5, shore.y + 1, shore.z + 0.5), gen, 15000, { toShore: true }).catch(() => {})
      const go = await gotoNear(shore.x + 0.5, shore.y + 1, shore.z + 0.5, 0.45, gen, 12000, { shoreGoto: true }).catch(e => ({ ok: false, detail: e.message }))
      lastDetail = go.detail || String(go.ok)
      if (!isDry()) { // 贴岸边跳不上时手动朝岸块中心跳游2.5秒再验干
        try { await bot.lookAt(new Vec3(shore.x + 0.5, shore.y + 1.6, shore.z + 0.5), true) } catch {}
        bot.setControlState('forward', true); bot.setControlState('jump', true); sprintKey(true)
        await sleep(2500); try { bot.clearControlStates() } catch {}
      }
      const dry = isDry()
      log(`[氧气保命] 上岸结果 dry=${dry} ${lastDetail}`)
      if (dry) { lastShoreAt = Date.now(); return { ok: true, detail: '已上岸干地' } }
    }
    return { ok: false, detail: '上岸未到干地(6个候选岸都试过): ' + lastDetail }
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
        if (r.ok && gen === generation) await moveToShore(gen).catch(e => log('[氧气保命] 上岸出错: ' + e.message))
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
  let hpTrack = { hp: 20, at: Date.now() }; let hpSamples = [] // 掉血速率样本队列4秒滑动窗口
  const reflexTimer = setInterval(async () => {
    try {
      if (!bot.entity || !(bot.health > 0)) return // 出生/死亡血量0不误触发
      // 氧气保命最高优先, 不受下面5秒反射冷却门挡(旧版<=6才跳2.5秒且不打断挖掘/封堵顶天花板):
      // 剩1/3(<=7/20)或深水预测不够上浮时抢占一切水下作业, 补到>=18才恢复(迟滞防抖动)
      const nowMs0 = Date.now() // 必须在氧气块外: 块内const块外引用ReferenceError被catch吞, 300ms保命反射全失效(08:17夜里smelt连挨6+6+6死亡74)
      if (!oxygenBusy) {
        const od = oxygenDecision({ oxygen: bot.oxygenLevel, headInWater: headBlockName() === 'water',
          mode: oxygenMode, now: nowMs0, cooldownUntil: oxygenCooldownUntil,
          prevOxygen: oxygenSample.oxygen, prevAt: oxygenSample.at, depthToAir: depthToAirAbove(), trigger: adaptive.oxygenTrigger })
        if (nowMs0 - oxygenSample.at >= 2000) oxygenSample = { oxygen: bot.oxygenLevel, at: nowMs0 }
        if (od.act === 'surface') { startOxygenRescue(od); return }
      } else return // 上浮换气中, 其他反射不抢方向盘
      hpSamples.push({ hp: bot.health, at: nowMs0 }); hpSamples = hpSamples.filter(x => nowMs0 - x.at <= 4000)
      const hpDropEarly = hpDropWindow(hpSamples, nowMs0, bot.health)
      const hitFresh = lastAttacker && reflexHitFreshDecision({ hitAt: lastAttacker.at, lastDeathAt, now: nowMs0 }).fresh
      const unknownHit = hitFresh && lastAttacker.reaction === 'flee_unknown'
      const playerHit = hitFresh && lastAttacker.type === 'player' &&
        playerFleeDecision({ severity: lastAttacker.severity, hp: bot.health, windowDamage: lastAttacker.windowDamage }).act === 'flee'
      const nearHostileDist = (() => { const h = nearestHostile(10); return h ? h.position.distanceTo(pos()) : null })()
      if (reflexBusy || reflexCooldownDecision({ sinceMs: Date.now() - lastReflexAt, hpDrop: hpDropEarly, hostileDist: nearHostileDist, unknownHit, playerHit }).blocked) return
      if (current && ['flee','fight','eat','sleep','hide'].includes(current.name)) return
      const rangedNear = Object.values(bot.entities || {}).filter(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24)
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))
      const hostile = nearestHostile(10) || rangedNear[0] || null
      const rangedSky = rangedNear.length ? (() => { try { const b = bot.blockAt(rangedNear[0].position.floored()); return b ? b.skyLight : null } catch { return null } })() : null
      const rangedShade = shadeDecision({ skyLight: rangedSky, timeOfDay: bot.time ? bot.time.timeOfDay : null })
      const rangedReflex = rangedNear.length ? rangedReflexDecision({ name: rangedNear[0].name, shaded: rangedShade.shaded,
        dist: rangedNear[0].position.distanceTo(pos()), hp: bot.health, count: rangedNear.length, hpDrop: hpDropWindow(hpSamples, nowMs0, bot.health) }) : { act: null }
      const isNight = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
      const hasStoneSword = bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name))
      const inLava = (() => { const b = bot.blockAt(pos().floored()); return b && b.name === 'lava' })()
      const onFire = !!(bot.entity && bot.entity.metadata && (bot.entity.metadata[0] & 1))
      let act = null; let why = ''
      const nowMs = Date.now()
      const hpDrop = hpDropWindow(hpSamples, nowMs, bot.health)
      if (nowMs - hpTrack.at > 4000 || bot.health > hpTrack.hp) hpTrack = { hp: bot.health, at: nowMs }
      const hostileDist = hostile ? hostile.position.distanceTo(pos()) : 999
      const creeperEnt = Object.values(bot.entities || {}).filter(e => e && e.name === 'creeper' && e.position)
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))[0]
      const creeperReflex = creeperReflexDecision({ creeperDist: creeperEnt ? creeperEnt.position.distanceTo(pos()) : null, oxygenBusy })
      { // 危险点记忆: 远程怪/持械怪/苦力怕近身就记本机, hunt选点排除; 60秒节流防刷盘
        const armedEnt = Object.values(bot.entities || {}).find(e => e && e !== bot.entity && e.position && e.heldItem &&
          dangerArmedDecision({ name: e.name, heldItemName: e.heldItem.name, dist: e.position.distanceTo(pos()) }))
        const dangerEnt = rangedNear[0] || armedEnt || (creeperEnt && creeperEnt.position.distanceTo(pos()) <= 16 ? creeperEnt : null)
        if (dangerEnt && Date.now() - (globalThis.__bbDangerSpotAt || 0) > 60000) {
          globalThis.__bbDangerSpotAt = Date.now()
          const mem = loadMemory()
          mem.dangerSpots = dangerSpotRecord(mem.dangerSpots || [],
            { x: dangerEnt.position.x, z: dangerEnt.position.z, kind: dangerEnt.name }, Date.now())
          saveMemory(mem); log(`[danger] 记危险点 ${dangerEnt.name} 附近, hunt/探索选点排除48格90分钟`)
        }
      }
      const campUnsafeR = ((loadMemory().deathStreak || {}).campUnsafeUntil || 0) > nowMs
      const respawnGrace = campUnsafeR || (lastDeathAt && nowMs - lastDeathAt < 90000)
      if (inLava || onFire || unknownHit || playerHit || creeperReflex.act || rangedReflex.act || (respawnGrace && hostile && (hostileDist < 8 || bot.health < 16 || isNight)) || (bot.health <= adaptive.fleeHp && hostile) || hpDrop >= 3.5 || (hostile && bot.health < adaptive.fightMinHp) || // 重生保命只防贴脸/残血/夜里: 白天满血僵尸9格不打断捡掉落主线(23:41真机); 血低无怪不逃(玩家重打例外playerHit); 苦力怕7格内例外满血也退
        (isNight && hostile && (hostileDist < 8 || !hasStoneSword || bot.health < adaptive.fightMinHp + 2))) {
        // 夜里怪贴脸(<8格)不管血满不满先拉开, 有石剑血>=16改战斗不怂跑
        const hsAll = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 16)
          .map(e => ({ name: e.name, dist: e.position.distanceTo(pos()) }))
        const wetReflex = (() => { const f = bot.blockAt(pos().floored()); const b = bot.blockAt(pos().floored().offset(0, -1, 0)); return inWaterDecision(f && f.name, null, b && b.name) })()
        const cd = combatDecision({ hostiles: hsAll, hp: bot.health, fightMinHp: adaptive.fightMinHp, hasSword: hasStoneSword, inWater: wetReflex,
          hasBow: bot.inventory.items().some(i => i.name === 'bow') && bot.inventory.items().some(i => i.name === 'arrow'),
          hasShield: bot.inventory.items().some(i => i.name === 'shield') })
        act = (() => { const pd = combatPillarDecision({ hostiles: hsAll, pads: scaffoldCount(), hasSword: hasStoneSword, inWater: wetReflex })
          if (pd.act === 'pillar_fight' && !rangedReflex.act) { why = pd.reason; return 'fight' }
          return (!playerHit && !creeperReflex.act && !respawnGrace && cd.act === 'fight' && hpDrop < 3.5 && hostileDist < 10) ? 'fight' : 'flee' })() // 玩家重打只跑不还手; 重生连杀期/苦力怕7格内不打, 先退7格外
        why = inLava ? '岩浆' : onFire ? '着火立刻离火找水/安全方块' : playerHit ? `玩家${lastAttacker.username}重打保命跑开不还手 血${Math.round(bot.health)}` : unknownHit ? lastAttacker.reason : creeperReflex.act ? creeperReflex.reason : rangedReflex.act ? rangedReflex.reason
          : `怪${hostile ? hostile.name : ''}${hostileDist.toFixed(1)}格/血${Math.round(bot.health)}/4秒掉${Math.round(hpDrop)}${hasStoneSword ? '' : '/没石剑'} | ${cd.reason}`
      }
      else if (bot.food <= 6) { // 紧急食物: 有食物吃任何食物; 白天没食物打猎; 夜里没猎物在手边先垫高庇护(09:35夜猎被骷髅射死清零)
        const hasFoodNow = bot.inventory.items().some(i => FOODS.includes(i.name) || EMERGENCY_FOODS.includes(i.name))
        const preyNearReflex = Object.values(bot.entities || {}).some(e => e && e.position &&
          ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name) && e.position.distanceTo(pos()) <= 24)
        act = hasFoodNow ? 'eat' : (isNight && !preyNearReflex ? 'hide' : 'hunt')
        why = `饥饿${bot.food}紧急, ${act === 'eat' ? '吃任何食物保命' : act === 'hide' ? '夜里没猎物先垫高庇护天亮找食' : '没食物立刻打猎采食'}`
      }
      else { const erd = eatReflexDecision({ hp: bot.health, food: bot.food, eatFood: adaptive.eatFood,
          inventory: Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])) })
        if (erd.eat) { act = 'eat'; why = erd.reason } } // 只有生肉不触发: eat拒吃生肉, 反射打断只会把挖石合炉打断空转(01:06真机)
      // flee已卡住冷却(悬崖/树冠移不动)且怪不贴脸没掉血: 反射不再反复派flee占主线, 让develop脱困/发育
      if (act === 'flee' && !creeperReflex.act && fleeStuck && Date.now() < fleeStuck.until &&
          Math.hypot(pos().x - fleeStuck.x, pos().z - fleeStuck.z) < 4 &&
          hostileDist >= 6 && bot.health > 12 && hpDrop < 3.5 && !inLava) {
        lastReflexAt = Date.now(); return
      }
      if (!act) return
      const gate = reflexInterruptDecision({ currentName: current && current.name, currentPlanAction: currentPlan && currentPlan.action,
        y: pos().y, hp: bot.health, inLava, hostileDist, hpDrop, unknownHit, playerHit,
        creeperDist: creeperEnt ? creeperEnt.position.distanceTo(pos()) : null,
        rangedDist: rangedNear.length ? rangedNear[0].position.distanceTo(pos()) : null })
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
          const r = await Promise.race([impl[act](act === 'flee' && playerHit ? { fromPlayer: lastAttacker.username } : {}, gen),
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
        } catch (e) { logCoreCatch('reflex', e); logCoreCatch(act, e); return result(act, false, '保命反射出错: ' + e.message) }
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
    } catch (e) { logCoreCatch('reflex', e); reflexBusy = false; reflexPromise = null; reflexAct = null }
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
      if (bot.isSleeping) {
        if (!globalThis.__bbSleepStartedAt) globalThis.__bbSleepStartedAt = now
        const wd = bedWakeDecision({ isSleeping: true, timeOfDay: bot.time ? bot.time.timeOfDay : null,
          elapsedMs: now - globalThis.__bbSleepStartedAt,
          othersOnline: Object.keys(bot.players || {}).some(n => n !== bot.username),
          currentSkill: current && current.name })
        if (wd.wake) { modeBusy = true; try { await forceWake(wd.reason) } finally { modeBusy = false } return }
      } else globalThis.__bbSleepStartedAt = 0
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
      env: { isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000),
        hostileNear24: Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(p) <= 24),
        inLava: !!(feet && feet.name === 'lava'), onFire: !!(bot.entity && bot.entity.metadata && bot.entity.metadata[0] & 1),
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
      candidates: snap.candidates, env: snap.env, recentHits: hitHistory, now, hostileNear24: Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 24) })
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
        if (now - lastHitChatAt > 600000) {
          const noTease = (() => { try { return (loadMemory().noTeasePlayers || []).includes(name) } catch { return false } })()
          const lines = noTease
            ? [`哎 ${name} 别拍啦, 我干活呢`, `${name} 好啦好啦, 我不闹你, 你也别拍我啦`]
            : [`哎哟 ${name} 你偷袭我`, `嘿 ${name}, 等我发育好了再找你玩`, `${name} 别闹, 我正忙着呢`, `哎 ${name} 拍我干嘛, 我可看见你了`, `${name} 你手速挺快啊, 我都没反应过来`, `吓我一跳 ${name}, 还以为苦力怕来了`]
          if (chatIfPlayers(lines[Math.floor(Math.random() * lines.length)], { key: 'player-tap' })) lastHitChatAt = now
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
        try { const sl = slangLine('hit', now % 997, { hp: bot.health }); if (sl) chatIfPlayers(sl, { key: 'slang-hit' }) } catch {} // 口语语料真调用: 被怪打带一句, hp<=6保命不玩梗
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
    const lastInsultReplyAt = bot.__lastInsultReplyAt || (bot.__lastInsultReplyAt = new Map()) // 与bot.js聊天通道共享回骂冷却, 合并一句后不连发
    const pendingInsult = bot.__pendingInsult || (bot.__pendingInsult = new Map()) // 冷却/残血/死亡时被压下的回骂记下补回, 不装没听见(15:45傻子撞冷却后死亡没回)
    const flushPendingInsult = (user) => {
      const pend = pendingInsult.get(user); if (!pend) return
      if (Date.now() - pend.at > 120000) { pendingInsult.delete(user); return }
      if (!(bot.health > 6) || (bot.players && !bot.players[user])) { pend.timer = setTimeout(() => flushPendingInsult(user), 3000); return }
      pendingInsult.delete(user); lastInsultReplyAt.set(user, Date.now())
      log('[聊天] 补回骂: 刚才冷却/保命/死亡压下的回骂现在补回')
      try { bot.chat(pend.reply) } catch {}
    }
    bot.on('respawn', () => { lastInsultReplyAt.clear(); for (const u of [...pendingInsult.keys()]) setTimeout(() => flushPendingInsult(u), 2500) }) // 死亡重生清冷却, 待补回骂重生后补回
    // 玩家说别闹/别拍: 立刻停调皮并记住该玩家不喜欢被闹(以后对他只礼貌回应)
    bot.on('chat', (user, msg) => {
      try {
        if (!user || user === bot.username) return
        // 玩家先骂才回骂; 骂+问在干嘛/状态先答再骂合并一句不报坐标, 骂+其他问题不抢答防连发
        const ins = mergedInsultAnswerDecision(msg, { hp: bot.health, food: bot.food,
          action: (currentPlan && currentPlan.action) || (current && current.name),
          lastReplyAt: lastInsultReplyAt.get(user) || 0 })
        if (ins.reply) { if (ins.insultIncluded) lastInsultReplyAt.set(user, Date.now()); log(`[聊天] ${ins.reason}`); try { bot.chat(ins.reply) } catch {}; return }
        if (ins.suppress) return
        if (ins.insult) { // 识别到骂但冷却/残血压下: 记下待补, 冷却到/重生后补回一句
          const wait = Math.max(1500, 6000 - (Date.now() - (lastInsultReplyAt.get(user) || 0)) + 300)
          const prev = pendingInsult.get(user); if (prev && prev.timer) clearTimeout(prev.timer)
          const reply = INSULT_REPLY_LINES[Math.abs(user.length + msg.length) % INSULT_REPLY_LINES.length]
          pendingInsult.set(user, { at: Date.now(), reply, timer: setTimeout(() => flushPendingInsult(user), wait) })
          log(`[聊天] 识别玩家骂人未立即回(${ins.reason}), 记下待补回骂`)
          return
        }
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
      if (descendActive || (current && ['bridge', 'pillar', 'sneak', 'mine', 'craft', 'descend'].includes(current.name))) return // descend受控下降自带落点决策, 防掉洞急停会把人钉在崖边走不下去(2026-12-18树冠descend被develop外层名误拦循环); develop/hunt/collect/flee 也防掉洞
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
        log(`[sneak] 原因=edge_stop ${danger}, 急停潜行不盲走`)
        // 不清寻路目标: movements 本就不规划跳崖路径, 刹车后让寻路器自己绕; 手动冲刺靠清按键停
        bot.clearControlStates(); bot.setControlState('sneak', true); bot.setControlState('back', true)
        setTimeout(() => { try { bot.clearControlStates() } catch {} }, 700)
      }
    } catch {}
  }, 150)
  if (edgeTimer.unref) edgeTimer.unref()

  // 潜行看门狗: 非白名单技能潜行超1秒强制松开+日志, 杜绝莫名下蹲残留
  let sneakSince = 0
  const sneakTimer = setInterval(() => {
    try {
      const sneaking = bot.controlState && bot.controlState.sneak
      if (!sneaking) { sneakSince = 0; return }
      if (!sneakSince) sneakSince = Date.now()
      const allowed = current && ['bridge','sneak','flee'].includes(current.name)
      if (!allowed && Date.now() - sneakSince > 1000) {
        log(`[sneak] 强制松开莫名潜行(技能=${current ? current.name : '无'} 持续${Math.round((Date.now()-sneakSince)/1000)}秒)`)
        bot.setControlState('sneak', false); sneakSince = 0
      }
    } catch {}
  }, 500)
  if (sneakTimer.unref) sneakTimer.unref()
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
  const instantRecords = {}; const rejectLogState = {} // 瞬间返回熔断+拒绝日志节流(13:45刷8.2GB根因修复)
  function logReject (key, msg) {
    const d = throttledLogDecision(rejectLogState, key)
    if (d.log) log(msg + (d.suppressed ? ` (10秒内已抑制${d.suppressed}次同类拒绝/瞬间返回)` : ''))
  }
  // 拒绝统一出口: 日志10秒节流 + 结果quiet不逐条刷 + 延迟退避返回(调用方紧循环被节流)
  function rejectResult (name, key, detail, args) {
    const bypass = !!(args && (args.playerCommand || args.force || args.urgent || args._resume))
    const rec = bypass ? null : recordInstantReturn(instantRecords, instantKeyOf(name, args), 0, 'fail')
    logReject(key, `[task-lock] ${detail}`)
    const r = result(name, false, detail, { quiet: true })
    if (!rec || !rec.waitMs) return r
    return new Promise(res => setTimeout(() => res(r), rec.waitMs))
  }
  function drainQueue () {
    if (!queued || current) return
    const q = queued; queued = null
    log(`[skill] 排队技能开始 ${q.name}`)
    run(q.name, q.args).then(q.resolve, q.resolve)
  }
  function run (name, args = {}) { globalThis.__bbLastAction={skill:name,at:Date.now()}; // Q5 flying证伪记最后技能
    // 非 async: 重复派发直接返回同一 promise 合并
    if (name === 'stop') {
      stop()
      return result(name, true, '已停下, 排队技能已取消')
    }
    if (!impl[name]) return rejectResult(name, 'unknown:' + name, '未知技能, 可用: ' + CATALOG.map(c => c.name).join(','), args)
    // 未进服/未重生守卫(spawned=false): 不执行不空转, 退避等重生(13:28 spawned=False空转)
    if (!bot.entity || !(bot.health > 0))
      return rejectResult(name, 'spawned:' + name, `未进服/未重生(spawned=false), ${name}未执行, 退避等重生不空转`, null)
    // 瞬间返回熔断门: 上次同技能瞬间返回未过退避期, 延迟到退避结束才返回拒绝(不延长退避, 到期后正常派发有机会真跑)
    {
      const nearHostile = Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) < 24)
      const bypass = !!(args && (args.playerCommand || args.force || args.urgent || args._resume)) ||
        (name === 'flee' && (nearHostile || bot.health <= 12)) || (name === 'eat' && bot.food != null && bot.food <= 6)
      const gate = instantBackoffDecision(instantRecords, instantKeyOf(name, args), Date.now(), { bypass })
      if (gate.blocked) {
        logReject('instant:' + name, `[task-lock] ${gate.reason}`)
        const r = result(name, false, gate.reason, { quiet: true })
        return new Promise(res => setTimeout(() => res(r), gate.waitMs))
      }
    }
    const cdGate = taskCooldownDecision(taskCooldowns, name, args)
    if (cdGate.blocked) return rejectResult(name, 'cooldown:' + name, cdGate.reason + '(冷却中未执行)', args)
    if (reflexBusy && reflexPromise && name === reflexAct) {
      logReject('reflex-dup:' + name, `[skill] 保命反射 ${name} 执行中, 重复派发合并, 不并发`)
      return reflexPromise
    }
    // 血/饥饿紧急先保命找食, AI派睡觉只会打断hunt空转等死(2026-12-17血1饥饿5反复sleep教训); 玩家明确指令除外
    if (name === 'sleep' && !(args && args.playerCommand) && bot.entity &&
        ((bot.food != null && bot.food <= 6) || (bot.health != null && bot.health > 0 && bot.health <= 8))) {
      return rejectResult(name, 'sleep-gate', `拦截 sleep: 血${Math.round(bot.health || 0)}饥饿${bot.food}紧急, 先吃东西/找食保命不睡觉`, args)
    }
    // 氧气保命上浮/上岸中锁定(2026-12-20 06:56真机: 上岸途中面板派develop打断goto, 又回水里循环)
    if (oxygenBusy && !(args && args.playerCommand)) {
      return rejectResult(name, 'oxygen-lock:' + name, `任务锁定: 氧气保命没做完, ${name}未执行, 上岸后恢复`, args)
    }
    // 保命反射执行中锁定: 普通技能拒绝不排队, 做完保命再重新决策, 不来回跳
    // (13:28-13:45 flee反射占用时调用方紧循环派develop瞬间拒绝刷8.2GB: 拒绝延迟退避+日志节流)
    if (reflexBusy && reflexAct && name !== reflexAct && skillPriority(name, args) < 3 && !(args && args.playerCommand)) {
      return rejectResult(name, 'reflex-lock:' + name, `任务锁定: 保命反射${reflexAct}没做完, ${name}未执行, 做完再重新决策`, args)
    }
    // 庇护门禁: 主线/面板派flee不抢占正在挖洞垫高的respawn_safe/hide(02:40连死根因, 见shelterFleeGateDecision);
    // 玩家指令/贴脸/苦力怕<7格仍放行。拒绝带退避, 调用方不紧循环刷派发。
    if (name === 'flee' && current && current.name === 'develop' && !(args && (args.playerCommand || args.force || args.fromPlayer))) {
      const hGate = nearestHostile(16)
      const cGate = Object.values(bot.entities || {}).filter(e => e && e.name === 'creeper' && e.position)
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))[0]
      const sg = shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: currentPlan && currentPlan.action,
        hostileDist: hGate ? hGate.position.distanceTo(pos()) : null,
        creeperDist: cGate ? cGate.position.distanceTo(pos()) : null })
      if (sg.block) return rejectResult(name, 'shelter-flee-gate', `任务锁定: ${sg.reason}, flee未执行庇护做完再决策`, args)
    }
    const decision = dispatchDecision(current && current.name, name, args, currentPlan && currentPlan.action)
    if (decision === 'duplicate') {
      logReject('duplicate:' + name, `[skill] ${name} 已在执行, 重复派发合并, 不打断`)
      return current.promise
    }
    if (decision === 'locked') {
      return rejectResult(name, 'locked:' + name, `任务锁定: ${current.name}没做完, ${name}未执行, 做完/失败/超时后再重新决策`, args)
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
        recordInstantReturn(instantRecords, instantKeyOf(name, entry.args), Date.now() - entry.startedAt, r.verdict || (r.ok ? 'success' : 'fail')) // 瞬间partial/noop/fail熔断, 长跑/success清零
        const evidence = evidenceText(snapBefore, evidenceSnapshot())
        behaviorLog(r.ok ? '完成' : '失败', name, `${r.detail} 证据=${evidence}`)
        return result(name, r.ok, r.detail, { verdict: r.verdict, evidence })
      } catch (e) {
        logCoreCatch(name, e) // flee/eat/smelt等核心技能出错计数节流
        recordTaskOutcome(taskCooldowns, name, args, false)
        recordInstantReturn(instantRecords, instantKeyOf(name, entry.args), Date.now() - entry.startedAt, 'fail')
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

  return { run, stop, state, catalog: CATALOG, current: () => current, vehicleState: () => checkVehicleState('外部查询'), dismountVehicle, moveToShore: () => moveToShore(generation) }
}

module.exports = { attach, CATALOG,
  _test: { chestAccessDecision, chestPlanGate, storeTargetDecision, classifyItem, keepCount, depositPlan, inventorySummary, itemsText,
    recordChestInMemory, chestSummaryOrder, chestItemsForPlan, findChestsForItem, retrieveFoodOrder, retrieveFoodPick, bedsideChestList, retrieveFoodProofDecision, safetyArbiterDecision, mainAnchorDecision, huntLeashDecision, flyingKickLogDecision, HUNT_LEASH, RETRIEVE_FOODS, noPathEscapeDecision, maxDropTightenDecision, retrieveApproachPlan, manualStepDirs, digLeavesOnlyBlock, developPlan, developPlanRaw, retrieveFailActive, retrieveFailRecord, feasibleSet, developEarlyStageCheck, DEVELOP_EARLY_STAGES, mainlineProgress, progressScore, progressAuditDecision, treeColsMerge, axeBootstrapDecision, wholeTreeDecision, treeConnectedLogs, trenchEscapeDecision, digLineClear, digGate, digCheck, digDetourSpots, digDetourDecision, pickTierOf, requiredPickTier, pickaxeGateDecision, classifyDeath, deathLesson, mergeLesson, deathThresholds, classifyHitSource, playerFleeDecision, heldKindOf, attackerText, creeperReflexDecision, rangedReflexDecision, combatPillarDecision, burrowGateDecision, burrowShieldDecision, naturalCaveDecision, shadeDecision, hpDropWindow, coverSpotPick, coverHideDecision, combatDecision, weaponAttackSpeed, attackCharge, attackChargeWaitMs, chargeSwitchDecision, critGate, attackMoveDecision, combatThrottleDecision, CRIT_CHARGE_MIN, mineMethod, orePickable, mineDepthDecision, mineRegularDecision, veinDigDecision, ORE_PRIORITY, stoneKitPlan, dryExposedTarget, craftTablePlan, bedCraftPlan, tableSpotPick, dispatchDecision, skillPriority, TASK_STATES, taskStateOf, taskCooldownKey, taskCooldownDecision, recordTaskOutcome, instantBackoffWaitMs, instantKeyOf, recordInstantReturn, instantBackoffDecision, throttledLogDecision, INSTANT_RETURN_MS, collectWhitelistDecision, stuckWatchdogDecision, chestCategory, CHEST_CATEGORIES, campPlaceOf, hasCampPlace, campBuiltOf, campColumnFlat, campBuiltDecision, campAestheticDecision, campMaterialPick, scaffoldRecordDecision, scaffoldCleanupDecision, scaffoldHeuristicDecision, campBedOf, recordCampBed, storeAnchorOf, storeAnchorChoice, chestSpotCandidateOk, chestSpotClearableOk, campChestOffsets, chestStoreDecision, campChestCandidates, emptyCampChestReclaimList, CAMP_CHEST_SLOTS, cookedFoodCount, foodReserveStatus, travelGate, homeStatus, buildGate, protectedSpots, nearHome, mineSitePlan, isProtectedPos, isManMadeBlock, isNaturalDigBlock, mineSupplyGate, equippedItems, mergeEquippedIntoMap, torchPlanDecision, mineEntrancePlan, ensureMineRegistry, mineFinishReason, mineLayerPlan, patchMaterial, classifyLeak, leakDecision, patchPriority, MINE_PATCH_MATERIALS, furnaceRecord, furnaceDue, furnaceBusyDecision, upsertFurnace, fuelCountFor, fuelCapacity, fuelPlan, smeltFuelDecision, furnaceInterruptDecision, cookBatchDecision, leafForageDecision, huntSearchCandidates, huntSearchPick, huntPreySpotPick, dangerSpotRecord, dangerSpotNear, dangerActiveDecision, dangerArmedDecision, skillFallbackDecision, SKILL_FALLBACK, huntStepTarget, huntPreyAllowed, duplicateToolPlan, craftDuplicateGate, huntEmergencyPlan, huntReturnCampFirstDecision, forageScanDecision, forageTriedAfterMove, huntRelocateDecision, huntExploreDecision, campSignalDecision, relocateCampDecision, dawnWindowDecision, ironShieldGateDecision, coreCatchDecision, CORE_CATCH_PATHS, BEDSIDE_CHEST_RADIUS, storeFoodDecision, bedPlaceDecision, respawnEscapeDecision, retrieveFoodDecision, rebuildWoodToolsDecision, campChestFoodOf, zeroProgressDecision, zeroProgressKey, zeroProgressGain, stoneStairRelocateDecision, retrieveFoodReachable, zeroCooldownReplacement, inWaterDecision, waterReentryDecision, gotoWaterStuckDecision, shoreShelterDecision, landComponentSize, shoreLandDecision, mojibakeChatDecision, preyBlacklistPrune, preyBlacklisted, preyBlacklistAdd, PREY_BLACKLIST_TTL_MS, KEEP_COOKED, eatCookedDecision, eatReflexDecision, lowHpGatherDecision, lowHpNoFoodDecision, armedFaceDecision, huntGateDecision, huntRangedGateDecision, huntHostileGateDecision, huntChaseAbortDecision, campWoolHuntDecision, reserveWorkGateDecision, reflexResumeDecision, fleeLegPlan, fleeStuckDecision, fleeNoProgressDecision, junkExcess, dropWorthPicking, JUNK_CAPS, stoneCollectFallbackPlan, chestLootPlan, armorScore, armorPlan, enchantLevels, armorContextFrom, armorContextBonus, holdArmorContext, PLACE_CATEGORIES, placeCategoryOf, recordPlace, findPlaces, recordRoute, findRoute, routeGate, woolForBed, cleanChatText, chatCategory, chatGate, slangLine, SLANG_LINES, playerInsultDecision, INSULT_REPLY_LINES, mergedInsultAnswerDecision, activityTextOf,
    migrateHome, homeLoopDecision, houseMaterialGate, houseSiteCheck, houseCompleteness, shelterGate, skillTimeoutMs, reflexTimeoutMs, interruptWrapDecision, HOUSE_NEEDS,
    goHomeReasonKey, goHomeCooldown, recordGoHomeFailure, clearGoHomeFailure, valuableHomeReason, collectSearchRadius, GO_HOME_COOLDOWN_MS, VALUABLE_HOME_MIN,
    invDiff, verdictCount, judgeSnapshot, judgeTransfer, evidenceText,
    campClosureDecision, sleepWaitDecision, bedWakeDecision, blockedChatDecision, chatCategory, chatGate, nightShelterDecision, huntWaterSegmentDecision, huntReturnCampDecision, huntReturnDetourTarget, combatWeaponReady, armedHeldItem, furnacePrereqDecision, campUnreachableRelocateDecision, knownBedSleepDecision, lowHpChestFoodDecision, pillarTopDecision, burrowShelterDecision, burrowResultDecision, hideShelteredDecision, respawnShelterDecision, pillarPlaceDecision, deathDropClearDecision, deathDropValueDecision, deathDropRecoverDecision, reflexInterruptDecision, reflexCooldownDecision, reflexHitFreshDecision, shelterFleeGateDecision, huntZeroIncrementDecision, orePreemptDecision, deathStreakUpdate, respawnSafetyDecision, oxygenDecision, airExitScore, chooseAirExit, airPocketKind, isDiggableCeiling, OXYGEN_MAX, OXYGEN_TRIGGER, OXYGEN_RECOVER, OXYGEN_EMERGENCY, modeDecision, smoothLookStep, lookAngles, wrapAngle, sprintDecision, followOffset, followStandPoint, CRITICAL_SKILLS, fallVerdict, fallDamageFor, movementsConfig, bridgeDecision, sneakDecision, SNEAK_ALLOWED, nightActivityDecision, scanLanding, LANDING_HAZARDS, vehicleStaleDecision, descentDecision, waterDropReflexDecision, waterPlaceableLanding } }
