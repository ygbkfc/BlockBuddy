'use strict'
/* 参考汇编落地补件(2026-12-18全文对照): DEPS代价标签 / LARP性格权重 /
 * WISE顺手候选 / MineNPC指代消解+计划预览 / 结构化三档降级 /
 * 上下文预算 / Ratchet经验贡献退休。纯函数, 面板与单测共用。 */
const PERSONALITY_WEIGHTS = {
  playful: { follow: 4, hunt: 2, fight: 1, develop: 0, sleep: -2, flee: 0 },
  steady: { flee: 5, eat: 4, sleep: 3, go_home: 3, fight: -4, hunt: -1 },
  chatty: { follow: 8, come: 6, develop: -3, mine: -3, hunt: -2 },
  quiet: { develop: 5, collect_log: 3, mine: 3, follow: -2, sleep: 1 }
}
const SKILL_MINUTES = { flee: 1, eat: 1, follow: 3, come: 2, hunt: 6, develop: 4, sleep: 1,
  store: 3, organize: 2, retrieve: 3, inspect_chest: 2, go_home: 4, travel: 5, fight: 2, mine: 8, collect_log: 4 }
function candidateCost (cand, st = {}) {
  const skill = cand.skill || ''
  const hostiles = Array.isArray(st.hostiles) ? st.hostiles : []
  const nearest = hostiles.length ? Math.min(...hostiles.map(h => h.dist == null ? 99 : h.dist)) : null
  const danger = skill === 'flee' || skill === 'eat' ? 0
    : nearest == null ? (st.isNight ? 2 : 0) : nearest <= 8 ? 9 : nearest <= 16 ? 6 : nearest <= 24 ? 3 : 1
  const inv = st.inventory || {}
  const missing = []
  if (skill === 'hunt' && !Object.keys(inv).some(n => /_(sword|axe)$/.test(n) && inv[n] > 0)) missing.push('武器')
  if ((skill === 'mine' || skill === 'collect_stone') && !Object.keys(inv).some(n => /_pickaxe$/.test(n) && inv[n] > 0)) missing.push('镐')
  if (skill === 'eat' && !Object.keys(inv).some(n => /^(cooked_|bread|apple|carrot)/.test(n) && inv[n] > 0)) missing.push('食物')
  const animals = Array.isArray(st.animals) ? st.animals : []
  const distance = skill === 'hunt' && animals.length ? Math.min(...animals.map(a => a.dist == null ? 48 : a.dist))
    : skill === 'follow' || skill === 'come' ? 8 : skill === 'travel' ? 64 : 12
  return { distance: Math.round(distance), missing, danger, minutes: SKILL_MINUTES[skill] || 4 }
}
function enrichCandidates (candidates = [], st = {}, personality = 'playful') {
  const w = PERSONALITY_WEIGHTS[personality] || {}
  return candidates.map(c => {
    const cost = candidateCost(c, st)
    const personalityBonus = w[c.skill] || 0
    const utility = Math.round(((c.utility != null ? c.utility : c.priority || 0) +
      personalityBonus - cost.danger - cost.missing.length * 6 - Math.min(6, cost.distance / 16)) * 10) / 10
    return { ...c, cost, personalityBonus, utility,
      costText: `约${cost.distance}格/约${cost.minutes}分钟/危险${cost.danger}/10${cost.missing.length ? '/缺' + cost.missing.join('、') : ''}` }
  }).sort((a, b) => b.utility - a.utility)
}
/* WISE机会式调度: 路上顺手资源只生成低优先级候选, 不抢保命/主线 */
function opportunisticCandidates (st = {}) {
  const out = []
  const animals = (st.animals || []).filter(a => a.dist != null && a.dist <= 16)
  if (animals.length && !st.isNight) out.push({ skill: 'hunt', args: { count: 2 }, priority: 38,
    reason: `顺手: ${animals[0].name || '动物'}在${Math.round(animals[0].dist)}格内, 路过猎一只补储备`, opportunistic: true })
  const blocks = (st.nearbyBlocks || st.blocks || []).filter(b => /coal_ore|iron_ore/.test(b.name || '') && (b.dist == null || b.dist <= 10))
  if (blocks.length) out.push({ skill: 'mine', args: { ore: blocks[0].name }, priority: 36,
    reason: `顺手: 露头${blocks[0].name}在手边, 工具够就挖走不绕路`, opportunistic: true })
  return out
}
/* MineNPC指代消解: 那个箱子/这个东西槽位未绑定时只问一句, 列候选不自己猜 */
function resolveReference (message, opts = {}) {
  const s = String(message || '')
  const chests = opts.chests || []
  if (/(那个|这个|那只|这只).{0,4}箱子|箱子里.{0,6}(拿|取)|去箱子(拿|取)/.test(s)) {
    const named = chests.filter(c => c.category && s.includes(c.category))
    if (named.length === 1) return { bound: true, kind: 'chest', target: named[0], question: '' }
    if (chests.length === 1) return { bound: true, kind: 'chest', target: chests[0], question: '' }
    const labels = chests.slice(0, 4).map((c, i) => `${i + 1}号${c.category || '储物'}箱`)
    return { bound: false, kind: 'chest', target: null,
      question: labels.length ? `你说哪个箱子呀? 我记着${labels.join('、')}, 报个号我去拿` : '我还没记着箱子在哪, 你带我去指一下?' }
  }
  if (/(拿|取|给我).{0,6}(那个|这个|它)/.test(s) && !opts.item) {
    return { bound: false, kind: 'item', target: null, question: '拿哪个呀? 说个名字我去箱子里找' }
  }
  return { bound: true, kind: '', target: null, question: '' }
}
/* MineNPC计划预览: 3-5步五字段(目标/步骤/前置/验收/失败换法) */
function planPreview (goal, steps = []) {
  const list = steps.slice(0, 5)
  return { goal: String(goal || ''), steps: list.map((s, i) => ({
    n: i + 1, action: s.action || s.skill || '', precondition: s.precondition || '无',
    verify: s.verify || '看背包/方块变化证据', fallback: s.fallback || '失败换方法不空转' })) }
}
/* 结构化三档降级: JSON -> ACTION=n编号 -> 无效(本地兜底) */
function parseActionNumber (text, candidates = []) {
  const m = String(text || '').match(/ACTION\s*=\s*(\d+)/i)
  if (!m) return null
  const idx = Number(m[1]) - 1
  const c = candidates[idx]
  if (!c) return null
  return { skill: c.skill || '', args: c.args || {}, reply: '', via: 'action-number' }
}
/* 上下文预算: 危险/最新指令/选项/格式置尾不裁, 中间知识记忆按预算裁 */
function applyContextBudget (parts = {}, budgetChars = 9000) {
  const head = String(parts.head || ''), tail = String(parts.tail || '')
  let middle = String(parts.middle || '')
  const room = Math.max(0, budgetChars - head.length - tail.length)
  let trimmed = false
  if (middle.length > room) { middle = middle.slice(0, room); trimmed = true }
  return { text: head + middle + tail, trimmed, chars: head.length + middle.length + tail.length, budgetChars }
}
/* Ratchet经验治理: 贡献分支持-矛盾, 负分退休, 活跃上限 */
function lessonGovernance (lessons = [], cap = 40) {
  const scored = lessons.map(l => ({ ...l,
    contribution: (l.support || l.count || 1) - (l.contradiction || 0) * 2 }))
  const active = scored.filter(l => l.contribution > 0)
    .sort((a, b) => b.contribution - a.contribution).slice(0, cap)
  const retired = scored.filter(l => !active.includes(l))
  return { active, retired }
}
module.exports = { PERSONALITY_WEIGHTS, candidateCost, enrichCandidates, opportunisticCandidates,
  resolveReference, planPreview, parseActionNumber, applyContextBudget, lessonGovernance }
