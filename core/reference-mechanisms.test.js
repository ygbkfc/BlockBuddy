'use strict'
const assert = require('assert')
const r = require('./reference-mechanisms')
let n = 0; const ok = (name, fn) => { fn(); n++; console.log('ok', name) }
ok('DEPS代价标签+性格权重影响排序', () => {
  const c = r.enrichCandidates([
    { skill: 'develop', priority: 50, reason: '发育' },
    { skill: 'follow', priority: 50, reason: '陪玩' }], { inventory: {} }, 'chatty')
  assert.strictEqual(c[0].skill, 'follow')
  assert.ok(/危险/.test(c[0].costText))
})
ok('WISE顺手候选低优先级', () => {
  const o = r.opportunisticCandidates({ animals: [{ name: 'cow', dist: 8 }] })
  assert.strictEqual(o[0].skill, 'hunt'); assert.ok(o[0].priority < 40)
})
ok('MineNPC指代未绑定只问一句', () => {
  const q = r.resolveReference('去那个箱子拿东西', { chests: [{ category: '食物' }, { category: '矿石' }] })
  assert.strictEqual(q.bound, false); assert.ok(/哪个箱子/.test(q.question))
  const b = r.resolveReference('去食物箱拿东西', { chests: [{ category: '食物' }, { category: '矿石' }] })
  assert.strictEqual(b.bound, true)
})
ok('计划预览3-5步五字段', () => {
  const p = r.planPreview('烤肉', [{ action: 'hunt' }, { action: 'smelt' }, { action: 'store' }])
  assert.strictEqual(p.steps.length, 3); assert.ok(p.steps[0].verify)
})
ok('结构化ACTION编号降级', () => {
  const d = r.parseActionNumber('ACTION=2', [{ skill: 'flee' }, { skill: 'eat', args: {} }])
  assert.strictEqual(d.skill, 'eat')
  assert.strictEqual(r.parseActionNumber('ACTION=9', [{ skill: 'flee' }]), null)
})
ok('上下文预算尾部不裁', () => {
  const b = r.applyContextBudget({ head: 'H', middle: 'x'.repeat(100), tail: 'TAIL格式' }, 20)
  assert.ok(b.text.endsWith('TAIL格式')); assert.ok(b.trimmed)
})
ok('Ratchet贡献退休', () => {
  const g = r.lessonGovernance([{ text: '好', support: 5 }, { text: '坏', support: 1, contradiction: 3 }])
  assert.strictEqual(g.active.length, 1); assert.strictEqual(g.retired.length, 1)
})
console.log(`reference-mechanisms ${n}组全过`)
