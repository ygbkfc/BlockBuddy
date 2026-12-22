'use strict'
const assert = require('assert')
const { chestAccessDecision, chestPlanGate, chestOwnerWriteDecision } = require('./chest-policy')
for (const a of ['retrieve', 'retrieve_food', 'retrieve_material', 'store', 'store_food', 'pack']) {
  assert.strictEqual(chestAccessDecision({ action: a, owner: 'bot' }).allow, true, a + '自己箱子自主')
  assert.strictEqual(chestAccessDecision({ action: a, chest: { owner: 'bot' } }).allow, true, a + 'chest.owner=bot自主')
  assert.strictEqual(chestAccessDecision({ action: a }).allow, false, a + '未知默认玩家拦')
  assert.strictEqual(chestAccessDecision({ action: a, owner: 'player' }).allow, false, a + '玩家箱子拦')
  assert.strictEqual(chestAccessDecision({ action: a, playerCommand: true }).allow, false, a + '仅playerCommand不够')
  assert.strictEqual(chestAccessDecision({ action: a, playerCommand: true, explicitChest: true }).allow, true, a + '玩家明确叫拿放行')
}
// 未知可看报告, 拿要问
assert.strictEqual(chestAccessDecision({ action: 'inspect_chest' }).allow, true)
assert.strictEqual(chestAccessDecision({ action: 'inspect_chest' }).take, false, '未知箱子只看不拿')
assert.strictEqual(chestAccessDecision({ action: 'inspect_chest', playerCommand: true, explicitChest: true }).take, true)
assert.strictEqual(chestAccessDecision({ action: 'hunt' }).allow, true)
// develop计划: 存自己箱自主派, 取自己箱有货派, 无货不派玩家箱
assert.strictEqual(chestPlanGate({ action: 'store_food' }, { food: 20 }).action, 'store_food')
assert.strictEqual(chestPlanGate({ action: 'retrieve_food' }, { food: 8, chestFood: 4 }).action, 'retrieve_food')
assert.strictEqual(chestPlanGate({ action: 'retrieve_food' }, { food: 8, chestFood: 0 }).action, 'hunt')
assert.strictEqual(chestPlanGate({ action: 'retrieve_material' }, { food: 20, chestItems: { iron_ingot: 3 } }).action, 'retrieve_material')
assert.strictEqual(chestPlanGate({ action: 'retrieve' }, { food: 20 }).action, 'collect_log')
// owner写入校验: 看过未知不写成自己, 旧无owner保持未知, 只有自己放下能写bot
assert.strictEqual(chestOwnerWriteDecision(null, 'bot', 'inspect'), null)
assert.strictEqual(chestOwnerWriteDecision(undefined, 'bot'), null)
assert.strictEqual(chestOwnerWriteDecision(null, 'bot', 'bot_placed'), 'bot')
assert.strictEqual(chestOwnerWriteDecision('bot', null, 'inspect'), 'bot')
assert.strictEqual(chestOwnerWriteDecision(null, 'player', 'inspect'), null)
assert.strictEqual(chestOwnerWriteDecision(null, 'player', 'player_explicit'), 'player')
// 计划层不认自授explicitChest: 自己箱没货仍改打猎不空转派取玩家箱
assert.strictEqual(chestPlanGate({ action: 'retrieve_food', playerCommand: true, explicitChest: true }, { food: 8, chestFood: 0 }).action, 'hunt')
console.log('chest-policy.test.js PASS')
