'use strict'
const assert = require('assert')
const { actionFeasibility, feasibleCandidates } = require('./feasible-set')
const kit = { stone_pickaxe: 1, stone_sword: 1, cooked_beef: 16 }
// 夜猎远猎不进候选, 猎物手边近猎才可行
assert.strictEqual(actionFeasibility('hunt', {}, { hp: 20, food: 13, isNight: true, inventory: kit }).feasible, false)
assert.strictEqual(actionFeasibility('hunt', { nearOnly: true }, { hp: 20, food: 13, isNight: true, preyNear: true, inventory: kit }).feasible, true)
// 有怪外出不生成
assert.strictEqual(actionFeasibility('hunt', {}, { hp: 20, food: 13, hostiles: [{ name: 'zombie', dist: 8 }], inventory: kit }).feasible, false)
assert.strictEqual(actionFeasibility('mine', { ore: 'iron_ore' }, { hp: 20, hostiles: [{ name: 'skeleton', dist: 20 }], inventory: kit }).feasible, false)
assert.strictEqual(actionFeasibility('flee', {}, { hp: 20, hostiles: [{ name: 'zombie', dist: 8 }] }).feasible, true)
// 没镐挖铁/石镐挖钻不生成
assert.strictEqual(actionFeasibility('mine', { ore: 'iron_ore' }, { hp: 20, inventory: {} }).feasible, false)
assert.strictEqual(actionFeasibility('mine', { ore: 'diamond_ore' }, { hp: 20, inventory: kit }).feasible, false)
assert.strictEqual(actionFeasibility('mine', { ore: 'iron_ore' }, { hp: 20, inventory: kit }).feasible, true)
// 残血远猎不生成, 猎物手边可近猎
assert.strictEqual(actionFeasibility('hunt', {}, { hp: 6, food: 10, inventory: kit }).feasible, false)
assert.strictEqual(actionFeasibility('hunt', { nearOnly: true }, { hp: 6, food: 10, preyNear: true, inventory: kit }).feasible, true)
// travel储备/夜里/残血不生成
assert.strictEqual(actionFeasibility('travel', {}, { hp: 20, cooked: 8, chestFood: 32 }).feasible, false)
assert.strictEqual(actionFeasibility('travel', {}, { hp: 20, cooked: 16, chestFood: 32, isNight: true }).feasible, false)
assert.strictEqual(actionFeasibility('travel', {}, { hp: 20, cooked: 16, chestFood: 32 }).feasible, true)
// fight没武器/残血/苦力怕不生成
assert.strictEqual(actionFeasibility('fight', {}, { hp: 20, inventory: {} }).feasible, false)
assert.strictEqual(actionFeasibility('fight', {}, { hp: 10, inventory: kit }).feasible, false)
// 候选过滤+效用排序+惯性
const r = feasibleCandidates([
  { skill: 'hunt', args: {}, priority: 75, reason: '猎' },
  { skill: 'develop', args: {}, priority: 60, reason: '发育' },
  { skill: 'flee', args: {}, priority: 100, reason: '逃' }
], { hp: 20, isNight: true, inventory: kit, currentSkill: 'develop' })
assert.deepStrictEqual(r.feasible.map(c => c.skill), ['flee', 'develop'])
assert.strictEqual(r.excluded[0].skill, 'hunt')
assert.strictEqual(r.feasible[1].utility, 68)
assert.strictEqual(actionFeasibility('hunt', {}, { hp: 9, food: 13, inventory: { dark_oak_log: 57 } }).feasible, false, '空手不猎先做武器')
assert.strictEqual(actionFeasibility('retrieve_material', {}, { hp: 20, hostiles: [{ name: 'pillager', dist: 20 }], inventory: kit }).feasible, false, '掠夺者守箱不取材料')
assert.strictEqual(actionFeasibility('camp', {}, { hp: 20, campUnsafe: true, inventory: kit }).feasible, false, '连死不安全期不回营地')
// 满饥饿eat noop空转回归(2026-12-19 21:20真机夜里eat挡hide)
assert.strictEqual(actionFeasibility('eat', {}, { hp: 20, food: 20, isNight: true, inventory: kit }).feasible, false, '饥饿20不派eat')
assert.strictEqual(actionFeasibility('eat', {}, { hp: 20, food: 18, inventory: kit }).feasible, false, '饥饿18能回血不派eat')
assert.strictEqual(actionFeasibility('eat', {}, { hp: 15, food: 12, inventory: kit }).feasible, true, '饥饿12可吃')
console.log('feasible-set tests ok')
