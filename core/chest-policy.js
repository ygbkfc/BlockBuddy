'use strict'
// 箱子叫拿才拿(业主2026-12-23拍板, 推翻食物闭环优先):
// 全局禁止自主拿箱物; 玩家明确叫拿才拿。存粮同样保守处理:
// 自主存/取/看箱一律拦, 只有玩家明确指令(playerCommand且explicitChest)放行。
// 理由: 箱子可能是玩家的, 自主存取都会动别人东西; 食物靠随身+打猎, 不靠箱。
const CHEST_ACTIONS = new Set([
  'retrieve', 'retrieve_food', 'retrieve_material',
  'store', 'store_food', 'inspect_chest', 'pack'
])
function chestAccessDecision (st = {}) {
  const action = st.action || st.skill || ''
  if (!CHEST_ACTIONS.has(action)) return { allow: true, chest: false, reason: '非箱子动作' }
  const explicit = !!(st.playerCommand && st.explicitChest)
  if (explicit) return { allow: true, chest: true, reason: '玩家明确叫拿/叫存, 放行' }
  return { allow: false, chest: true,
    reason: `箱子叫拿才拿: ${action}无玩家明确指令, 自主存取看箱禁止` }
}
// develop计划层: 命中箱子动作改就地找食/砍树推进, 不派箱子动作也不空转
function chestPlanGate (plan = {}, st = {}) {
  const d = chestAccessDecision({ action: plan.action, playerCommand: st.playerCommand || plan.playerCommand, explicitChest: st.explicitChest || plan.explicitChest })
  if (d.allow) return plan
  const fallback = (st.food != null && st.food <= 12) ? 'hunt' : 'collect_log'
  return { action: fallback, stage: plan.stage, chestBlocked: plan.action,
    reason: `${d.reason}; 改${fallback === 'hunt' ? '打猎找食' : '砍树推进'}, 食物靠随身不靠箱` }
}
module.exports = { CHEST_ACTIONS, chestAccessDecision, chestPlanGate }
