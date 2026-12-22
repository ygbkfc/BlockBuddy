'use strict'
/* SayCan/CEDAR 可行集: 软件先算可行性, 危险/不可行动作根本不进候选集,
 * 模型只在可行候选里做选择题。纯函数, 面板(server.js)与技能库(skills.js)共用同一口径。
 * 效用评分(Utility AI): 候选带 utility 分排序, 当前动作惯性加分防抖;
 * 行为树优先级: 保命(flee/eat/hide) > 玩家陪玩 > 储备(hunt) > 发育(develop/mine/collect)。 */
const RANGED = new Set(['skeleton', 'stray', 'pillager', 'witch', 'blaze', 'ghast', 'drowned'])
const OUTDOOR = new Set(['hunt', 'travel', 'mine', 'mine_system', 'collect', 'collect_log',
  'collect_stone', 'farm', 'build', 'build_blueprint', 'goto', 'wander', 'follow', 'come'])
const PICK_TIER = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 }
const ORE_PICK_TIER = { coal_ore: 1, copper_ore: 2, iron_ore: 2, gold_ore: 3, redstone_ore: 3,
  lapis_ore: 2, emerald_ore: 3, diamond_ore: 3, ancient_debris: 4 }
function pickTierOfInv (inv = {}) {
  let tier = 0
  for (const n of Object.keys(inv)) {
    const m = n.match(/^(\w+)_pickaxe$/)
    if (m && inv[n] > 0) tier = Math.max(tier, PICK_TIER[m[1]] || 0)
  }
  return tier
}
function hasWeaponInv (inv = {}) {
  return Object.keys(inv).some(n => /_(sword|axe)$/.test(n) && inv[n] > 0)
}
function cookedOfInv (inv = {}) {
  return Object.entries(inv).filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n))
    .reduce((a, [, c]) => a + (Number(c) || 0), 0)
}
function normalize (st = {}) {
  const inv = st.inventory || {}
  const hostiles = Array.isArray(st.hostiles) ? st.hostiles : []
  const dists = hostiles.map(h => h && h.dist != null ? Number(h.dist) : null).filter(d => d != null)
  const rangedDists = hostiles.filter(h => h && RANGED.has(h.name))
    .map(h => h.dist != null ? Number(h.dist) : null).filter(d => d != null)
  return {
    hp: st.hp == null ? 20 : Number(st.hp),
    food: st.food == null ? 20 : Number(st.food),
    isNight: !!st.isNight,
    timeOfDay: st.timeOfDay == null ? null : Number(st.timeOfDay),
    hostileDist: st.hostileDist != null ? Number(st.hostileDist)
      : dists.length ? Math.min(...dists) : (st.hostileNear ? 12 : null),
    rangedDist: st.rangedDist != null ? Number(st.rangedDist)
      : rangedDists.length ? Math.min(...rangedDists) : (st.ranged24 ? 20 : null),
    hostileCount: st.hostileCount != null ? Number(st.hostileCount) : hostiles.length,
    creeperClose: !!st.creeperClose || hostiles.some(h => h && h.name === 'creeper' && h.dist != null && h.dist <= 7),
    preyNear: !!st.preyNear,
    campUnsafe: !!st.campUnsafe || (st.campUnsafeUntil != null && Date.now() < st.campUnsafeUntil),
    underground: !!st.underground || (st.y != null && Number(st.y) < 55),
    cooked: st.cooked != null ? Number(st.cooked) : cookedOfInv(inv),
    chestFood: st.chestFood == null ? null : Number(st.chestFood),
    hasFood: st.hasFood != null ? !!st.hasFood
      : Object.keys(inv).some(n => /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie|rotten_flesh)/.test(n) && inv[n] > 0),
    pickTier: st.pickTier != null ? Number(st.pickTier) : pickTierOfInv(inv),
    hasWeapon: st.hasWeapon != null ? !!st.hasWeapon : hasWeaponInv(inv),
    currentSkill: st.currentSkill ? (st.currentSkill.name || st.currentSkill) : (st.current || ''),
    inventory: inv
  }
}
/* 单个动作可行性: 返回 {feasible, reason}。args.ore 决定挖矿镐等级门槛。 */
function actionFeasibility (skill, args = {}, st = {}) {
  const c = normalize(st)
  const no = reason => ({ feasible: false, reason })
  const yes = { feasible: true, reason: '' }
  if (!skill) return yes // 留空=继续当前
  if (skill === 'stop' || skill === 'flee' || skill === 'develop' || skill === 'hide' ||
      skill === 'organize' || skill === 'equip' || skill === 'respawn_safe' || skill === 'escape_up') return yes
  if (skill === 'eat') {
    if (!c.hasFood) return no('背包没食物, eat 不进候选')
    // 2026-12-19 21:20真机: 饥饿20血20夜里可行集改派eat noop约15次/秒空转挡hide/烤肉
    if (c.food >= 18) return no(`饥饿${c.food}已能自然回血, eat 不进候选防noop空转`)
    const onlyRotten = !Object.keys(c.inventory).some(n => n !== 'rotten_flesh' &&
      /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie)/.test(n) && c.inventory[n] > 0)
    if (onlyRotten && c.food > 6 && c.hp > 12) return no('只有腐肉且不紧急, eat 不进候选防饥饿效果')
    return yes
  }
  // 有怪贴身/远程怪在射程: 所有外出作业不生成, 只剩保命与营地内动作
  const monsterClose = c.hostileDist != null && c.hostileDist <= 12
  const rangedClose = c.rangedDist != null && c.rangedDist <= 24
  if (OUTDOOR.has(skill) && (monsterClose || rangedClose)) {
    // 例外: 猎物手边近猎(不搜索)且血够、无远程怪
    if (!(skill === 'hunt' && c.preyNear && !rangedClose && c.hp > 8 && args.nearOnly)) {
      return no(`${rangedClose ? '远程怪24格内' : '怪12格内贴身'}, 外出动作 ${skill} 不进候选, 先保命撤/躲`)
    }
  }
  if (skill === 'hunt') {
    // 饥饿<=2没食物离天亮还远: hide等天亮必饿到掉血(2026-12-21 12:08真机饥饿0血20->5),
    // 紧急夜猎放行搏一把(怪贴身/远程怪仍被上面外出规则拦先保命); 天亮临近仍躲
    const starveEmergency = c.food <= 2 && !c.hasFood && (c.timeOfDay == null || c.timeOfDay < 21500)
    if (c.isNight && !args.nearOnly && !starveEmergency) return no('夜里远猎不进候选, 猎物手边近猎走 develop')
    if (c.isNight && !c.preyNear && !starveEmergency) return no('夜里猎物不在手边, hunt 不进候选')
    if (c.hp <= 8 && !c.preyNear && c.food > 6 && (c.isNight || (c.hostileDist != null && c.hostileDist <= 24) || !c.hasWeapon || c.hasFood)) return no(`血${Math.round(c.hp)}残血远猎不进候选, 先回血/取箱/躲藏`) // 白天无怪有武器没食物: 近猎采食补血, 不hide饿死
    if (c.hp <= 4 && !c.preyNear && !starveEmergency && (c.isNight || (c.hostileDist != null && c.hostileDist <= 24) || !c.hasWeapon)) return no(`血${Math.round(c.hp)}极残猎物不在手边, hunt 不进候选`) // 猎物手边近猎采食不双排除(16:28死亡91)
    if (c.underground) return no('地下没动物, hunt 不进候选, 先回地面')
    if (!c.hasWeapon && c.food > 6 && c.hp < 16 && !(c.hp <= 12 && c.preyNear && !c.hasFood)) return no('没武器且血不满, 空手打猎不进候选, 先做木剑/石剑再猎') // 残血无食猎物手边近猎例外
    return yes
  }
  if (skill === 'mine' || skill === 'mine_system') {
    const ore = String(args.ore || args.item || 'iron_ore')
    const need = ORE_PICK_TIER[ore] || 2
    if (c.pickTier < need) return no(`没够等级的镐(现${c.pickTier}级需${need}级), 挖${ore}不进候选`)
    if (c.hp <= 8) return no(`血${Math.round(c.hp)}残血下矿不进候选`)
    if (c.cooked < 16 && skill === 'mine_system') return no(`熟食${c.cooked}/16没达标, 矿井不进候选先储备`)
    return yes
  }
  if (skill === 'collect_stone' && c.pickTier < 1) return no('没镐挖石不进候选, 先砍树做木镐')
  if ((skill === 'collect_log' || skill === 'collect') && c.hp <= 4 && !(!c.isNight && !c.hasFood && !c.hasWeapon && c.food < 18 && (c.hostileDist == null || c.hostileDist > 24) && (c.rangedDist == null || c.rangedDist > 24))) return no(`血${Math.round(c.hp)}极残, 外出收集不进候选`) // 白天无怪残血无食无武器砍树合剑是唯一出口, 不与hunt双排除
  if (skill === 'travel') {
    if (c.cooked < 16) return no(`熟食${c.cooked}/16没达标, travel 不进候选`)
    if (c.chestFood != null && c.chestFood < 32) return no(`食物箱${c.chestFood}/32没达标, travel 不进候选`)
    if (c.isNight) return no('夜里赶路不进候选')
    if (c.hp < 16) return no(`血${Math.round(c.hp)}没回满, travel 不进候选`)
    return yes
  }
  if (skill === 'fight') {
    if (!c.hasWeapon) return no('没武器, fight 不进候选')
    if (c.hp < 16) return no(`血${Math.round(c.hp)}<16, fight 不进候选先撤`)
    if (c.creeperClose) return no('苦力怕贴脸, fight 不进候选先拉开')
    if (c.hostileCount >= 3) return no('怪太多, fight 不进候选先撤')
    if (rangedClose) return no('远程怪在射程, fight 不进候选先找掩体')
    return yes
  }
  if (skill === 'sleep' || skill === 'camp' || skill === 'go_home' ||
      skill === 'store' || skill === 'retrieve' || skill === 'retrieve_material' || skill === 'inspect_chest') {
    if (c.campUnsafe) return no('重生点不安全10分钟内, 回营地/取箱类动作不进候选, 先远离危险区')
    if (rangedClose) return no('远程怪24格内守箱/营地, 取材料回营地不进候选先撤换场')
    if (skill === 'sleep' && !c.isNight) return no('白天睡不了, sleep 不进候选')
    if (monsterClose && skill !== 'go_home') return no('怪贴身, 营地作业不进候选先保命')
    return yes
  }
  if ((skill === 'build' || skill === 'build_blueprint') && (c.isNight || c.hp < 16 || c.cooked < 16)) {
    return no('夜里/残血/储备没达标, 工程不进候选')
  }
  if ((skill === 'follow' || skill === 'come') && c.hp <= 8) return no(`血${Math.round(c.hp)}残血, 跟随外出不进候选先保命`)
  return yes
}
const UTILITY_BASE = { flee: 100, eat: 92, hide: 88, respawn_safe: 96, escape_up: 90,
  hunt: 75, develop: 60, sleep: 65, camp: 62, go_home: 62, follow: 80, come: 80,
  fight: 55, mine: 50, mine_system: 50, collect_log: 58, collect_stone: 58, collect: 55,
  craft: 64, smelt: 63, organize: 45, store: 45, retrieve: 66, travel: 40, farm: 52 }
/* 候选集过滤+效用排序: 输入候选 [{skill,args,priority,reason}], 输出只含可行候选。
 * utility = 优先级(或基础效用) + 当前动作惯性8(防抖) ; excluded 记录被排除的及原因供审计。 */
function feasibleCandidates (candidates = [], st = {}) {
  const c = normalize(st)
  const feasible = []
  const excluded = []
  for (const cand of candidates) {
    const f = actionFeasibility(cand.skill, cand.args || {}, st)
    if (!f.feasible) { excluded.push({ skill: cand.skill, reason: f.reason }); continue }
    const base = cand.priority != null ? cand.priority : (UTILITY_BASE[cand.skill] || 50)
    const inertia = cand.skill && cand.skill === c.currentSkill ? 8 : 0
    feasible.push({ ...cand, utility: base + inertia })
  }
  feasible.sort((a, b) => b.utility - a.utility)
  return { feasible, excluded }
}
module.exports = { actionFeasibility, feasibleCandidates, normalize, pickTierOfInv, UTILITY_BASE }
