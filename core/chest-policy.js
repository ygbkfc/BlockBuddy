'use strict'
// 箱子边界(业主+DeepSeek 2026-12-23修正, 推翻全拦):
// 自己的箱子(自己合成自己放下, memory标记owner=bot)自主存取看;
// 玩家的箱子要同意: 存/取须玩家明确指令(playerCommand且explicitChest);
// 未知箱子默认当玩家的: 可看并报告, 拿/存要问。
const CHEST_ACTIONS = new Set([
  'retrieve', 'retrieve_food', 'retrieve_material',
  'store', 'store_food', 'inspect_chest', 'pack'
])
function chestOwnerOf (chest) {
  if (!chest || typeof chest !== 'object') return null
  return chest.owner === 'bot' ? 'bot' : (chest.owner || null)
}
function chestAccessDecision (st = {}) {
  const action = st.action || st.skill || ''
  if (!CHEST_ACTIONS.has(action)) return { allow: true, chest: false, reason: '非箱子动作' }
  const owner = st.owner != null ? st.owner : chestOwnerOf(st.chest)
  if (action === 'inspect_chest') return { allow: true, chest: true, owner, take: !!(st.playerCommand && st.explicitChest) || owner === 'bot',
    reason: '未知/玩家箱子可看并报告, 拿要玩家同意' }
  if (owner === 'bot') return { allow: true, chest: true, owner, reason: '自己的箱子(owner=bot)自主存取' }
  if (st.playerCommand && st.explicitChest) return { allow: true, chest: true, owner, reason: '玩家明确叫拿/叫存, 放行' }
  return { allow: false, chest: true, owner,
    reason: `非自己箱子(owner=${owner || '未知, 默认玩家'}): ${action}须玩家明确指令, 不自主存取` }
}
// develop计划层: 存粮进自己箱子(没有就自己放一个标记owner=bot)自主派;
// 取食/取材只认自己箱子清单(chestFood/chestItems已按owner=bot过滤), 有货才派, 无货改打猎/砍树不空转
// owner写入校验: 只有自己合成放下(bot_placed)能写owner=bot, 玩家明说(player_explicit)能写player;
// 看过未知箱子/旧memory无owner/任意调用方传owner都不许改归属, 保留原值(无则null=未知默认玩家)
function chestOwnerWriteDecision (existing, requested, source) {
  if (requested === 'bot' && source === 'bot_placed') return 'bot'
  if (requested === 'player' && source === 'player_explicit') return 'player'
  return existing === 'bot' || existing === 'player' ? existing : null
}
function chestPlanGate (plan = {}, st = {}) {
  const action = plan.action
  if (!CHEST_ACTIONS.has(action)) return plan
  // 计划层是自主发育, 永不认explicitChest/playerCommand(防AI/计划自授); 玩家叫拿走派发层opts
  if (action === 'inspect_chest' || action === 'store' || action === 'store_food' || action === 'pack') return plan
  const ownFood = st.ownChestFood != null ? st.ownChestFood : st.chestFood
  const ownItems = st.ownChestItems || st.chestItems
  const hasOwn = action === 'retrieve_food' ? (ownFood > 0)
    : action === 'retrieve_material' ? !!(ownItems && Object.values(ownItems).some(v => v > 0))
    : st.ownChest === true
  if (hasOwn) return plan
  const fallback = (st.food != null && st.food <= 12) ? 'hunt' : 'collect_log'
  return { action: fallback, stage: plan.stage, chestBlocked: action,
    reason: `自己箱子里没货(${action}), 玩家/未知箱子不自主拿; 改${fallback === 'hunt' ? '打猎找食' : '砍树推进'}` }
}
// 玩家叫存目标选择: 只认32格内玩家/未知箱, 或玩家明确指认(chestPos精确匹配已知箱);
// 找不到不静默换存自己箱, 回报明说。自主store不走这里, 存自己箱。
function storeTargetDecision (st = {}) {
  const pos = st.pos || { x: 0, z: 0 }
  const chests = (st.chests || []).filter(c => c && c.x != null && c.owner !== 'bot')
  const pointed = st.pointedChest || st.chestPos
  if (pointed && pointed.x != null) {
    const hit = chests.find(c => c.x === pointed.x && c.z === pointed.z && (pointed.y == null || c.y === pointed.y))
    return hit ? { ok: true, chest: hit, pointed: true, reason: '玩家明确指认的箱子' }
      : { ok: false, reason: '玩家指认的箱子不在已知玩家/未知箱清单里, 不存, 请指近一点或先让我看一眼记下' }
  }
  const near = chests.map(c => ({ c, d: Math.hypot(c.x - pos.x, c.z - pos.z) })).filter(x => x.d <= 32).sort((a, b) => a.d - b.d)[0]
  return near ? { ok: true, chest: near.c, dist: Math.round(near.d), reason: `32格内最近玩家/未知箱(${Math.round(near.d)}格)` }
    : { ok: false, reason: '附近32格内没有已知玩家/未知箱子, 没存; 不静默改存自己箱子, 请指认要存的箱子' }
}
module.exports = { CHEST_ACTIONS, chestOwnerOf, chestAccessDecision, chestPlanGate, chestOwnerWriteDecision, storeTargetDecision }
