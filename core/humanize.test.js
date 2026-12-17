'use strict'
/* 批次 B 隔离单测: 经历流/反思/教训/依赖树/经验库/检索注入/存储去重。
 * 零依赖直接跑: node core/humanize.test.js (不连机器人, 不写真实 memory.json) */
const assert = require('assert')
const h = require('./humanize')

let passed = 0
function ok (name, fn) { fn(); passed++; console.log('ok -', name) }
const T0 = 1700000000000

ok('经历流: 记录/标签/重要性/60秒合并', () => {
  const mem = {}
  const r1 = h.recordEvent(mem, { type: 'discovery', text: '在河边矿洞挖到钻石', pos: { x: 1, y: 12, z: 2 } }, { now: T0 })
  assert.strictEqual(r1.entry.importance, 9)
  assert.ok(r1.entry.tags.includes('diamond') && r1.entry.tags.includes('mine'))
  h.recordEvent(mem, { type: 'discovery', text: '在河边矿洞挖到钻石' }, { now: T0 + 1000 })
  assert.strictEqual(mem.experience.length, 1)
  assert.strictEqual(mem.experience[0].count, 2)
  assert.strictEqual(h.recordEvent(mem, { text: '  ' }, { now: T0 }).entry, null)
})

ok('反思: 重要性阈值触发, 合成2~3条且只依据事件, 不重复触发', () => {
  const mem = {}
  h.recordChatEvent(mem, '主人', '记住我喜欢在河边建家, 不要在山上建', { now: T0, day: 'd1' })
  for (let i = 0; i < 3; i++) {
    h.recordSkillResult(mem, { skill: 'mine', ok: false, detail: '挖矿卡住寻路失败到不了矿井', at: T0 + i * 1000 }, { day: 'd1' })
  }
  const death = h.recordEvent(mem, { type: 'death', text: '在矿井二层被苦力怕炸死, 掉落物在 10,20,30' }, { now: T0 + 5000, day: 'd1' })
  assert.strictEqual(death.shouldReflect, true) // 重要性累积过阈值
  h.reflect(mem, { now: T0 + 5000, day: 'd1' })
  assert.ok(mem.reflections.length >= 2 && mem.reflections.length <= 3,
    '反思应2~3条, 实际' + mem.reflections.length)
  assert.ok(mem.reflections.every(r => r.sourceIds.length || /可复用/.test(r.text)))
  assert.ok(mem.reflections.some(r => /玩家说过|死过|同类失败/.test(r.text)))
  const before = mem.reflections.length
  assert.deepStrictEqual(h.reflect(mem, { now: T0 + 6000, day: 'd1' }), [])
  assert.strictEqual(mem.reflections.length, before)
})

ok('反思: 跨日触发(重要性够每日门槛) + 模型反思文本校验', () => {
  const mem = {}
  h.recordEvent(mem, { type: 'discovery', text: '发现村庄在 100,200', day: 'd1' }, { now: T0 })
  mem.humanize.lastReflectionDay = 'd1'
  assert.strictEqual(h.shouldReflect(mem, { day: 'd1' }), false)
  assert.strictEqual(h.shouldReflect(mem, { day: 'd2' }), true)
  assert.deepStrictEqual(
    h.parseReflectionOutput('- 矿井二层有岩浆要绕开\n2. 主人喜欢河边建家\n{"skill":"mine"}\n短'),
    ['矿井二层有岩浆要绕开', '主人喜欢河边建家'])
  assert.ok(h.buildReflectionPrompt(mem.experience).includes('发现村庄'))
})

ok('失败教训: 一句话带标签, 同类合并计数, 非真失败不写', () => {
  const mem = {}
  const l1 = h.recordSkillFailure(mem, { skill: 'mine', detail: '卡住寻路失败' }, { now: T0 })
  assert.strictEqual(l1.cause, 'stuck')
  assert.ok(l1.tags.includes('mine') && l1.tags.includes('stuck'))
  assert.ok(!l1.text.includes('\n'))
  h.recordSkillFailure(mem, { skill: 'mine', detail: '又卡住到不了' }, { now: T0 + 1 })
  assert.strictEqual(mem.skillLessons.length, 1)
  assert.strictEqual(mem.skillLessons[0].count, 2)
  assert.strictEqual(h.recordSkillFailure(mem, { skill: 'mine', detail: '排队技能被更新的 hunt 替换, 未执行' }), null)
  const got = h.lessonsFor(mem, 'mine', { text: '去挖矿' })
  assert.strictEqual(got.length, 1)
  assert.strictEqual(h.lessonsFor(mem, 'farm', { text: '种地' }).length, 0)
  assert.strictEqual(h.classifyFailure('附近没有羊').cause, 'not_found')
  assert.strictEqual(h.classifyFailure('背包满装不下').cause, 'inventory_full')
})

ok('技能结果: 去重/失败写教训/成功路线蓝图入经验库', () => {
  const mem = {}
  const fail = { skill: 'hunt', ok: false, detail: '附近没有羊找不到动物', at: T0 }
  assert.strictEqual(h.recordSkillResult(mem, fail).recorded, true)
  assert.strictEqual(h.recordSkillResult(mem, fail).duplicate, true) // 面板反复读日志不重复记
  assert.strictEqual(mem.skillLessons.length, 1)
  h.recordSkillResult(mem, { skill: 'route', ok: true, detail: '复走完成', at: T0 + 1, args: { name: '回家' } })
  h.recordSkillResult(mem, { skill: 'build', ok: true, detail: '房子建好', at: T0 + 2, args: { blueprint: 'house' } })
  h.recordSkillResult(mem, { skill: 'travel', ok: true, detail: '到达', at: T0 + 3, args: { x: 1337, z: -1577 } })
  assert.strictEqual(mem.learnedSkills.length, 3)
  const routes = h.findLearnedSkills(mem, { kind: 'route', text: '回家路线' })
  assert.ok(routes.some(s => s.name === '路线:回家'))
  const bp = h.findLearnedSkills(mem, { kind: 'blueprint', text: '建房子蓝图' })
  assert.strictEqual(bp[0].steps[0].skill, 'build')
  assert.strictEqual(h.saveLearnedSkill(mem, { kind: 'combo', name: '空壳', steps: [] }), null)
  h.recordLearnedUse(mem, '路线:回家', false)
  assert.strictEqual(mem.learnedSkills.find(s => s.name === '路线:回家').failures, 1)
})

ok('依赖树: 空背包下一步是木镐链, 钻石目标含铁镐/食物/火把前置', () => {
  const empty = { inventory: {}, hp: 20, food: 20 }
  const stone = h.planForGoal('stone_gear', empty)
  assert.strictEqual(stone.nextStep.id, 'wooden_pickaxe')
  assert.strictEqual(stone.nextStep.skill, 'develop')
  const diamond = h.planForGoal('diamond_gear', empty)
  const ids = diamond.steps.map(s => s.id)
  for (const need of ['wooden_pickaxe', 'stone_kit', 'furnace', 'torch_light', 'food_reserve', 'iron_kit', 'diamond_kit']) {
    assert.ok(ids.includes(need), '钻石依赖缺 ' + need)
  }
  assert.ok(ids.indexOf('iron_kit') < ids.indexOf('diamond_kit'))
  assert.strictEqual(h.planForGoal('不存在的目标', empty), null)
})

ok('依赖树: 状态推进下一步, 候选排序保命优先, 模型选目标校验回退', () => {
  const mid = { inventory: { stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, furnace: 1, torch: 16, cooked_beef: 4 },
    hp: 20, food: 14, places: [] }
  const cands = h.goalCandidates(mid, { hasMark: true })
  assert.strictEqual(cands[0].id, 'food_reserve') // 熟食<16 食物第一
  assert.ok(!cands.some(c => c.id === 'stone_gear')) // 已完成不进候选
  const iron = h.planForGoal('iron_gear', { ...mid, inventory: { ...mid.inventory, cooked_beef: 16 } })
  assert.strictEqual(iron.nextStep.id, 'iron_kit') // 石套/熔炉/火把/储备齐了, 下一步挖铁冶炼
  assert.strictEqual(h.validateGoalChoice('diamond_gear', cands).id, 'diamond_gear')
  assert.strictEqual(h.validateGoalChoice('乱编目标', cands).id, cands[0].id)
  const full = { inventory: { diamond_pickaxe: 1, diamond_sword: 1, stone_axe: 1, furnace: 1, torch: 16,
    cooked_beef: 16, iron_chestplate: 1, iron_leggings: 1, white_bed: 1 },
    chestFood: 32, places: [{ name: '生存基地', category: 'survival_base' }, { name: '农场', category: 'farm' }] }
  assert.strictEqual(h.planForGoal('diamond_gear', full).done, true)
  assert.strictEqual(h.dayPlan(full, null, {}).nextStep, null)
})

ok('检索: 相关性+时近性+重要性, 无关不注入', () => {
  const mem = {}
  h.recordEvent(mem, { type: 'discovery', text: '矿井二层有岩浆, 挖铁要绕开' }, { now: T0 })
  h.recordEvent(mem, { type: 'chat', text: '主人说今天天气不错' }, { now: T0 })
  const hits = h.retrieve(mem, { text: '去矿井挖铁' }, { now: T0 + 3600000 })
  assert.ok(hits.length >= 1)
  assert.ok(hits[0].text.includes('岩浆'))
  assert.ok(!hits.some(x => x.text.includes('天气')))
})

ok('注入: 决策版含反思/教训/规划候选, 聊天版不念规划', () => {
  const mem = {}
  h.recordSkillResult(mem, { skill: 'mine', ok: false, detail: '挖矿卡住寻路失败', at: T0 })
  h.recordSkillResult(mem, { skill: 'mine', ok: false, detail: '挖矿卡住到不了', at: T0 + 1 })
  h.reflect(mem, { force: true, now: T0 + 2 })
  const state = { inventory: { stone_pickaxe: 1, stone_axe: 1, stone_sword: 1 }, hp: 20, food: 20, currentSkill: { name: 'mine' } }
  const text = h.injectionText(mem, { state, skill: 'mine', text: '挖矿' })
  assert.ok(text.includes('失败教训') && text.includes('硬规则'))
  assert.ok(text.includes('本地依赖树规划') && text.includes('"goal"'))
  assert.ok(text.length <= 1400)
  const chat = h.chatInjectionText(mem, { text: '挖矿怎么样' })
  assert.ok(!chat.includes('依赖树') && !chat.includes('goal'))
})

ok('存储包装: 批量结果只写一次, 全重复不写文件, 选目标落记忆', () => {
  let doc = {}, saves = 0
  const store = h.createStore({ load: () => doc, save: m => { doc = m; saves++ }, now: () => T0 })
  const batch = [{ skill: 'collect', ok: true, detail: '砍了8个原木', at: T0 },
    { skill: 'mine', ok: false, detail: '卡住', at: T0 + 1 }]
  assert.strictEqual(store.ingestSkillResults(batch).count, 2)
  assert.strictEqual(saves, 1)
  assert.strictEqual(store.ingestSkillResults(batch).count, 0)
  assert.strictEqual(saves, 1) // 无新结果不写文件, 防面板轮询刷盘
  store.recordChat('主人', '计划我们先去河边建营地')
  assert.ok(doc.experience.some(e => e.type === 'player_plan'))
  const chosen = store.chooseGoal('乱编', { inventory: {}, hp: 20, food: 20 })
  assert.ok(chosen.chosen && doc.humanize.chosenGoal === chosen.chosen.id)
  assert.ok(store.context({ state: { inventory: {} } }).includes('依赖树'))
})

ok('容量上限: 经历流超限丢低重要性旧事件', () => {
  const mem = {}
  h.recordEvent(mem, { type: 'death', text: '重要死亡事件' }, { now: T0 })
  for (let i = 0; i < h.CAPS.experience + 20; i++) {
    h.recordEvent(mem, { type: 'chat', text: '闲聊' + i, importance: 1 }, { now: T0 + 1000 + i })
  }
  assert.strictEqual(mem.experience.length, h.CAPS.experience)
  assert.ok(mem.experience.some(e => e.text === '重要死亡事件'))
})

ok('记忆分层: 固定档案/近期15条/实时快照分开', () => {
  const mem = { home: { x: 1, z: 2 }, campBed: { x: 3, y: 64, z: 4 },
    places: [{ name: '营地', category: 'survival_base', x: 5, z: 6 }],
    chests: [{ category: 'food', x: 7, y: 64, z: 8, items: { cooked_beef: 9 } }],
    playerNotes: [{ name: '主人', note: '别闹我' }], experience: [] }
  for (let i = 0; i < 20; i++) h.recordEvent(mem, { type: 'event', text: '事件' + i }, { now: T0 + i * 1000 })
  const L = h.layeredMemory(mem, { pos: { x: 9, y: 65, z: 10 }, hp: 18, food: 12, taskState: 'RUNNING', currentSkill: { name: 'develop' } })
  assert.ok(L.profile.some(x => x.includes('营地床')), '固定档案含营地床')
  assert.ok(L.profile.some(x => x.includes('cooked_beef')), '固定档案含分类箱清单')
  assert.strictEqual(L.recent.length, 15, '近期只留15条')
  assert.strictEqual(L.snapshot.taskState, 'RUNNING')
  const text = h.layeredMemoryText(mem, { hp: 18, food: 12 })
  assert.ok(text.includes('固定档案') && text.includes('近期事件') && text.includes('实时快照'))
  assert.ok(h.injectionText(mem, { state: { inventory: {}, hp: 18, food: 12 } }).includes('固定档案'), '决策注入带分层记忆')
})

console.log(`\n全部 ${passed} 组单测通过`)
