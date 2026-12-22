'use strict'
const assert = require('assert')
const { chestAccessDecision, chestPlanGate } = require('./chest-policy')
for (const a of ['retrieve', 'retrieve_food', 'retrieve_material', 'store', 'store_food', 'inspect_chest', 'pack']) {
  assert.strictEqual(chestAccessDecision({ action: a }).allow, false, a + '自主应拦')
  assert.strictEqual(chestAccessDecision({ action: a, playerCommand: true }).allow, false, a + '仅playerCommand不够')
  assert.strictEqual(chestAccessDecision({ action: a, explicitChest: true }).allow, false, a + '仅explicit不够')
  assert.strictEqual(chestAccessDecision({ action: a, playerCommand: true, explicitChest: true }).allow, true, a + '玩家明确叫拿放行')
}
assert.strictEqual(chestAccessDecision({ action: 'hunt' }).allow, true)
assert.strictEqual(chestPlanGate({ action: 'retrieve_food' }, { food: 8 }).action, 'hunt')
assert.strictEqual(chestPlanGate({ action: 'store_food' }, { food: 20 }).action, 'collect_log')
assert.strictEqual(chestPlanGate({ action: 'retrieve', playerCommand: true, explicitChest: true }).action, 'retrieve')
console.log('chest-policy.test.js PASS')
