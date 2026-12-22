'use strict'
/* 假机器人单测: organize 合并分区 / store 合成放置存入写记忆 / retrieve 查记忆取物更新记忆。
 * 运行(需 vec3 等依赖, 在机器人核心目录或带 NODE_PATH):
 *   NODE_PATH=<core>/node_modules node core/skills.test.js
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const skillsLib = require('./skills')
const { _test } = skillsLib

const IDS = new Map()
let nextId = 1
function idOf (name) { if (!IDS.has(name)) IDS.set(name, nextId++); return IDS.get(name) }
function nameOf (id) { for (const [n, i] of IDS) if (i === id) return n; return null }

function makeBot (invSpec, worldSpec = {}) {
  const slots = new Map()
  let autoSlot = 9
  function addItem (name, count, slot) {
    if (slot == null) {
      for (const i of slots.values()) {
        if (i.name === name && i.count < 64) { const add = Math.min(64 - i.count, count); i.count += add; count -= add; if (!count) return }
      }
      while (slots.has(autoSlot)) autoSlot++
      slot = autoSlot
    }
    slots.set(slot, { name, count, type: idOf(name), slot, stackSize: 64, metadata: 0 })
  }
  function removeItem (name, count) {
    for (const i of [...slots.values()].sort((a, b) => a.slot - b.slot)) {
      if (i.name !== name || count <= 0) continue
      const take = Math.min(i.count, count); i.count -= take; count -= take
      if (i.count <= 0) slots.delete(i.slot)
    }
    assert.strictEqual(count, 0, `removeItem ${name} 不够`)
  }
  for (const [slot, name, count] of invSpec) addItem(name, count, slot)
  const world = new Map()
  for (const [key, name] of Object.entries(worldSpec)) world.set(key, name)
  const chestContents = new Map() // "x,y,z" -> [{name,count,type}]
  const bot = {
    entity: { position: new Vec3(0, 64, 0), yaw: 0, effects: {} },
    entities: {}, players: {}, health: 20, food: 20,
    time: { timeOfDay: 1000 }, game: { dimension: 'overworld' },
    heldItem: null,
    inventory: {
      inventoryStart: 9, inventoryEnd: 45, hotbarStart: 36,
      items: () => [...slots.values()].sort((a, b) => a.slot - b.slot)
    },
    registry: {
      itemsByName: new Proxy({}, { get: (_, n) => ({ id: idOf(String(n)) }) }),
      blocksByName: new Proxy({}, { get: (_, n) => ({ id: idOf(String(n)) }) })
    },
    on () {},
    pathfinder: {
      setMovements () {}, isMoving: () => false, isMining: () => false, isBuilding: () => false,
      setGoal (goal) { if (goal && goal.x != null) bot.entity.position = new Vec3(goal.x, goal.y, goal.z) }
    },
    clearControlStates () {}, setControlState () {},
    findBlocks: () => [],
    findBlock ({ matching }) {
      for (const [key, name] of world) {
        if (idOf(name) === matching) {
          const [x, y, z] = key.split(',').map(Number)
          return { name, type: matching, position: new Vec3(x, y, z) }
        }
      }
      return null
    },
    blockAt (v) {
      const p = v.floored()
      const name = world.get(`${p.x},${p.y},${p.z}`) || (p.y < 64 ? 'grass_block' : 'air')
      return { name, type: idOf(name), position: p }
    },
    async moveSlotItem (src, dst) {
      const a = slots.get(src); const b = slots.get(dst)
      if (!a) return
      if (!b) { slots.delete(src); a.slot = dst; slots.set(dst, a); return }
      if (a.name === b.name) {
        const add = Math.min(64 - b.count, a.count); b.count += add; a.count -= add
        if (a.count <= 0) slots.delete(src)
        return
      }
      slots.set(src, b); b.slot = src; slots.set(dst, a); a.slot = dst
    },
    recipesFor (id, _meta, times, table) {
      const item = nameOf(id)
      const count = n => bot.inventory.items().filter(i => i.name === n).reduce((s, i) => s + i.count, 0)
      const planks = bot.inventory.items().filter(i => i.name.endsWith('_planks')).reduce((s, i) => s + i.count, 0)
      if (item.endsWith('_planks')) {
        const log = item.replace('_planks', '_log')
        return count(log) >= times ? [{ item, result: { count: 4 } }] : []
      }
      if (item === 'crafting_table') return planks >= 4 * times ? [{ item, result: { count: 1 } }] : []
      if (item === 'chest') return (table && planks >= 8 * times) ? [{ item, result: { count: 1 } }] : []
      return []
    },
    async craft (recipe, times) {
      const consumePlanks = n => {
        for (const i of bot.inventory.items().filter(i => i.name.endsWith('_planks'))) {
          const take = Math.min(i.count, n); removeItem(i.name, take); n -= take; if (!n) break
        }
        assert.strictEqual(n, 0)
      }
      if (recipe.item.endsWith('_planks')) { removeItem(recipe.item.replace('_planks', '_log'), times); addItem(recipe.item, 4 * times) } else if (recipe.item === 'crafting_table') { consumePlanks(4 * times); addItem('crafting_table', times) } else if (recipe.item === 'chest') { consumePlanks(8 * times); addItem('chest', times) }
    },
    async equip (item) { bot.heldItem = item },
    async dig (blk) { const k = `${blk.position.x},${blk.position.y},${blk.position.z}`; const n = world.get(k); world.delete(k); if (n) addItem(n, 1) },
    stopDigging () {},
    async lookAt () {},
    async placeBlock (ref, face) {
      const target = ref.position.plus(face)
      world.set(`${target.x},${target.y},${target.z}`, bot.heldItem.name)
      removeItem(bot.heldItem.name, 1)
    },
    async openContainer (blk) {
      const key = `${blk.position.x},${blk.position.y},${blk.position.z}`
      if (!chestContents.has(key)) chestContents.set(key, [])
      const inside = chestContents.get(key)
      return {
        inventoryStart: 27,
        containerItems: () => inside.map(i => ({ ...i })),
        async deposit (type, _m, count) {
          const name = nameOf(type); removeItem(name, count)
          const cur = inside.find(i => i.name === name)
          if (cur) cur.count += count; else inside.push({ name, count, type })
        },
        async withdraw (type, _m, count) {
          const name = nameOf(type)
          const cur = inside.find(i => i.name === name)
          assert(cur && cur.count >= count, '箱子里不够取')
          cur.count -= count; if (cur.count <= 0) inside.splice(inside.indexOf(cur), 1)
          addItem(name, count)
        },
        async close () {}
      }
    }
  }
  return { bot, slots, world, chestContents, addItem }
}
const invMap = bot => {
  const m = {}
  for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count
  return m
}

const keepAlive = setInterval(() => {}, 1000) // skills 的 sleep 是 unref 定时器, 测试进程别提前退出
async function main () {
  // 纯逻辑: 分类/存入计划/记忆结构
  assert.strictEqual(_test.classifyItem('wooden_pickaxe'), 'tool')
  assert.strictEqual(_test.classifyItem('bread'), 'food')
  assert.strictEqual(_test.classifyItem('oak_log'), 'material')
  const plan = _test.depositPlan(
    [{ name: 'oak_log', count: 20 }, { name: 'torch', count: 20 }, { name: 'bread', count: 5 }, { name: 'wooden_axe', count: 1 }],
    { allMaterials: true })
  assert.deepStrictEqual(plan.map(p => [p.name, p.count]), [['oak_log', 16], ['torch', 4], ['bread', 3]])
  const foodPlan = _test.depositPlan(
    [{ name: 'cooked_beef', count: 10 }, { name: 'cooked_chicken', count: 5 }, { name: 'cooked_porkchop', count: 3 }],
    { category: 'food' })
  assert.strictEqual(foodPlan.reduce((n, p) => n + p.count, 0), 16, '熟食总量18留2存16进安全箱')
  const mem0 = { lessons: ['别丢'] }
  _test.recordChestInMemory(mem0, { x: 1, y: 64, z: 2 }, { oak_log: 16 }, null, null, 'bot', 'bot_placed')
  assert.strictEqual(mem0.lessons[0], '别丢')
  assert.strictEqual(mem0.chests[0].items.oak_log, 16)
  assert.strictEqual(mem0.places[0].name, '木材建筑箱')
  assert(mem0.places[0].note.includes('oak_logx16'))
  assert.strictEqual(_test.findChestsForItem(mem0, 'oak_log', { x: 0, y: 64, z: 0 }).length, 1)
  assert.strictEqual(_test.findChestsForItem(mem0, 'diamond', null).length, 0)
  console.log('ok 纯逻辑 classify/depositPlan/recordChest/findChests')

  // organize: 同类合并 + 工具/食物/随身/材料分区(快捷栏优先)
  {
    const { bot, slots } = makeBot([[9, 'oak_log', 30], [10, 'bread', 5], [11, 'wooden_pickaxe', 1],
      [12, 'oak_log', 40], [13, 'torch', 20], [14, 'cobblestone', 64]])
    const skills = skillsLib.attach(bot, { log: () => {} })
    const r = await skills.run('organize', {})
    assert(r.ok, r.detail)
    assert.strictEqual(slots.get(36).name, 'wooden_pickaxe')
    assert.strictEqual(slots.get(37).name, 'bread')
    assert.strictEqual(slots.get(38).name, 'torch')
    assert.strictEqual(slots.get(39).name, 'cobblestone')
    assert.strictEqual(slots.get(40).name, 'oak_log'); assert.strictEqual(slots.get(40).count, 64)
    assert.strictEqual(slots.get(41).name, 'oak_log'); assert.strictEqual(slots.get(41).count, 6)
    assert(r.detail.includes('空位30格'), r.detail)
    console.log('ok organize 合并分区:', r.detail)
  }

  // store: 没箱子没工作台 -> 锯/用木板合成工作台+箱子, 放安全点, 存材料, 写记忆; retrieve 取回更新记忆
  {
    const { bot } = makeBot([[9, 'oak_log', 20], [10, 'oak_planks', 20], [11, 'wooden_axe', 1],
      [12, 'bread', 3], [13, 'torch', 20]])
    const memory = { places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }], lessons: ['保命第一'] }
    let saves = 0
    const skills = skillsLib.attach(bot, {
      log: () => {},
      getMemory: () => memory,
      saveMemory: m => { saves++; assert.strictEqual(m, memory) }
    })
    const r = await skills.run('store', { playerCommand: true, explicitChest: true,  allMaterials: true })
    assert(r.ok, r.detail)
    assert.strictEqual(memory.chests.length, 3) // 木材+杂物+食物(面包3留2存1)
    assert.strictEqual(memory.chests.find(c => c.category === 'wood').items.oak_log, 16)
    assert.strictEqual(memory.chests.find(c => c.category === 'misc').items.torch, 4)
    assert(memory.chests[0].updatedAt)
    assert(memory.places.some(p2 => p2.name === '木材建筑箱'))
    assert(memory.places.some(p2 => (p2.note || '').includes('oak_logx16')))
    assert.strictEqual(memory.lessons[0], '保命第一')
    assert(saves >= 1)
    const inv = invMap(bot)
    assert.strictEqual(inv.wooden_axe, 1); assert.strictEqual(inv.bread, 2)
    assert(!inv.oak_planks); // 两只分类箱子+工作台用掉木板 assert.strictEqual(inv.oak_log, 4); assert.strictEqual(inv.torch, 16)
    assert.strictEqual(skills.state().chests.find(c => c.category === 'wood').items.oak_log, 16)
    console.log('ok store 合成放置存入写记忆:', r.detail)

    bot.entity.position = new Vec3(30, 64, 30) // 走远了再按记忆找回去取
    const r2 = await skills.run('retrieve', { playerCommand: true, explicitChest: true,  item: 'oak_log', count: 10 })
    assert(r2.ok, r2.detail)
    assert.strictEqual(invMap(bot).oak_log, 12) // 多建食物箱耗板, 身上剩2+取10
    assert.strictEqual(memory.chests[0].items.oak_log, 6)
    assert(memory.places.find(p2 => p2.name === '木材建筑箱').note.includes('oak_logx6'))
    console.log('ok retrieve 查记忆取物更新记忆:', r2.detail)

    const r3 = await skills.run('retrieve', { playerCommand: true, explicitChest: true,  item: 'diamond', count: 1 })
    assert(!r3.ok && r3.detail.includes('记忆里没有'), r3.detail)
    console.log('ok retrieve 记忆没有就报告:', r3.detail)
  }

  // store 缺材料明确报错, 不乱放箱子
  {
    const { bot } = makeBot([[9, 'iron_ingot', 5]])
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => ({ places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }] }), saveMemory: () => {} })
    const r = await skills.run('store', { playerCommand: true, explicitChest: true,  allMaterials: true })
    assert(!r.ok && r.detail.includes('材料不够') && r.detail.includes('12 木板'), r.detail)
    console.log('ok store 缺材料报错:', r.detail)
  }

  // 分类箱只放营地: 没营地不放 / 空杂物箱复用收编不新建 / 空重复箱回收
  {
    const { bot, world } = makeBot([[9, 'oak_log', 20], [10, 'oak_planks', 20]])
    const memory = { places: [] }
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => memory, saveMemory: () => {} })
    const r = await skills.run('store', { playerCommand: true, explicitChest: true,  allMaterials: true })
    assert(r.ok, r.detail) // 先一个安全箱全存, 不等营地
    assert([...world.values()].includes('chest'), '安全箱已放')
    console.log('ok 一箱全存:', r.detail)
  }
  {
    // 营地已有空杂物箱+空重复箱: 存食物复用空箱改食物箱, 另一个空箱回收, 不新建第三个
    const { bot, world } = makeBot([[9, 'cooked_beef', 20], [10, 'wooden_axe', 1]],
      { '-2,64,-2': 'chest', '2,64,2': 'chest' })
    const memory = { places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }],
      chests: [{ x: -2, y: 64, z: -2, owner: 'bot', category: 'misc', items: {}, note: '杂物箱(自己放的, 不是建房)' },
               { x: 2, y: 64, z: 2, owner: 'bot', category: 'misc', items: {}, note: '杂物箱(自己放的, 不是建房)' }] }
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => memory, saveMemory: () => {} })
    const r = await skills.run('store', { playerCommand: true, explicitChest: true,  category: 'food' })
    assert(r.ok, r.detail)
    assert.strictEqual(memory.chests.length, 1, JSON.stringify(memory.chests))
    assert.strictEqual(memory.chests[0].category, 'food')
    assert.strictEqual(memory.chests[0].items.cooked_beef, 18) // 留2常备, 多余18存箱
    assert.strictEqual([...world.values()].filter(n => n === 'chest').length, 1, '空重复箱已回收只剩食物箱')
    assert(r.detail.includes('回收营地空箱x1'), r.detail)
    console.log('ok 空箱复用收编+空重复箱回收:', r.detail)
  }
  {
    const d0 = _test.chestStoreDecision({ places: [] }, 'food')
    assert(!d0.ok && d0.action === 'refuse')
    const mem = { places: [{ name: '生存基地', category: 'survival_base', x: 10, y: 70, z: 10 }], chests: [] }
    const d1 = _test.chestStoreDecision(mem, 'food')
    assert.strictEqual(d1.action, 'place_at_camp'); assert.deepStrictEqual([d1.slot.x, d1.slot.z], [8, 8])
    const memEmpty = { places: mem.places, chests: [{ x: 12, y: 70, z: 12, owner: 'bot', category: 'misc', items: {}, note: '杂物箱(自己放的)' }] }
    assert.strictEqual(_test.chestStoreDecision(memEmpty, 'tool').action, 'reuse')
    const memBlank = { chests: [] }
    _test.recordChestInMemory(memBlank, { x: 1, y: 64, z: 1 }, {}, null)
    assert.strictEqual(memBlank.chests[0].category, undefined, '空箱不默认标杂物')
    // owner边界: 未知看完不写成自己/不冒充营地分类箱; 旧memory无owner保持未知; 营地分类只复用自己箱
    const memUnknown = { places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }], chests: [{ x: 2, y: 64, z: 0, category: 'food', items: { cooked_beef: 9 } }] }
    _test.recordChestInMemory(memUnknown, { x: 2, y: 64, z: 0 }, { cooked_beef: 9 }, '看过报告', 'food', 'bot', 'inspect')
    assert.strictEqual(memUnknown.chests[0].owner, undefined, '未知看完不写owner=bot')
    assert.strictEqual(memUnknown.chests[0].category, undefined, '未知不冒充营地食物箱')
    assert.strictEqual(_test.campChestCandidates(memUnknown, 'food', memUnknown.places[0]).length, 0, '营地分类不复用未知箱')
    assert.strictEqual(_test.chestItemsForPlan(memUnknown.chests, { x: 0, z: 0 }).cooked_beef, undefined, '计划不算未知箱粮')
    // 床箱同址: 废弃旧营地+自有床+漂移安全箱, 存箱槽位在床边不随锚漂
    const memBed = { campAbandoned: true, campBed: { x: 100, y: 64, z: 100, at: '2026-12-20T00:00:00Z' },
      safeChest: { x: 0, y: 64, z: 0 }, places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }],
      chests: [{ x: 51, y: 64, z: 100, owner: 'bot', category: 'food', items: { cooked_beef: 2 } }] }
    const dBed = _test.chestStoreDecision(memBed, 'food')
    assert.strictEqual(dBed.action, 'place_at_camp', '床边51格旧箱不复用, 床边建新箱收拢')
    assert.deepStrictEqual([dBed.slot.x, dBed.slot.z], [98, 98], '食物箱槽位在床边')
    const memBedChest = { ...memBed, chests: [{ x: 98, y: 64, z: 98, owner: 'bot', category: 'food', items: { cooked_beef: 2 } }] }
    assert.strictEqual(_test.chestStoreDecision(memBedChest, 'food').action, 'reuse', '床边已有食物箱复用不新建')
    console.log('ok chestStoreDecision 纯逻辑')
  }

  // organize 背包满自动触发 store 存材料
  {
    const spec = [[9, 'wooden_pickaxe', 1]]
    for (let s = 10; s < 45; s++) spec.push([s, 'material_' + s, 10])
    const { bot } = makeBot(spec, { '2,64,0': 'chest' })
    const memory = { chests: [{ x: 2, y: 64, z: 0, owner: 'bot', items: {}, updatedAt: null, note: '临时储物箱' }], places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }] }
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => memory, saveMemory: () => {} })
    const r = await skills.run('organize', { playerCommand: true, explicitChest: true })
    assert(r.ok, r.detail)
    assert(r.detail.includes('自动存多余工具/材料'), r.detail)
    assert.deepStrictEqual(invMap(bot), { wooden_pickaxe: 1 })
    assert.strictEqual(Object.keys(memory.chests[0].items).length, 35)
    console.log('ok organize 满包自动 store')
  }

  // 无回调时读写 memory.json 并保留其他字段
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-chest-'))
    const file = path.join(dir, 'memory.json')
    fs.writeFileSync(file, JSON.stringify({ otherField: '保留', places: [],
      chests: [{ x: 2, y: 64, z: 0, owner: 'bot', items: {}, updatedAt: null, note: '临时储物箱' }],
      places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }] }))
    const { bot } = makeBot([[9, 'iron_ingot', 5]], { '2,64,0': 'chest' })
    const skills = skillsLib.attach(bot, { log: () => {}, memoryPath: file })
    const r = await skills.run('store', { playerCommand: true, explicitChest: true,  item: 'iron_ingot', count: 5 })
    assert(r.ok, r.detail)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.strictEqual(saved.otherField, '保留')
    assert.strictEqual(saved.chests[0].items.iron_ingot, 5)
    assert(saved.places.some(p2 => p2.name === '矿石材料箱'))
    assert.strictEqual(skills.state().chests[0].items.iron_ingot, 5)
    console.log('ok memory.json 文件读写保留其他字段')
  }

  // 拟人化批次A集成: 300ms modes真tick(假机器人) 贴脸侧移/夜里插火把/待机捡掉落
  {
    const wait = ms => new Promise(r => setTimeout(r, ms))
    const augment = bot => {
      bot.entity.id = 1; bot.entity.pitch = 0; bot.entity.eyeHeight = 1.62
      bot.look = async (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch }
      const origBlockAt = bot.blockAt
      bot.blockAt = v => { const b = origBlockAt(v); b.boundingBox = b.name === 'air' ? 'empty' : 'block'; return b }
      return bot
    }
    { // 玩家贴脸0.8格 -> elbow_room侧移(left), 不取消技能
      const { bot } = makeBot([])
      augment(bot)
      const controls = []
      bot.setControlState = (k, v) => controls.push([k, v])
      bot.entities = { 99: { id: 99, type: 'player', username: 'p', position: new Vec3(0.8, 64, 0) } }
      const logs = []
      skillsLib.attach(bot, { log: s => logs.push(s) })
      await wait(800)
      assert(controls.some(([k, v]) => k === 'left' && v === true), 'elbow_room应向左远离玩家: ' + JSON.stringify(controls))
      assert(logs.some(s => s.includes('[mode] elbow_room')), '应记录mode日志')
      console.log('ok mode集成 elbow_room贴脸侧移')
    }
    { // 夜里待机有火把 -> torch_placing只放脚边
      const { bot, world } = makeBot([[9, 'torch', 4]])
      augment(bot)
      bot.time.timeOfDay = 14000
      const logs = []
      skillsLib.attach(bot, { log: s => logs.push(s) })
      await wait(1000)
      assert([...world.values()].includes('torch'), '夜里应插火把, world=' + JSON.stringify([...world.entries()]))
      assert(logs.some(s => s.includes('[mode] torch_placing')), '应记录torch mode')
      console.log('ok mode集成 torch_placing夜里插火把')
    }
    { // 白天待机附近有掉落 -> item_collecting过去捡
      const { bot } = makeBot([])
      augment(bot)
      bot.entities = { 50: { id: 50, name: 'item', position: new Vec3(3, 64, 0) } }
      const logs = []
      skillsLib.attach(bot, { log: s => logs.push(s) })
      await wait(800)
      assert(logs.some(s => s.includes('[mode] item_collecting')), '应触发捡掉落mode: ' + logs.join(' | '))
      console.log('ok mode集成 item_collecting待机捡掉落')
    }
  }

  // go_home冷却集成: 无家失败计数1 -> 同原因被冷却拦(计数不变) -> 异原因真重试(换原因计数1)
  {
    const { bot } = makeBot([])
    const memory = { places: [] }
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => memory, saveMemory: () => {} })
    const r1 = await skills.run('go_home', { reason: '携带贵重物品4件, 回家入库防死亡掉落' })
    assert(!r1.ok && r1.detail.includes('还没有家标记') && r1.detail.includes('失败第1次'), r1.detail)
    assert.strictEqual(memory.goHomeFail.count, 1); assert.strictEqual(memory.goHomeFail.key, 'valuable')
    const r2 = await skills.run('go_home', { reason: '携带贵重物品6件, 回家入库防死亡掉落' })
    assert(!r2.ok && r2.detail.includes('回家冷却中') && r2.detail.includes('已失败1次'), r2.detail)
    assert.strictEqual(memory.goHomeFail.count, 1, '冷却拦截不重复计数')
    const r3 = await skills.run('go_home', { reason: '夜晚临近, 回家睡觉' })
    assert(!r3.ok && r3.detail.includes('还没有家标记'), '异原因不冷却真重试: ' + r3.detail)
    assert.strictEqual(memory.goHomeFail.key, 'night'); assert.strictEqual(memory.goHomeFail.count, 1)
    console.log('ok go_home失败冷却5分钟同原因不重试+计数')
  }

  console.log('ALL PASS')
  clearInterval(keepAlive)
}
main().catch(e => { console.error(e); process.exit(1) })

// ---- developPlan: 保命+稳定食物第一 ----
{
  const { developPlan, zeroCooldownReplacement } = _test
  assert.strictEqual(developPlan({ hp: 4, food: 20, inventory: {} }).action, 'hide')
  assert.strictEqual(developPlan({ hp: 4, food: 17, inventory: { dark_oak_log: 8, oak_log: 4 } }).action, 'craft', '血4有原木先合木板/斧镐, 不hide连败空转')
  assert.strictEqual(developPlan({ hp: 4, food: 16, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, furnace: 1 } }).action, 'hunt', '血4有武器白天无怪近猎补食, 不hide连败')
  assert.notStrictEqual(developPlan({ hp: 4, food: 20, inventory: { cooked_beef: 2 } }).action, 'eat', '饥饿满不派eat空转')
  assert.strictEqual(developPlan({ hp: 20, food: 9, inventory: {} }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 15, inventory: {} }).action, 'collect_log')
  assert.strictEqual(developPlan({ hp: 20, food: 14, inventory: { cobblestone: 5, stick: 2, dark_oak_planks: 1, wooden_pickaxe: 1 } }).action, 'collect_log', '没工作台木板不够先砍树不死循环合石剑') // 石套优先, 饥饿<=12才紧急采食
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: { cooked_beef: 1 } }).action, 'hide') // 夜里没核心件树不在手边不远搜
  assert.notStrictEqual(developPlan({ hp: 20, food: 20, isNight: true, treeNear: true, inventory: { cooked_beef: 1 } }).action, 'hide') // 树在手边夜里也干活
  assert.strictEqual(developPlan({ hp: 2, food: 12, isNight: true, inventory: {} }).action, 'hide') // 残血夜里没食物不打猎送死
  assert.strictEqual(developPlan({ hp: 10, food: 8, dangerNear: true, inventory: { stone_sword: 1, stone_pickaxe: 1, shield: 1 } }).action, 'leave_danger', '危险区残血先撤离不反复派hunt被门禁踢回(12:55真机)')
  assert.notStrictEqual(developPlan({ hp: 8, food: 15, dangerNear: true, inventory: { cobblestone: 17, stick: 1, birch_planks: 1, wooden_sword: 1, wooden_pickaxe: 1 } }).action, 'leave_danger', '血8饥饿15危险区不leave_danger被flee打断循环, 先发育合石件(08:28真机)')
  assert.strictEqual(zeroCooldownReplacement({ action: 'hunt' }, { dark_oak_log: 49, oak_log: 30, stone_sword: 1 }, false, { food: 10, hp: 8 }).action, 'hunt', 'hunt熔断饥饿10原木79有武器改打猎不砍树囤木(08:28真机)')
  assert.strictEqual(developPlan({ hp: 1, food: 12, campDist: 80, chestItems: { bread: 32 }, inventory: { cobblestone: 19, stick: 1, oak_planks: 1, birch_planks: 1, wooden_pickaxe: 1, wooden_sword: 1 } }).action, 'retrieve_material', '极残无食物先取箱面包保命不翻崖砍树(13:29真机)')
  assert.strictEqual(developPlan({ hp: 1, food: 12, inventory: { cobblestone: 19, stick: 1, oak_planks: 1, birch_planks: 1, wooden_pickaxe: 1 } }).action, 'hide', '极残没箱食物猎物不在手边躲藏不砍树')
  assert.strictEqual(developPlan({ hp: 15, food: 6, isNight: true, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hide', '夜里饥饿6没猎物先垫高庇护不夜猎清零(09:35真机)')
  assert.strictEqual(developPlan({ hp: 15, food: 6, isNight: true, preyNear: true, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hunt', '夜里猎物在手边可近猎')
  // 2026-12-21 12:08真机: 夜里hide饥饿4->0血20->5, 饥饿<=2离天亮还远不许hide等死
  assert.strictEqual(developPlan({ hp: 20, food: 2, isNight: true, timeOfDay: 18000, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1 } }).action, 'hunt', '夜里饥饿2离天亮远紧急夜猎不hide饿死')
  assert.strictEqual(developPlan({ hp: 12, food: 0, isNight: true, timeOfDay: 18000, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1 } }).action, 'hunt', '夜里饥饿0已掉血紧急夜猎不hide')
  assert.strictEqual(developPlan({ hp: 20, food: 3, isNight: true, timeOfDay: 18000, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hide', '夜里饥饿3仍先庇护')
  assert.strictEqual(developPlan({ hp: 20, food: 1, isNight: true, timeOfDay: 22000, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hide', '天亮临近饥饿1躲完最后一段')
  assert.strictEqual(developPlan({ hp: 15, food: 6, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hunt', '白天饥饿6立刻找食')
  assert.strictEqual(developPlan({ hp: 11, food: 14, thresholds: { fleeHp: 12 }, inventory: { wooden_pickaxe: 1, wooden_sword: 1, dark_oak_planks: 54, stick: 8 } }).action, 'hunt', '白天血11有木剑就猎, 不等石套(业主2026-12-18)')
  assert.strictEqual(developPlan({ hp: 9, food: 15, thresholds: { fleeHp: 12 }, inventory: { dark_oak_log: 1, dirt: 1 } }).action, 'craft', '白天血9无武器有原木先合木板做木剑不hide空转(16:28双排除修复, 原15:11砍树口径更新)')
  assert.notStrictEqual(developPlan({ hp: 12, food: 20, thresholds: { fleeHp: 12 }, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, cooked_beef: 7 } }).action, 'eat', '饥饿满20不派eat空转挡存箱(2026-12-19真机)')
  const wood = developPlan({ hp: 20, food: 20, chestFood: 32, inventory: { cooked_beef: 2 } })
  assert.strictEqual(wood.action, 'collect_log')
  const stone = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 2, birch_log: 8, birch_planks: 16, stick: 8, wooden_pickaxe: 1, wooden_sword: 1 } })
  assert.strictEqual(stone.action, 'collect_stone')
  const iron = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 32, inventory: {
    cooked_beef: 2, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(iron.action, 'mine'); assert.strictEqual(iron.ore, 'iron_ore')
  const smelt = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 32, inventory: {
    cooked_beef: 2, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20, raw_iron: 10 } })
  assert.strictEqual(smelt.action, 'smelt')
  const dia = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 30, inventory: {
    cooked_beef: 2, birch_log: 8, birch_planks: 16, stick: 8, iron_pickaxe: 1, iron_axe: 1, iron_sword: 1, iron_shovel: 1, iron_hoe: 1,
    iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, shield: 1,
    furnace: 1, torch: 16, cobblestone: 64 } })
  assert.strictEqual(dia.action, 'mine_diamond', '第一阶段100分后才下探钻石')
  // 第一阶段未满: 缺铁斧先合铁斧, 垫脚不满先补垫脚, 不跳钻石
  const noAxe = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 30, inventory: {
    cooked_beef: 2, birch_planks: 16, stick: 8, iron_pickaxe: 1, iron_sword: 1, iron_shovel: 1, iron_hoe: 1,
    iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, shield: 1, iron_ingot: 3,
    furnace: 1, torch: 16, cobblestone: 64 } })
  assert.strictEqual(noAxe.action, 'craft'); assert.strictEqual(noAxe.item, 'iron_axe')
  const noScaffold = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 30, inventory: {
    cooked_beef: 2, birch_planks: 16, stick: 8, iron_pickaxe: 1, iron_axe: 1, iron_sword: 1, iron_shovel: 1, iron_hoe: 1,
    iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, shield: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(noScaffold.action, 'collect_stone', '垫脚不满补垫脚不下钻石')
  console.log('developPlan tests ok')
}

// ---- 箱子分类 + 食物储备 ----
{
  const { chestCategory, recordChestInMemory, findChestsForItem, developPlan } = _test
  assert.strictEqual(chestCategory('cooked_beef'), 'food')
  assert.strictEqual(chestCategory('bread'), 'food')
  assert.strictEqual(chestCategory('diamond'), 'ore')
  assert.strictEqual(chestCategory('raw_iron'), 'ore')
  assert.strictEqual(chestCategory('iron_pickaxe'), 'tool')
  assert.strictEqual(chestCategory('birch_log'), 'wood')
  assert.strictEqual(chestCategory('lead'), 'misc')
  const mem = {}
  recordChestInMemory(mem, { x: 1, y: 64, z: 2 }, { cooked_beef: 32 }, null, 'food', 'bot', 'bot_placed')
  recordChestInMemory(mem, { x: 3, y: 64, z: 2 }, { diamond: 5 }, null, 'ore', 'bot', 'bot_placed')
  assert.strictEqual(mem.chests[0].category, 'food')
  assert.strictEqual(mem.places[0].name, '食物箱')
  assert.strictEqual(findChestsForItem(mem, 'diamond', { x: 0, y: 64, z: 0 })[0].category, 'ore')
  // 取食按最近箱不按食物名: 牛肉箱821格外、羊肉在51格木材箱, 先取羊肉(2026-12-20真机)
  const memFar = { chests: [
    { x: 821, y: 64, z: 0, owner: 'bot', category: 'food', items: { cooked_beef: 2 } },
    { x: 51, y: 64, z: 0, owner: 'bot', category: 'wood', items: { cooked_mutton: 5 } },
    { x: 52, y: 64, z: 0, owner: 'bot', category: 'food', items: { cooked_porkchop: 2 } }] }
  const order = _test.retrieveFoodOrder(memFar, { x: 0, y: 64, z: 0 })
  assert.strictEqual(order[0].item, 'cooked_mutton', '最近箱先取')
  assert.strictEqual(order[order.length - 1].item, 'cooked_beef', '远箱最后')
  // 取食不锁品种(2026-12-20真机: 锁cooked_mutton, 箱里实际熟牛肉取不到):
  // 按箱实有选, 指定品种没有取其它熟食, 不够其它品种补满, 生肉/杂物不算
  assert.deepStrictEqual(_test.retrieveFoodPick({ cooked_beef: 3 }, 'cooked_mutton', 2),
    [{ item: 'cooked_beef', count: 2 }], '锁羊肉箱里只有牛肉取牛肉')
  assert.deepStrictEqual(_test.retrieveFoodPick({ cooked_mutton: 1, cooked_beef: 3 }, 'cooked_mutton', 2),
    [{ item: 'cooked_mutton', count: 1 }, { item: 'cooked_beef', count: 1 }], '指定品种不够其它熟食补满')
  assert.deepStrictEqual(_test.retrieveFoodPick({ beef: 5, dirt: 9 }, 'cooked_mutton', 2), [], '生肉杂物不冒充熟食')
  assert.deepStrictEqual(_test.retrieveFoodPick({ cooked_rabbit: 2, cooked_salmon: 2 }, 'cooked_mutton', 2),
    [{ item: 'cooked_rabbit', count: 2 }], '兔肉三文鱼也在取食品种表')
  const orderRabbit = _test.retrieveFoodOrder({ chests: [
    { x: 5, y: 64, z: 0, owner: 'bot', category: 'food', items: { cooked_salmon: 2 } }] }, { x: 0, y: 64, z: 0 })
  assert.strictEqual(orderRabbit[0].item, 'cooked_salmon', '熟三文鱼箱能进取食顺序')
  // 取食走不到箱子(2026-12-20 22:05真机箱距33格): noPath宽限不烧脱困/饥饿低不收紧下落/分段绕行计划
  assert.strictEqual(_test.noPathEscapeDecision({ goalAgeMs: 800, escapes: 0 }).count, false, 'noPath800ms不烧一级脱困')
  assert.strictEqual(_test.noPathEscapeDecision({ goalAgeMs: 4500, escapes: 0 }).count, true, 'noPath超4秒宽限才计脱困')
  assert.strictEqual(_test.noPathEscapeDecision({ goalAgeMs: 4500, escapes: 2 }).count, false, '换脱困配置后宽限6秒给寻路器走新路')
  assert.strictEqual(_test.noPathEscapeDecision({ goalAgeMs: 6500, escapes: 2 }).count, true)
  assert.strictEqual(_test.maxDropTightenDecision({ hp: 20, food: 7 }).cap, 2, '饥饿7满血下落仍2格不收紧到1(台阶全noPath根因)')
  assert.strictEqual(_test.maxDropTightenDecision({ hp: 7, food: 20 }).cap, 1, '残血才收紧到1')
  assert.strictEqual(_test.maxDropTightenDecision({ hp: 20, food: 7, escapeActive: true }).cap, 3, '脱困窗口受控下崖3格')
  assert.strictEqual(_test.maxDropTightenDecision({ hp: 20, food: 5, escapeActive: true }).cap, 2, '极饿脱困下崖只2格')
  const approach = _test.retrieveApproachPlan({ x: 0, z: 0 }, { x: 24, z: 24 })
  assert.ok(Math.abs(approach.dist - 33.9) < 0.1 && approach.waypoints.length >= 1, '33格远箱先分段不一口气冲')
  assert.strictEqual(approach.detours.length, 2, '段失败两侧垂直绕行候选')
  assert.ok(approach.offsets.length >= 8 && approach.offsets.every(o => Math.hypot(o.x - 24, o.z - 24) <= 4.5), '箱边多站位都在开箱距离内')
  assert.strictEqual(_test.retrieveApproachPlan({ x: 0, z: 0 }, { x: 3, z: 0 }).waypoints.length, 0, '近箱不分段')
  assert.deepStrictEqual(_test.manualStepDirs({ x: 0, z: 0 }, { x: 10, z: 1 })[0], [1, 0], '围困手动迈出先朝目标方向')
  assert.strictEqual(_test.manualStepDirs({ x: 0, z: 0 }, null).length, 4, '无目标四方向都试')
  assert.ok(_test.digLeavesOnlyBlock('oak_leaves') && _test.digLeavesOnlyBlock('vine'), '脱困寻路可挖树叶藤蔓')
  assert.ok(!_test.digLeavesOnlyBlock('dirt') && !_test.digLeavesOnlyBlock('chest') && !_test.digLeavesOnlyBlock('oak_planks'), '脱困寻路不挖土/箱/木板')
  assert.strictEqual(findChestsForItem({ chests: [
    { x: 800, y: 64, z: 0, owner: 'bot', category: 'food', items: { cooked_mutton: 1 } },
    { x: 10, y: 64, z: 0, owner: 'bot', category: 'wood', items: { cooked_mutton: 5 } }] },
    'cooked_mutton', { x: 0, y: 64, z: 0 })[0].x, 10, '同物品近箱优先于分类')
  const reserve = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestNear: true, chestFood: 0, inventory: {
    cooked_beef: 20, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(reserve.action, 'store_food')
  assert.strictEqual(developPlan({ hp: 20, food: 15, chestFood: 0, bedKnown: true, inventory: {
    cooked_mutton: 10, wooden_sword: 1, wooden_pickaxe: 1, dark_oak_planks: 14 } }).action, 'store_food', '没箱熟食>=4也建安全箱存, 不全背身上')
  const smeltRaw = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 0, inventory: {
    cooked_beef: 2, beef: 8, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(smeltRaw.action, 'smelt')
  // 2026-12-17真机卡点: 木棍3+生羊肉1+熟食2, 木棍是燃料(0.5件/根)够烧1件, 直接烤不空转
  const { fuelCapacity, smeltFuelDecision } = _test
  assert.strictEqual(fuelCapacity({ stick: 3 }), 1.5)
  assert.strictEqual(smeltFuelDecision({ inventory: { stick: 3 }, count: 1 }).action, 'smelt')
  assert.strictEqual(developPlan({ hp: 20, food: 14, isNight: true, furnaceNear: true, chestFood: 0, inventory: {
    stick: 3, stone_sword: 1, wooden_pickaxe: 1, white_wool: 2, stone_pickaxe: 1, mutton: 1, cooked_mutton: 2 } }).action, 'smelt')
  // 真没燃料: 附近有煤挖煤, 没煤砍原木, 箱里有燃料先取, 都不派smelt死循环
  assert.strictEqual(smeltFuelDecision({ inventory: {}, count: 4, coalNear: true, pickTier: 2 }).action, 'mine')
  assert.strictEqual(smeltFuelDecision({ inventory: {}, count: 4 }).action, 'collect_log')
  assert.strictEqual(smeltFuelDecision({ inventory: {}, count: 4, chestFuel: 'coal' }).action, 'retrieve_material')
  assert.strictEqual(developPlan({ hp: 20, food: 14, furnaceNear: true, coalNear: true, chestFood: 0, inventory: {
    stone_pickaxe: 1, stone_sword: 1, mutton: 4, cooked_mutton: 2 } }).action, 'collect_stone', '背包没熔炉先挖圆石合炉(furnaceNear不可靠), 燃料随后砍原木')
  assert.strictEqual(smeltFuelDecision({ inventory: {}, count: 3, coalNear: true, pickTier: 2, cooked: 0, torch: 0 }).action,
    'collect_log', '生肉没燃料补给不够砍原木')
  assert.strictEqual(developPlan({ hp: 20, food: 12, inventory: {} }).action, 'collect_log') // 饥饿10-12空背包先做工具, 不空手远猎(监测教训)
  // 08:45实测: 石镐+石剑齐、缺石斧石锹熔炉、饥饿11没食物 -> 先hunt, 不卡collect_stone饿到9
  assert.strictEqual(developPlan({ hp: 13, food: 11, isNight: true, hasCamp: true, campDist: 300, inventory: {
    stone_pickaxe: 1, stone_sword: 1, dark_oak_log: 39, oak_log: 14, rotten_flesh: 2, white_wool: 1 } }).action, 'hide', 'SayCan可行集: 夜里远猎不生成, 躲藏等天亮(取代08:45旧预期)')
  assert.strictEqual(developPlan({ hp: 20, food: 6, inventory: {} }).action, 'hunt')
  // 21:12真机: 18圆石+木镐+饥饿14(huntFood自适应17)先合石镐, 不被hunt截走远猎耗粮
  const cobbleCore = developPlan({ hp: 20, food: 14, thresholds: { huntFood: 17 }, tableNear: true, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1, cobblestone: 18, stick: 2, dark_oak_log: 1, dark_oak_planks: 1, rotten_flesh: 2 } })
  assert.strictEqual(cobbleCore.action, 'craft'); assert.strictEqual(cobbleCore.item, 'stone_pickaxe')
  // 饥饿9材料齐先合石镐再猎(2026-12-18真机取代旧预期: 合成几秒, hide/hunt截胡才耗命; 饥饿<=6紧急仍先猎见下)
  assert.strictEqual(developPlan({ hp: 20, food: 9, thresholds: { huntFood: 17 }, tableNear: true, inventory: {
    wooden_pickaxe: 1, cobblestone: 18, stick: 2 } }).action, 'craft')
  // 22:00真机: 血13饥饿9木镐木剑hunt连败零收获 -> 先挖石做石核心件, 不空猎耗粮
  assert.strictEqual(developPlan({ hp: 13, food: 9, thresholds: { huntFood: 17 }, huntZeroStreak: 1, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1, stick: 1, dark_oak_planks: 1, rotten_flesh: 2 } }).action, 'hunt', '零收获不回营地不卡石套, 有武器换方向继续猎(业主删冲突)')
  // 2026-12-19 20:41-21:00真机: 木剑hunt三轮零收获石套始终0, coreKitReady=有武器使换方法永不触发
  assert.strictEqual(developPlan({ hp: 20, food: 14, thresholds: { huntFood: 17 }, huntZeroStreak: 3, chestFood: 2, chestFoodDist: 375, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1, stick: 2, oak_planks: 4 } }).action, 'collect_stone', 'hunt零收获>=2没石核心件转挖石, 不反复空猎')
  assert.strictEqual(developPlan({ hp: 20, food: 14, thresholds: { huntFood: 17 }, huntZeroStreak: 3, preyNear: true, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1 } }).action, 'hunt', '零收获>=2猎物手边仍先猎')
  // 2026-12-21 04:45真机: 木套零收获>=4被换方向hunt分支盖过挖石, 水边秒失败11->21轮
  assert.strictEqual(developPlan({ hp: 20, food: 20, thresholds: { huntFood: 17 }, huntZeroStreak: 20,
    campUnreachable: true, relocateCamp: true, hasCamp: true, campDist: 85, inventory: {
    dirt: 12, oak_planks: 9, oak_log: 2, wooden_pickaxe: 1, stick: 1, wooden_sword: 1, wooden_axe: 1 } }).action,
    'collect_stone', '木套零收获>=4先挖石合石核心件, 不被换方向hunt盖过秒失败空转')
  assert.strictEqual(developPlan({ hp: 20, food: 20, thresholds: { huntFood: 17 }, huntZeroStreak: 20, preyNear: true, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1 } }).action, 'hunt', '木套零收获>=4猎物手边仍先猎')
  // 猎物在手边仍先猎; 饥饿<=6紧急仍先猎
  assert.strictEqual(developPlan({ hp: 13, food: 9, thresholds: { huntFood: 17 }, huntZeroStreak: 1, preyNear: true, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1 } }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 13, food: 6, huntZeroStreak: 2, inventory: {
    wooden_pickaxe: 1, wooden_sword: 1 } }).action, 'hunt')
  // 18:28真机零收获54轮collect_stone/camp循环熟食0: 核心件齐白天换方向步行hunt, 石锹后补
  const zeroKit = { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, furnace: 1, oak_planks: 8, stick: 1 }
  assert.strictEqual(developPlan({ hp: 20, food: 9, thresholds: { huntFood: 17, fleeHp: 12 },
    huntZeroStreak: 54, inventory: zeroKit }).action, 'hunt', '零收获>=4换方向步行搜索不挖石循环')
  assert.strictEqual(developPlan({ hp: 8, food: 7, thresholds: { huntFood: 17, fleeHp: 12 },
    huntZeroStreak: 4, preyNear: true, inventory: zeroKit }).action, 'hunt', '猎物手边仍先猎')
  assert.strictEqual(developPlan({ hp: 8, food: 6, huntZeroStreak: 4, inventory: zeroKit }).action,
    'hunt', '饥饿<=6紧急仍先猎')
  assert.strictEqual(developPlan({ hp: 8, food: 7, thresholds: { huntFood: 17, fleeHp: 12 },
    huntZeroStreak: 4, inventory: { ...zeroKit, cobblestone: 1 } }).item, 'stick', '圆石够先补木棍合石锹')
  // 地下低血没储备: 先 escape_up 合成木镐/垫柱回地面, 不在洞里 hunt 空转
  assert.strictEqual(developPlan({ hp: 7, food: 13, y: 44, inventory: { birch_planks: 4, crafting_table: 6, stick: 10 } }).action, 'escape_up')
  assert.strictEqual(developPlan({ hp: 9, food: 13, y: 44, inventory: { birch_planks: 4, crafting_table: 6, stick: 10 } }).action, 'escape_up')
  console.log('chest category + reserve tests ok')
}

// ---- 食物储备硬规则 + 身法技能 ----
{
  const { travelGate, foodReserveStatus, cookedFoodCount, developPlan } = _test
  assert.strictEqual(cookedFoodCount({ cooked_beef: 10, bread: 6, sweet_berries: 64, beef: 8 }), 16)
  assert.strictEqual(travelGate({ cooked_beef: 1 }).ok, false)
  assert.strictEqual(travelGate({ cooked_beef: 2 }).ok, true) // 留2常备
  assert.strictEqual(travelGate({ sweet_berries: 64 }).ok, false) // 浆果不算熟食储备
  assert.deepStrictEqual(foodReserveStatus({ bread: 16 }, 32),
    { cooked: 16, chestFood: 32, carryOk: true, chestOk: true, ok: true })
  // 没剑没储备: 先少量砍树做剑, 不直接远行/下探
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: {} }).action, 'collect_log')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { birch_log: 8 } }).action, 'craft')
  // 有剑没储备: hunt 采食储备
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { stone_sword: 1, wooden_pickaxe: 1 } }).action, 'hunt') // 有武器就能猎, 不等石套齐全(业主2026-12-18)
  const names = skillsLib.CATALOG.map(c => c.name)
  for (const n of ['sneak', 'bridge', 'pillar', 'travel', 'hunt']) assert(names.includes(n), n)
  console.log('reserve gate + body skills tests ok')
}

// ---- 家规则: 已有家不建第二个, 临时遮挡不算家 ----
{
  const { homeStatus, buildGate } = _test
  assert.strictEqual(homeStatus({ home: { x: 10, z: -20 }, homeConfirmed: true }).hasHome, true)
  assert.strictEqual(homeStatus({ places: [{ name: '家', x: 1, z: 2 }] }).hasHome, true)
  assert.strictEqual(homeStatus({ places: [{ name: '标记地点', x: 100, z: -200 }] }).hasHome, false)
  assert.strictEqual(buildGate({ home: { x: 10, z: -20 } }, { blueprint: 'house', confirmedByUser: true }).ok, false)
  assert.strictEqual(buildGate({ home: { x: 10, z: -20 } }, { blueprint: 'shelter' }).ok, true)
  assert.strictEqual(buildGate({}, { blueprint: 'house' }).ok, false)
  assert.strictEqual(buildGate({}, { blueprint: 'house', confirmedByUser: true }).ok, true)
  console.log('home rule tests ok')
}

// ---- 多基地标记 + 路线记忆 ----
{
  const { recordPlace, findPlaces, recordRoute, findRoute, routeGate, placeCategoryOf } = _test
  const mem = {}
  recordPlace(mem, { name: '生电基地', x: 100, y: 64, z: -200, note: '刷铁机' })
  recordPlace(mem, { name: '生存基地', x: 10, y: 70, z: 20 })
  recordPlace(mem, { name: '刷怪塔', x: 300, y: 80, z: 300 })
  assert.strictEqual(mem.places.length, 3)
  assert.strictEqual(findPlaces(mem, '生电')[0].category, 'tech_base')
  assert.strictEqual(findPlaces(mem, '基地').length >= 2, true)
  assert.strictEqual(placeCategoryOf('传送门'), 'portal')
  recordRoute(mem, { name: '地狱去生电基地', waypoints: [
    { x: 0, y: 64, z: 0, dimension: 'overworld', type: 'portal' },
    { x: 12, y: 80, z: -25, dimension: 'the_nether', type: 'path' },
    { x: 100, y: 64, z: -200, dimension: 'overworld', type: 'portal' }] })
  assert.strictEqual(findRoute(mem, '生电').waypoints.length, 3)
  assert.strictEqual(routeGate(findRoute(mem, '生电'), { cooked_beef: 2 }, 20, 20).ok, false)
  assert.strictEqual(routeGate(findRoute(mem, '生电'),
    { cooked_beef: 16, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1 }, 20, 20).ok, true)
  const names = skillsLib.CATALOG.map(c => c.name)
  for (const n of ['mark', 'places', 'route_record', 'route']) assert(names.includes(n), n)
  console.log('places/routes tests ok')
}

// ---- 快速发育: 只做木镐 -> 完整石套件 ----
{
  const { developPlan } = _test
  const base = { hp: 20, food: 20, chestFood: 0 }
  assert.strictEqual(developPlan({ ...base, inventory: { cooked_beef: 2, wooden_sword: 1, birch_planks: 8, stick: 2, crafting_table: 1 } }).item, 'wooden_pickaxe')
  assert.strictEqual(developPlan({ ...base, inventory: { birch_planks: 12, stick: 3, crafting_table: 1 } }).item, 'wooden_sword', '没武器熟食<4先木剑再猎羊')
  assert.strictEqual(developPlan({ ...base, inventory: { cooked_beef: 2, wooden_sword: 1, birch_log: 8, birch_planks: 1 } }).item, 'birch_planks')
  const stoneStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 2, wooden_pickaxe: 1, cobblestone: 24, stick: 8 } })
  assert.strictEqual(stoneStep.action, 'craft'); assert.strictEqual(stoneStep.item, 'stone_pickaxe') // 圆石24够缺件17立刻合成, 储备后补不卡33
  const stoneCraft = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 2, wooden_pickaxe: 1, cobblestone: 33, stick: 8 } })
  assert.strictEqual(stoneCraft.item, 'stone_pickaxe')
  const axeStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 2, stone_pickaxe: 1, cobblestone: 30, stick: 8 } })
  assert.strictEqual(axeStep.item, 'stone_sword') // 核心件优先: 石剑自保打猎排石斧前
  // 13圆石够石镐+石剑+熔炉核心三件, 不等全套17在没露头石处死循环
  const core13 = developPlan({ hp: 20, food: 19, chestFood: 0, tableNear: true, inventory: {
    wooden_pickaxe: 1, cobblestone: 13, stick: 2, oak_log: 8 } })
  assert.strictEqual(core13.item, 'stone_pickaxe')
  const coreHunt = developPlan({ hp: 20, food: 19, chestFood: 0, tableNear: true, inventory: {
    stone_pickaxe: 1, stone_sword: 1, furnace: 1, stick: 2 } })
  assert.strictEqual(coreHunt.action, 'hunt') // 核心齐先补储备, 石斧石锹后补
  const shovelStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 2, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, cobblestone: 25, stick: 8 } })
  assert.strictEqual(shovelStep.item, 'furnace') // 熔炉烤肉排石锹前
  console.log('fast develop tests ok')
}

// ---- 快速发育 nuance: 木工具非必要不做, 有必要可做 ----
{
  const { developPlan } = _test
  const defend = developPlan({ hp: 20, food: 20, hostileNear: true, tableNear: true, chestFood: 0, inventory: {
    cooked_beef: 2, wooden_pickaxe: 1, birch_planks: 4, stick: 2 } })
  assert.strictEqual(defend.item, 'wooden_sword')
  const axe = developPlan({ hp: 20, food: 20, needWoodAxe: true, tableNear: true, chestFood: 0, inventory: {
    cooked_beef: 2, wooden_pickaxe: 1, birch_planks: 6, stick: 2 } })
  assert.strictEqual(axe.item, 'wooden_axe')
  console.log('fast develop nuance tests ok')
}

// ---- 材料转成品/余量存箱/腐肉应急(2026-12-17: 收集了不会用/暂时用不到存分类箱) ----
{
  const { developPlan, depositPlan } = _test
  // 血1饥饿5只有腐肉: 立刻吃腐肉保命, 不打猎采树叶空转等死
  assert.strictEqual(developPlan({ hp: 2, food: 5, inventory: { rotten_flesh: 4, wooden_pickaxe: 1 } }).action, 'eat')
  // 不饿极不吃腐肉: 饥饿10先打猎采食
  assert.strictEqual(developPlan({ hp: 20, food: 10, inventory: { rotten_flesh: 4, wooden_pickaxe: 1 } }).action, 'hunt')
  // 箱里有原木: 先取用合木板做木镐, 不重复砍树
  const chestLog = developPlan({ hp: 20, food: 20, chestFood: 0, hasCamp: true, campDist: 10,
    inventory: { cooked_beef: 2 }, chestItems: { dark_oak_log: 11, spruce_log: 8 } })
  assert.strictEqual(chestLog.action, 'retrieve_material', '箱子叫拿才拿')
  // 2026-12-21 12:31真机: 两种原木交替取箱失败, 单槽冷却互相顶掉来回翻派零到账;
  // 多物品冷却后两种都冻住, 不再派retrieve_material(改本地收集/主线)
  const { retrieveFailRecord } = _test
  let rf = retrieveFailRecord(null, 'birch_log', false, 1000000)
  rf = retrieveFailRecord(rf, 'dark_oak_log', false, 1001000)
  const bothCooled = developPlan({ hp: 20, food: 20, chestFood: 0, hasCamp: true, campDist: 10,
    inventory: {}, chestItems: { birch_log: 54, dark_oak_log: 53 }, retrieveFail: rf, now: 1002000 })
  assert.notStrictEqual(bothCooled.action, 'retrieve_material', '两种原木都冷却中不翻派取箱')
  // 成功只清该物品, 另一物品冷却保留; 过期自动解冻
  rf = retrieveFailRecord(rf, 'birch_log', true, 1003000)
  assert.strictEqual(developPlan({ hp: 20, food: 20, chestFood: 0, hasCamp: true, campDist: 10,
    inventory: {}, chestItems: { birch_log: 54, dark_oak_log: 53 }, retrieveFail: rf, now: 1004000 }).action, 'retrieve_material', '箱子叫拿才拿')
  assert.strictEqual(developPlan({ hp: 20, food: 20, chestFood: 0, hasCamp: true, campDist: 10,
    inventory: {}, chestItems: { dark_oak_log: 53 }, retrieveFail: rf, now: 1001000 + 300001 }).action, 'retrieve_material', '冷却过期可再取')
  // 箱里有圆石: 先取用合成石套, 不重复挖石
  const chestCobble = developPlan({ hp: 20, food: 20, chestFood: 32, hasCamp: true, campDist: 10, tableNear: true,
    inventory: { cooked_beef: 2, wooden_pickaxe: 1, stick: 8 }, chestItems: { cobblestone: 20 } })
  assert.strictEqual(chestCobble.action, 'retrieve_material', '箱子叫拿才拿')
  // 箱里铁锭够做铁工具: 先取铁跳过石套收集
  const chestIron = developPlan({ hp: 20, food: 20, chestFood: 32, hasCamp: true, campDist: 10,
    inventory: { cooked_beef: 2, wooden_pickaxe: 1, stick: 7, dark_oak_planks: 20 }, chestItems: { iron_ingot: 9 } })
  assert.strictEqual(chestIron.action, 'retrieve_material', '箱子叫拿才拿')
  // 营地附近暂时用不到的余量存分类箱; 离营地远不专程存
  const surplusInv = { cooked_beef: 2, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, cobblestone: 16, oak_log: 30, stick: 8 }
  assert.strictEqual(developPlan({ hp: 20, food: 20, chestFood: 0, hasCamp: true, campDist: 10,
    inventory: surplusInv }).action, 'store_surplus')
  assert.notStrictEqual(developPlan({ hp: 20, food: 20, chestFood: 0, hasCamp: true, campDist: 100,
    inventory: surplusInv }).action, 'store_surplus')
  // 存箱计划: 生肉留烤熟不存/苹果随身不存/腐肉留4应急只存余量
  const dep = depositPlan([{ name: 'beef', count: 10 }, { name: 'apple', count: 10 },
    { name: 'rotten_flesh', count: 10 }, { name: 'oak_log', count: 20 }], { allMaterials: true })
  assert.deepStrictEqual(dep.map(p => [p.name, p.count]), [['oak_log', 16], ['rotten_flesh', 6]])
  // 取箱刚失败5分钟内不重复派同一物品, 先本地砍树防卡死
  const retrieveCooldown = developPlan({ hp: 20, food: 20, chestFood: 32, hasCamp: true, campDist: 10,
    inventory: { cooked_beef: 2 }, chestItems: { dark_oak_log: 11 },
    retrieveFail: { item: 'dark_oak_log', at: 1000 }, now: 2000 })
  assert.strictEqual(retrieveCooldown.action, 'collect_log')
  // 03:14真机: 128格外熟羊肉箱不进计划汇总(执行maxDist128取不到), 近箱熟牛肉/远箱材料仍算
  const cip = _test.chestItemsForPlan([
    { x: 200, z: 0, owner: 'bot', items: { cooked_mutton: 10, oak_log: 5 } },
    { x: 50, z: 0, owner: 'bot', items: { cooked_beef: 2 } }], { x: 0, z: 0 })
  assert.deepStrictEqual(cip, { oak_log: 5, cooked_beef: 2 }, '远箱熟食不冒充可取, 材料/近箱熟食保留')
  assert.deepStrictEqual(_test.chestItemsForPlan([{ x: 64, z: 0, owner: 'bot', items: { cooked_mutton: 3 } }], { x: 0, z: 0 }),
    { cooked_mutton: 3 }, '床边64格整仍可取(Q1单一清单)')
  assert.deepStrictEqual(_test.chestItemsForPlan([{ x: 65, z: 0, owner: 'bot', items: { cooked_mutton: 3 } }], { x: 0, z: 0 }), {}, '65格外熟食不进单一清单')
  // 零进展跨轮次: 同key同详情第3次熔断(本地清零时永远第1次)
  const zp = { key: 'retrieve_material:cooked_mutton', ok: false, detail: '记忆里没有存 cooked_mutton 的箱子', invTotal: 20, hp: 6, food: 16, x: 0, z: 0 }
  const z1 = _test.zeroProgressDecision(null, zp)
  const z2 = _test.zeroProgressDecision({ ...zp, streak: z1.streak }, zp)
  const z3 = _test.zeroProgressDecision({ ...zp, streak: z2.streak }, zp)
  assert.strictEqual(z3.circuitOpen, true, '同零进展3次熔断')
  // 2026-12-21 07:10真机: collect_log砍不到改wander到达报ok, 原木零到账却清熔断,
  // 位置/饥饿每轮变反复翻崖耗粮。零到账连计3次熔断(白天换hunt), 到账才清零
  const zg = { key: 'collect_log:', ok: true, gain: false, detail: '到达距目标2.6格', invTotal: 20, hp: 19, food: 11, x: 0, z: 0 }
  const zg1 = _test.zeroProgressDecision(null, zg)
  const zg2 = _test.zeroProgressDecision({ ...zg, streak: zg1.streak }, { ...zg, food: 10, x: 40, z: -30 })
  const zg3 = _test.zeroProgressDecision({ ...zg, streak: zg2.streak }, { ...zg, ok: false, food: 9, x: 80, z: 20 })
  assert.strictEqual(zg3.circuitOpen, true, '砍树零到账3次熔断, wander到达/位移/掉饥饿不冒充进展')
  assert.strictEqual(_test.zeroProgressDecision({ ...zg, streak: 2 }, { ...zg, gain: true }).circuitOpen, false, '原木到账清零不熔断')
  assert.strictEqual(_test.zeroProgressGain({ action: 'collect_log' }, { cobblestone: 3 }, { cobblestone: 9 }), false, '挖到圆石不算砍树进展')
  assert.strictEqual(_test.zeroProgressGain({ action: 'collect_log' }, {}, { dark_oak_log: 2 }), true, '深色橡木到账算砍树进展')
  console.log('material use/store/emergency food tests ok')
}

// ---- 死亡复盘实质化: 同类死亡改参数阈值, 决策真变 ----
{
  const { deathThresholds, developPlan, combatDecision, oxygenDecision, movementsConfig } = _test
  const base = deathThresholds([])
  assert.strictEqual(base.huntFood, 14); assert.strictEqual(base.fleeHp, 8); assert.strictEqual(base.maxDropCap, 2)
  const th = deathThresholds([
    { cause: 'starve', key: 'starve:', count: 2 },
    { cause: 'mob', key: 'mob:zombie', count: 2 },
    { cause: 'fall', key: 'fall:', count: 1 },
    { cause: 'drown', key: 'drown:', count: 2 },
    { cause: 'lava', key: 'lava:', count: 1 }])
  assert.strictEqual(th.huntFood, 16); assert.strictEqual(th.eatFood, 12); assert.strictEqual(th.sprintFoodGate, 12)
  assert.strictEqual(th.fleeHp, 10); assert.strictEqual(th.fightMinHp, 18)
  assert.strictEqual(th.maxDropCap, 1); assert.strictEqual(th.oxygenTrigger, 9); assert.strictEqual(th.liquidCost, 16)
  // 阈值真影响决策: 饥饿15没食物, 默认先石套, 饿死过两次立刻打猎
  const inv15 = { wooden_pickaxe: 1 }
  assert.notStrictEqual(developPlan({ hp: 20, food: 15, inventory: inv15 }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 15, inventory: inv15, thresholds: th }).action, 'hunt')
  // 血17有石剑单怪: 默认打, 被怪打死过两次撤退回血
  assert.strictEqual(combatDecision({ hostiles: [{ name: 'zombie', dist: 3 }], hp: 17, hasSword: true }).act, 'fight')
  assert.strictEqual(combatDecision({ hostiles: [{ name: 'zombie', dist: 3 }], hp: 17, hasSword: true, fightMinHp: th.fightMinHp }).act, 'flee')
  // 氧气8: 默认不触发, 溺死过提前上浮
  assert.strictEqual(oxygenDecision({ oxygen: 8, headInWater: true }).act, 'none')
  assert.strictEqual(oxygenDecision({ oxygen: 8, headInWater: true, trigger: th.oxygenTrigger }).act, 'surface')
  // 摔死过: 满血满饥饿寻路下落也只许1格, 饥饿11禁疾跑
  assert.strictEqual(movementsConfig({ hp: 20, food: 20 }).maxDropDown, 2)
  assert.strictEqual(movementsConfig({ hp: 20, food: 20, thresholds: th }).maxDropDown, 2, '业主:两格走下去不搭桥,掉2无摔伤')
  assert.strictEqual(movementsConfig({ hp: 20, food: 11, thresholds: th }).allowSprinting, false)
  console.log('death threshold adaptation tests ok')
}

// ---- 床优先跳夜 ----
{
  const { developPlan } = _test
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: { white_bed: 1 } }).action, 'place_bed', '床合成立刻放+睡记campBed')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, bedNear: true, inventory: {} }).action, 'sleep')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, treeNear: true, inventory: {} }).action, 'collect_log')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: {} }).action, 'hide')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, hostileNear: true, inventory: { stone_sword: 1 } }).action, 'fight')
  assert.strictEqual(developPlan({ hp: 15, food: 20, isNight: true, hostileNear: true, inventory: { stone_sword: 1 } }).action, 'flee')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, hostileNear: true, hostileCount: 2, inventory: { stone_sword: 1 } }).action, 'flee')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, hostileNear: true, inventory: {} }).action, 'flee')
  // 合床口径(2026-12-20真机118次失败): 床3同种木板+没台再4同种, 混色总量够不算够
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { white_wool: 3, birch_planks: 3, crafting_table: 1 } }).item, 'white_bed', '有台同种木板3合床')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { white_wool: 3, birch_planks: 3 } }).action, 'collect_log', '没台木板3不够台+床, 先砍原木不反复合床')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { white_wool: 3, birch_planks: 2, oak_planks: 2, oak_log: 1 } }).item, 'oak_planks', '混色木板总量4同种最多2, 先合原木补同种')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { white_wool: 3, birch_planks: 4, oak_planks: 3 } }).item, 'white_bed', '台4一种+床3另一种可合')
  assert.strictEqual(_test.bedCraftPlan({ white_wool: 3, oak_planks: 6 }).action, 'collect_log', '同种6没台仍差1原木')
  assert.strictEqual(_test.bedCraftPlan({ white_wool: 3, oak_planks: 7 }).action, 'craft_bed')
  assert.strictEqual(_test.skillFallbackDecision('craft', 2, '材料不够或没工作台, 合成不了 white_bed').action, 'collect_log', '材料不够换砍原木不换地方反复合')
  assert.strictEqual(developPlan({ hp: 20, food: 20, sheepNear: true, inventory: { wooden_pickaxe: 1 } }).action, 'collect_stone') // 石套后再批量打羊毛
  assert.strictEqual(developPlan({ hp: 20, food: 20, sheepNear: true, bedKnown: false, inventory: { wooden_sword: 1, cooked_beef: 2 } }).action, 'hunt', '有木剑就猎羊凑羊毛, 不等石套')
  // 生肉先烤再凑羊毛(2026-12-21隔离: 生羊肉7熟食0附近有羊, 不许needWool截胡, 先挖石合炉烤)
  { const p = developPlan({ hp: 14.5, food: 9, sheepNear: true, bedKnown: false, y: 70,
      inventory: { wooden_sword: 1, wooden_pickaxe: 1, mutton: 7, white_wool: 1, black_wool: 1, brown_wool: 1, dirt: 2 } })
    assert.strictEqual(p.action, 'collect_stone', '生肉7熟食0先挖圆石合熔炉烤, 不凑羊毛: ' + JSON.stringify(p)) }
  { const src = require('fs').readFileSync(__dirname + '/skills.js', 'utf8')
    assert.ok(!src.includes("'beetroots', 'kelp', 'oak_leaves'"), '生海带不能直接吃, forage不许采kelp白忙') }
  assert.strictEqual(developPlan({ hp: 20, food: 20, chestNear: true, chestFood: 0, bedKnown: true, inventory: { cooked_beef: 8, oak_planks: 14, stone_sword: 1, stone_pickaxe: 1 } }).action, 'store_food', '熟食8留2存6进箱, 不全背身上死亡清零')
  console.log('bed priority tests ok')
}


// ---- 石套储备 + 技能派发不互相打断 ----
{
  const { stoneKitPlan, dispatchDecision, developPlan } = _test
  const empty = stoneKitPlan({ wooden_pickaxe: 1 })
  assert.strictEqual(empty.cobbleNeed, 17); assert.strictEqual(empty.stickNeed, 7)
  assert.strictEqual(empty.collectCount, 17) // 先凑缺件+熔炉, 储备后补
  assert.strictEqual(empty.reserveCollectCount, 16)
  const partial = stoneKitPlan({ stone_pickaxe: 1, cobblestone: 10 })
  assert.strictEqual(partial.cobbleNeed, 14); assert.strictEqual(partial.collectCount, 4) // 10圆石只差4凑缺件, 不卡储备
  const ready = stoneKitPlan({ stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1, furnace: 1, cobblestone: 3 })
  assert.strictEqual(ready.ready, true); assert.strictEqual(ready.collectCount, 0); assert.strictEqual(ready.reserveCollectCount, 13)
  const ironShortcut = developPlan({ hp: 20, food: 20, isNight: true, inventory: {
    wooden_pickaxe: 1, iron_ingot: 64, dark_oak_planks: 20, cobblestone: 16, crafting_table: 1 } })
  assert.strictEqual(ironShortcut.action, 'craft'); assert.strictEqual(ironShortcut.item, 'stick')
  const ironPick = developPlan({ hp: 20, food: 20, inventory: {
    wooden_pickaxe: 1, iron_ingot: 64, stick: 7, dark_oak_planks: 20, cobblestone: 16, crafting_table: 1, shield: 1 } })
  assert.strictEqual(ironPick.item, 'iron_pickaxe')
  const reserveStep = developPlan({ hp: 20, food: 20, chestFood: 32, hasCamp: true, inventory: {
    cooked_beef: 2, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1, furnace: 1, cobblestone: 3, torch: 16 } })
  assert.strictEqual(reserveStep.action, 'mine'); assert.strictEqual(reserveStep.ore, 'iron_ore') // 熟食16火把够后先挖铁做盾, 再补圆石储备
  const reserveNoTorch = developPlan({ hp: 20, food: 20, chestFood: 32, hasCamp: true, inventory: {
    cooked_beef: 2, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1, furnace: 1, cobblestone: 3 } })
  assert.strictEqual(reserveNoTorch.action, 'collect_log') // 火把0无煤无原木: 砍树烧木炭, 不派mine死锁
  // 圆石19够缺件17: 立刻合成石镐, 不再collect_stone凑33
  const enough19 = developPlan({ hp: 20, food: 17, inventory: { wooden_pickaxe: 1, wooden_axe: 1, wooden_sword: 1, cobblestone: 19, stick: 7, dark_oak_planks: 29, dark_oak_log: 25 } })
  assert.strictEqual(enough19.action, 'craft'); assert.strictEqual(enough19.item, 'stone_pickaxe')
  const { dryExposedTarget, craftTablePlan } = _test
  assert.strictEqual(dryExposedTarget(['air','stone','stone']), true)
  assert.strictEqual(dryExposedTarget(['water','air','stone']), false) // 水下/贴水石头不挖
  assert.strictEqual(dryExposedTarget(['stone','dirt']), false)
  assert.strictEqual(craftTablePlan({ dark_oak_planks: 29 }, 'furnace').action, 'craft_table') // 没台先做台再合熔炉
  assert.strictEqual(craftTablePlan({ dark_oak_log: 25 }, 'furnace').action, 'craft_planks')
  assert.strictEqual(craftTablePlan({ crafting_table: 1 }, 'furnace').action, 'place_table')
  const { tableSpotPick } = _test
  // 黑森林: 落叶层格+下面原木/树叶也放台(头顶树冠不拦), 箱子上面不放, 悬空不放
  assert.strictEqual(tableSpotPick([{ x: 1, y: 73, z: 0, dy: 0, dist: 1, here: 'leaf_litter', below: 'dark_oak_log', belowSolid: true }]).x, 1)
  assert.strictEqual(tableSpotPick([{ x: 1, y: 73, z: 0, dy: 0, dist: 1, here: 'air', below: 'chest', belowSolid: true }]), null)
  assert.strictEqual(tableSpotPick([{ x: 1, y: 73, z: 0, dy: 0, dist: 1, here: 'air', below: 'air', belowSolid: false }]), null)
  assert.strictEqual(tableSpotPick([{ x: 2, y: 74, z: 0, dy: 1, dist: 1, here: 'air', below: 'stone', belowSolid: true },
    { x: 1, y: 73, z: 0, dy: 0, dist: 2, here: 'short_grass', below: 'dirt', belowSolid: true }]).x, 1)
  assert.strictEqual(dispatchDecision(null, 'develop'), 'run')
  assert.strictEqual(dispatchDecision('develop', 'hunt'), 'preempt') // hunt找食不被任务锁堵(业主删冲突)
  assert.strictEqual(dispatchDecision('develop', 'develop'), 'duplicate')
  assert.strictEqual(dispatchDecision('develop', 'flee'), 'preempt')
  assert.strictEqual(dispatchDecision('develop', 'eat'), 'preempt')
  assert.strictEqual(dispatchDecision('idle', 'develop'), 'preempt')
  assert.strictEqual(dispatchDecision('hunt', 'collect'), 'locked')
  assert.strictEqual(dispatchDecision('hunt', 'come', { playerCommand: true }), 'preempt') // 玩家指令能切换
  assert.strictEqual(dispatchDecision('hunt', 'collect', { force: true }), 'preempt')
  // 07:48真机: develop子步骤已是hunt时外部hunt不抢占乒乓耗粮; 玩家强制仍抢占; develop在做别的事hunt照常抢占找食
  assert.strictEqual(dispatchDecision('develop', 'hunt', {}, 'hunt'), 'locked')
  assert.strictEqual(dispatchDecision('develop', 'hunt', { force: true }, 'hunt'), 'preempt')
  assert.strictEqual(dispatchDecision('develop', 'hunt', { playerCommand: true }, 'hunt'), 'preempt')
  assert.strictEqual(dispatchDecision('develop', 'hunt', {}, 'collect_stone'), 'preempt')
  // 紧急hunt回营优先: 箱粮0不回空箱乒乓继续外搜, 箱里有粮才回营取食
  assert.strictEqual(_test.huntReturnCampFirstDecision({ emergency: true, campDist: 40, returnStuck: 0, campFood: 0 }).returnFirst, false)
  assert.strictEqual(_test.huntReturnCampFirstDecision({ emergency: true, campDist: 40, returnStuck: 0, campFood: 5 }).returnFirst, true)
  assert.strictEqual(_test.huntReturnCampFirstDecision({ emergency: false, campDist: 40, returnStuck: 0, campFood: 5 }).returnFirst, false)
  assert.strictEqual(_test.huntReturnCampFirstDecision({ emergency: true, campDist: 10, returnStuck: 0, campFood: 5 }).returnFirst, false)
  // 作物负结果缓存: 同区域5分钟内不重扫96格堵保活, 走远/超时/无缓存才扫
  const neg = { at: 1000000, x: 0, z: 0 }
  assert.strictEqual(_test.forageScanDecision({ neg, pos: { x: 10, z: 0 }, now: 1100000 }).scanCrops, false)
  assert.strictEqual(_test.forageScanDecision({ neg, pos: { x: 60, z: 0 }, now: 1100000 }).scanCrops, true)
  assert.strictEqual(_test.forageScanDecision({ neg, pos: { x: 10, z: 0 }, now: 1400000 }).scanCrops, true)
  assert.strictEqual(_test.forageScanDecision({ neg: null, pos: { x: 0, z: 0 }, now: 1100000 }).scanCrops, true)
  // hunt换区采食重查: 移动>=12清已试, 树叶真冷却保留, 没走远不清
  assert.deepStrictEqual(_test.forageTriedAfterMove(['sweet_berry_bush','oak_leaves'], 32, false), [])
  assert.deepStrictEqual(_test.forageTriedAfterMove(['sweet_berry_bush','oak_leaves'], 32, true), ['oak_leaves'])
  assert.deepStrictEqual(_test.forageTriedAfterMove(['sweet_berry_bush'], 5, false), ['sweet_berry_bush'])
  console.log('stone reserve + dispatch tests ok')
}

// ---- 挖掘视线: 隔墙不挖 ----
{
  const { digLineClear } = _test
  const eye = { x: 0.5, y: 65.62, z: 0.5 }
  const target = { x: 3, y: 64, z: 0 }
  assert.strictEqual(digLineClear(eye, target, () => false), true) // 无遮挡可挖
  assert.strictEqual(digLineClear(eye, target, (x, y, z) => x === 2 && y >= 64 && y <= 66 && z === 0), false) // 中间隔墙
  assert.strictEqual(digLineClear(eye, { x: 1, y: 64, z: 0 }, () => false), true) // 相邻可挖
  console.log('dig line-of-sight tests ok')
}

// ---- 挖掘目标门禁 ----
{
  const { digGate } = _test
  assert.strictEqual(digGate('collect_stone').ok, true)
  assert.strictEqual(digGate('mine').ok, true)
  assert.strictEqual(digGate('collect_log').ok, true)
  assert.strictEqual(digGate('escape').ok, true)
  assert.strictEqual(digGate('repair').ok, true)
  assert.strictEqual(digGate('').ok, false)
  assert.strictEqual(digGate(undefined).ok, false)
  assert.strictEqual(digGate('wander').ok, false)
  console.log('dig gate tests ok')
}

// ---- 挖前统一检查 digCheck + 绕行决策 ----
{
  const { digCheck, digDetourSpots, digDetourDecision, pickTierOf, requiredPickTier } = _test
  const base = { purpose: 'collect_stone', blockName: 'stone', pickTier: 2, exposed: true, distance: 3, visible: true, diggable: true }
  assert.strictEqual(digCheck(base).ok, true) // 露头可见可挖
  assert.strictEqual(digCheck({ ...base, visible: false }).code, 'blocked') // 隔墙不挖->绕
  assert.strictEqual(digCheck({ ...base, visible: false }).action, 'detour')
  assert.strictEqual(digCheck({ ...base, exposed: false }).code, 'not_exposed') // 石头没露头换目标
  assert.strictEqual(digCheck({ ...base, purpose: 'mine', exposed: false }).ok, true) // 巷道挖自己开的面不拦
  assert.strictEqual(digCheck({ ...base, distance: 8 }).code, 'too_far')
  assert.strictEqual(digCheck({ ...base, diggable: false }).code, 'undiggable') // 基岩类
  assert.strictEqual(digCheck({ ...base, pickTier: 0 }).code, 'no_pick') // 空手不挖石
  assert.strictEqual(digCheck({ ...base, blockName: 'iron_ore', pickTier: 1 }).code, 'tool_tier') // 木镐挖铁不掉落
  assert.strictEqual(digCheck({ ...base, blockName: 'diamond_ore', pickTier: 2 }).code, 'tool_tier') // 石镐挖钻不掉
  assert.strictEqual(digCheck({ ...base, blockName: 'diamond_ore', pickTier: 3 }).ok, true)
  assert.strictEqual(digCheck({ ...base, blockName: 'obsidian', pickTier: 3 }).code, 'tool_tier')
  assert.strictEqual(digCheck({ ...base, protectedReason: '家保护区' }).code, 'protected')
  assert.strictEqual(digCheck({ purpose: 'repair', blockName: 'crafting_table', protectedReason: '家保护区', ownTemp: true, distance: 2, visible: true, diggable: true }).ok, true) // 自己临时台可回收
  assert.strictEqual(digCheck({ purpose: 'escape', blockName: 'oak_planks', distance: 1, visible: true, diggable: true }).code, 'manmade') // 脱困不挖人造
  assert.strictEqual(digCheck({ purpose: 'escape', blockName: 'dirt', distance: 1, visible: true, diggable: true }).ok, true)
  assert.strictEqual(digCheck({ purpose: '', blockName: 'stone', visible: true }).ok, false)
  assert.strictEqual(pickTierOf(['wooden_pickaxe', 'iron_pickaxe', 'stick']), 3)
  assert.strictEqual(pickTierOf([]), 0)
  assert.strictEqual(requiredPickTier('coal_ore'), 1); assert.strictEqual(requiredPickTier('deepslate_iron_ore'), 2)
  assert.strictEqual(requiredPickTier('oak_log'), 0)
  // 绕行站位: 只取水平空气邻格, 近的先试
  const spots = digDetourSpots({ x: 10, y: 64, z: 10 }, [
    { dx: 1, dy: 0, dz: 0, name: 'air' }, { dx: -1, dy: 0, dz: 0, name: 'stone' },
    { dx: 0, dy: 1, dz: 0, name: 'air' }, { dx: 0, dy: 0, dz: 1, name: 'cave_air' }], { x: 10, z: 14 })
  assert.deepStrictEqual(spots.map(s => [s.x, s.z]), [[10, 11], [11, 10]])
  assert.strictEqual(digDetourDecision({ visible: true }).action, 'dig')
  assert.strictEqual(digDetourDecision({ visible: false, triedDetours: 0, hasSpots: true }).action, 'detour')
  assert.strictEqual(digDetourDecision({ visible: false, triedDetours: 2, hasSpots: true }).action, 'blacklist') // 绕2次还不行换目标
  assert.strictEqual(digDetourDecision({ visible: false, triedDetours: 0, hasSpots: false }).action, 'blacklist')
  console.log('dig check + detour tests ok')
}

// ---- 死亡复盘 ----
{
  const { classifyDeath, deathLesson, mergeLesson } = _test
  assert.strictEqual(classifyDeath({ food: 1, hp: 2 }).cause, 'starve')
  assert.strictEqual(classifyDeath({ headSolid: true }).cause, 'suffocation')
  assert.strictEqual(classifyDeath({ inLava: true }).cause, 'lava')
  assert.strictEqual(classifyDeath({ vy: -1.2, food: 20 }).cause, 'fall')
  assert.strictEqual(classifyDeath({ hostile: 'phantom', food: 20, vy: 0 }).cause, 'mob')
  const e1 = deathLesson({ hp: 3, food: 1, pos: { x: 1, y: 64, z: 2 }, gear: 'stone_sword', cooked: 0, skill: 'hunt' })
  assert.ok(e1.text.includes('饿死') && e1.text.includes('饥饿1') && e1.text.includes('熟食常备16'))
  let lessons = mergeLesson([], e1)
  lessons = mergeLesson(lessons, deathLesson({ hp: 2, food: 0, pos: { x: 5, y: 64, z: 5 } }))
  assert.strictEqual(lessons.length, 1); assert.strictEqual(lessons[0].count, 2)
  console.log('death review tests ok')
}

// ---- 受伤记攻击者 source / 死亡分清怪还是玩家轻拍 ----
{
  const { classifyHitSource, heldKindOf, attackerText, classifyDeath, deathLesson, mergeLesson } = _test
  const now = 1000000
  assert.strictEqual(heldKindOf(null), 'hand')
  assert.strictEqual(heldKindOf('iron_sword'), 'weapon')
  assert.strictEqual(heldKindOf('dirt'), 'item')
  // 玩家空手轻拍: 刚挥手+贴身+击退对+伤害1
  const tap = classifyHitSource({ now, damage: 1, hpBefore: 20, hpAfter: 19, env: { food: 20 },
    candidates: [{ kind: 'player', name: 'player', username: 'Steve', dist: 1.8, heldItem: null, swingAgeMs: 120, knockAlign: 0.9 }] })
  assert.strictEqual(tap.type, 'player'); assert.strictEqual(tap.severity, 'light')
  assert.strictEqual(tap.reaction, 'tease_reply'); assert.strictEqual(tap.username, 'Steve')
  assert.ok(attackerText(tap).includes('玩家Steve轻拍') && attackerText(tap).includes('空手'))
  // 玩家拿剑打: 重打撤退问原因
  const sword = classifyHitSource({ now, damage: 6, hpBefore: 20, hpAfter: 14, env: { food: 20 },
    candidates: [{ kind: 'player', name: 'player', username: 'Steve', dist: 2.2, heldItem: 'iron_sword', swingAgeMs: 100, knockAlign: 0.8 }] })
  assert.strictEqual(sword.type, 'player'); assert.strictEqual(sword.severity, 'heavy')
  assert.strictEqual(sword.reaction, 'retreat_ask'); assert.strictEqual(sword.heldKind, 'weapon')
  // 空手连续拍3次(10秒窗口)=重打
  const repeat = classifyHitSource({ now, damage: 1, hpBefore: 17, hpAfter: 16, env: { food: 20 },
    recentHits: [{ key: 'Steve', at: now - 3000, damage: 1 }, { key: 'Steve', at: now - 1500, damage: 1 }],
    candidates: [{ kind: 'player', name: 'player', username: 'Steve', dist: 1.5, heldItem: null, swingAgeMs: 90, knockAlign: 0.7 }] })
  assert.strictEqual(repeat.severity, 'heavy'); assert.strictEqual(repeat.hits, 3)
  const nightTap = classifyHitSource({ now, damage: 1.5, hpBefore: 15, hpAfter: 13.5,
    env: { food: 17, isNight: true, hostileNear24: true },
    candidates: [{ kind: 'player', name: 'player', username: 'Steve', dist: 1.8, heldItem: null, swingAgeMs: 100, knockAlign: 0.9 }] })
  assert.strictEqual(nightTap.severity, 'heavy', '夜里有怪轻拍也撤退不站着挨打')
  assert.strictEqual(_test.playerFleeDecision({ severity: 'heavy', hp: 19, windowDamage: 1 }).act, 'flee', '玩家重打真跑开不站桩问话')
  assert.strictEqual(_test.playerFleeDecision({ severity: 'light', hp: 7, windowDamage: 1 }).act, 'flee', '血<8一律跑不调情')
  assert.strictEqual(_test.playerFleeDecision({ severity: 'light', hp: 19, windowDamage: 1 }).act, 'tease', '轻拍血够才调皮')
  assert.strictEqual(_test.bedWakeDecision({ isSleeping: true, timeOfDay: 1000, elapsedMs: 1000 }).wake, true)
  assert.strictEqual(_test.bedWakeDecision({ isSleeping: true, timeOfDay: 18000, elapsedMs: 61000, othersOnline: true }).wake, false)
  assert.strictEqual(_test.bedWakeDecision({ isSleeping: true, timeOfDay: 18000, elapsedMs: 71000, othersOnline: true }).wake, true)
  assert.strictEqual(_test.blockedChatDecision({ surrounding: ['air', 'grass_block'], blockedDirs: 1, diggableDirs: 0 }).say, false)
  assert.strictEqual(_test.blockedChatDecision({ surrounding: ['oak_door', 'cobblestone', 'cobblestone'], blockedDirs: 4, diggableDirs: 0 }).say, true)
  assert.strictEqual(_test.chatCategory('我卡在这了谁来开个门'), 'stuck_help')
  assert.strictEqual(_test.chatCategory('拍我干嘛'), 'player_tap')
  const sent = new Map()
  assert.strictEqual(_test.chatGate(sent, '我卡住了开个门', { now, hasPlayers: true }), true)
  assert.strictEqual(_test.chatGate(sent, '被挡住了帮我开一下', { now: now + 1000, hasPlayers: true }), false)
  assert.strictEqual(_test.campAestheticDecision({ floorNames: Array(25).fill('grass_block'),
    wallNames: Array(46).fill('cobblestone'), functionalPositions: [{ dx: 2, dz: -2 }, { dx: -2, dz: -2 }],
    torchPositions: [{ dx: -2, dz: -2 }, { dx: 2, dz: -2 }, { dx: -2, dz: 2 }, { dx: 2, dz: 2 }], strayPads: 0 }).ok, true)
  assert.strictEqual(_test.campAestheticDecision({ floorNames: ['dirt', 'cobblestone', 'oak_planks'],
    wallNames: ['dirt', 'cobblestone', 'oak_planks'], functionalPositions: [{ dx: 0, dz: 0 }],
    torchPositions: [], strayPads: 5 }).ok, false)
  // 僵尸打: 怪, 反射战斗/逃
  const zombie = classifyHitSource({ now, damage: 3, hpBefore: 20, hpAfter: 17, env: { food: 20 },
    candidates: [{ kind: 'mob', name: 'zombie', dist: 1.6, heldItem: null, swingAgeMs: 150, knockAlign: 0.85 }] })
  assert.strictEqual(zombie.type, 'mob'); assert.strictEqual(zombie.name, 'zombie')
  assert.strictEqual(zombie.reaction, 'combat_or_flee')
  // 骷髅远射: 12格挥手也认
  const skel = classifyHitSource({ now, damage: 4, hpBefore: 20, hpAfter: 16, env: { food: 20 },
    candidates: [{ kind: 'mob', name: 'skeleton', dist: 12, heldItem: 'bow', swingAgeMs: 400, knockAlign: 0.6 }] })
  assert.strictEqual(skel.type, 'mob'); assert.strictEqual(skel.name, 'skeleton')
  // 摔落时玩家站旁边没挥手: 环境摔落, 不冤枉玩家
  const fall = classifyHitSource({ now, damage: 5, hpBefore: 20, hpAfter: 15,
    env: { food: 20, onGround: true, minVy: -1.1 },
    candidates: [{ kind: 'player', name: 'player', username: 'Steve', dist: 2, heldItem: null, swingAgeMs: null, knockAlign: null }] })
  assert.strictEqual(fall.type, 'environment'); assert.strictEqual(fall.envKind, 'fall')
  // 岩浆/溺水/窒息/饥饿
  assert.strictEqual(classifyHitSource({ now, damage: 4, env: { inLava: true }, candidates: [] }).envKind, 'lava')
  assert.strictEqual(classifyHitSource({ now, damage: 1, env: { headInWater: true, oxygen: 0 }, candidates: [] }).envKind, 'drown')
  assert.strictEqual(classifyHitSource({ now, damage: 1, env: { headSolid: true }, candidates: [] }).envKind, 'suffocation')
  assert.strictEqual(classifyHitSource({ now, damage: 1, env: { food: 0 }, candidates: [] }).envKind, 'starve')
  // 空手玩家在旁但掉6血: 空手打不出, 不认他 -> unknown
  const notTap = classifyHitSource({ now, damage: 6, hpBefore: 20, hpAfter: 14, env: { food: 20 },
    candidates: [{ kind: 'player', name: 'player', username: 'Steve', dist: 2, heldItem: null, swingAgeMs: 100, knockAlign: 0.9 }] })
  assert.strictEqual(notTap.type, 'unknown')
  // 两人贴身都没挥手证据: unknown 不瞎猜
  const amb = classifyHitSource({ now, damage: 1, env: { food: 20 },
    candidates: [
      { kind: 'player', name: 'player', username: 'Steve', dist: 1.6, heldItem: null, swingAgeMs: null, knockAlign: null },
      { kind: 'player', name: 'player', username: 'Alex', dist: 1.9, heldItem: null, swingAgeMs: null, knockAlign: null }] })
  assert.strictEqual(amb.type, 'unknown')
  // 没候选没环境: unknown
  assert.strictEqual(classifyHitSource({ now, damage: 2, env: { food: 20 }, candidates: [] }).type, 'unknown')
  // 死亡分清: 怪杀 / 玩家重打 / 残血轻拍(不记仇, 教训残血先回血) / 摔死
  const mobDeath = deathLesson({ hp: 3, food: 18, pos: { x: 1, y: 64, z: 2 }, gear: 'stone_sword',
    attacker: { type: 'mob', name: 'zombie', damage: 3, dist: 1.5, at: now }, attackerAgeMs: 500, at: now })
  assert.strictEqual(mobDeath.cause, 'mob'); assert.ok(mobDeath.text.includes('被zombie打死') && mobDeath.text.includes('攻击者[怪zombie'))
  const playerDeath = deathLesson({ hp: 5, food: 18, pos: { x: 1, y: 64, z: 2 },
    attacker: { type: 'player', username: 'Steve', severity: 'heavy', heldItem: 'iron_sword', heldKind: 'weapon', damage: 6, dist: 2, at: now }, attackerAgeMs: 300, at: now })
  assert.strictEqual(playerDeath.cause, 'player'); assert.ok(playerDeath.text.includes('被玩家Steve拿iron_sword打死'))
  assert.ok(playerDeath.text.includes('不主动攻击玩家'))
  const tapDeath = deathLesson({ hp: 1, food: 18, pos: { x: 1, y: 64, z: 2 }, hostile: 'zombie',
    attacker: { type: 'player', username: 'Steve', severity: 'light', heldItem: null, heldKind: 'hand', damage: 1, dist: 1.8, at: now }, attackerAgeMs: 200, at: now })
  assert.strictEqual(tapDeath.cause, 'player_tap_lowhp', '残血轻拍不记成怪杀')
  assert.strictEqual(tapDeath.noGrudge, true)
  assert.ok(tapDeath.text.includes('残血') && tapDeath.text.includes('残血先回血') && tapDeath.text.includes('不记仇'))
  // 残血轻拍重复合并计数 xN(不同玩家也合并, 教训是回血不是记仇)
  let tapLessons = mergeLesson([], tapDeath)
  tapLessons = mergeLesson(tapLessons, deathLesson({ hp: 1, food: 18, pos: { x: 9, y: 64, z: 9 },
    attacker: { type: 'player', username: 'Alex', severity: 'light', heldKind: 'hand', damage: 1, at: now }, attackerAgeMs: 100, at: now }))
  assert.strictEqual(tapLessons.length, 1); assert.strictEqual(tapLessons[0].count, 2)
  // 攻击者记录太旧(>8秒)不冒充死因, 回落环境判定
  assert.strictEqual(classifyDeath({ vy: -1.2, food: 20, attackerAgeMs: 60000,
    attacker: { type: 'player', username: 'Steve', severity: 'light', heldKind: 'hand', damage: 1, at: now - 60000 }, at: now }).cause, 'fall')
  console.log('hit source + death attacker tests ok')
}
// 战斗判断
assert.strictEqual(_test.combatThrottleDecision({ consecutiveNoAttack: 1 }).waitMs, 600, 'combat不出手节流600ms')
assert.strictEqual(_test.combatThrottleDecision({ consecutiveNoAttack: 2 }).circuitOpen, false, 'combat2次未熔断')
assert.strictEqual(_test.combatThrottleDecision({ consecutiveNoAttack: 3 }).circuitOpen, true, 'combat连续3次熔断')
assert.strictEqual(_test.combatDecision({ hostiles: [], hp: 20 }).act, 'none')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'creeper', dist: 5 }], hp: 20, hasSword: true }).act, 'flee', '苦力怕没弓不贴身')
// 苦力怕退7格保命反射: 7格内满血也退, 7格外不触发, 氧气上浮不抢
assert.strictEqual(_test.creeperReflexDecision({ creeperDist: 6.9 }).act, 'flee', '苦力怕6.9格退7格外')
assert.strictEqual(_test.creeperReflexDecision({ creeperDist: 3 }).act, 'flee', '苦力怕贴脸立刻退')
assert.strictEqual(_test.creeperReflexDecision({ creeperDist: 7 }).act, null, '苦力怕7格外不触发')
assert.strictEqual(_test.creeperReflexDecision({ creeperDist: null }).act, null, '没苦力怕不触发')
assert.strictEqual(_test.creeperReflexDecision({ creeperDist: 3, oxygenBusy: true }).act, null, '氧气上浮不抢方向盘')
// 2026-12-18 00:59真机: 血8骷髅12格两箭打死, 远程怪20格残血反射+掉血>=3.5撤
assert.strictEqual(_test.rangedReflexDecision({ name: 'skeleton', dist: 12, hp: 8 }).act, 'flee', '残血骷髅12格撤找掩体')
assert.strictEqual(_test.rangedReflexDecision({ name: 'skeleton', dist: 12, hp: 20 }).act, null, '满血远骷髅不打断主线')
assert.strictEqual(_test.rangedReflexDecision({ name: 'zombie', dist: 12, hp: 8 }).act, null, '近战怪12格不走远程反射')
assert.strictEqual(_test.rangedReflexDecision({ hp: 8, hpDrop: 4.5 }).act, 'flee', '4秒掉血4.5立刻撤')
assert.strictEqual(_test.rangedReflexDecision({ name: 'pillager', dist: 15, hp: 16, count: 2 }).act, 'flee', '两只掠夺者血16也找掩体')
assert.strictEqual(_test.coverSpotPick([{x:1,occluded:false,distBot:2,distRanged:20},{x:2,occluded:true,distBot:4,distRanged:18,heightDiff:0}]).x, 2, '掩体只选视线挡住的')
assert.strictEqual(_test.coverSpotPick([{x:1,occluded:true,distBot:2,distRanged:20,hazard:true}]), null, '危害落点不选掩体')
assert.strictEqual(_test.coverSpotPick([{x:1,occluded:true,distBot:2,distRanged:20,heightDiff:5}]), null, '悬崖掩体不选')
assert.strictEqual(_test.coverHideDecision({hp:15,food:10}).hide, false, '血15夜里不原地躲掩体循环(04:27真机flee每6秒重派)')
assert.strictEqual(_test.coverHideDecision({hp:10,food:15}).hide, true, '残血10躲掩体喘气')
assert.strictEqual(_test.coverHideDecision({hp:10,food:8}).hide, false, '饿极不躲到饿死继续撤换区域')
assert.strictEqual(_test.coverHideDecision({hp:11,food:18,nearestMeleeDist:1.2}).hide, false, '02:01真机zombie贴脸1.2格不躲掩体报ok被连打致死')
assert.strictEqual(_test.coverHideDecision({hp:11,food:18,nearestMeleeDist:5.9}).hide, false, '近战<6格不躲掩体')
assert.strictEqual(_test.coverHideDecision({hp:11,food:18,nearestMeleeDist:6}).hide, true, '近战6格外残血可躲掩体挡远程')
assert.strictEqual(_test.coverHideDecision({hp:11,food:18,nearestMeleeDist:999}).hide, true, '无近战残血躲掩体不变')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'creeper', dist: 10 }], hp: 20, hasSword: true, hasBow: true }).act, 'bow', '苦力怕有弓拉开射')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }, { name: 'spider', dist: 7 }], hp: 20, hasSword: true }).act, 'flee', '多怪撤退')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }], hp: 18, hasSword: true }).act, 'fight', '单怪血够打')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }], hp: 12, hasSword: true }).act, 'flee', '单怪血不够撤')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }], hp: 20, hasSword: false }).act, 'flee', '没剑撤')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'enderman', dist: 2 }], hp: 20, hasSword: true }).act, 'flee', '末影人不主动打')
// 2026-12-21 05:37真机: 水里溺尸硬打垫高失败站着挨打死亡138, 水里不打不垫先上岸
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'drowned', dist: 2 }], hp: 20, hasSword: true, inWater: true }).act, 'flee', '水里溺尸满血有剑也撤上岸')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'drowned', dist: 2 }], hp: 20, hasSword: true, inWater: false }).act, 'fight', '干地单溺尸照打不误伤')
assert.strictEqual(_test.combatPillarDecision({ hostiles: [{ name: 'drowned', dist: 3 }], pads: 5, hasSword: true, inWater: true }).act, 'flee', '水里不垫高')
assert.strictEqual(_test.combatPillarDecision({ hostiles: [{ name: 'drowned', dist: 3 }], pads: 5, hasSword: true }).act, 'pillar_fight', '干地溺尸贴身仍垫高')
console.log('combatDecision OK')

// 发育计划驱动: 石套->营地->储备->铁->钻石, 无游荡
const stoneKit={stone_pickaxe:1,stone_axe:1,stone_sword:1,stone_shovel:1,furnace:1,cobblestone:16,cooked_mutton:8,white_wool:3,oak_planks:3}
assert.notStrictEqual(_test.developPlan({inventory:stoneKit,hp:20,food:20,hasCamp:false,chestFood:32,bedNear:true}).action,'camp','旧营地废弃后不原地建营地')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:1},hp:20,food:20,hasCamp:true,chestFood:32,bedNear:true}).action, 'retrieve_food','常备<2箱里有储备先取补2')
assert.notStrictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:1},hp:20,food:20,hasCamp:true,chestFood:2,chestFoodDist:375,bedNear:true}).action, 'retrieve_food','存粮箱375格远不跨图取食送死, 就地发育')
assert.notStrictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:0},hp:20,food:20,hasCamp:true,chestFood:4,chestFoodDist:50,isNight:true}).action, 'retrieve_food','夜里满饥饿不跨怪区取食连死, 天亮再取')
assert.notStrictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:0},hp:20,food:20,hasCamp:true,chestFood:4,chestFoodDist:50,hostileNear:true}).action, 'retrieve_food','怪近不取食先保命')
assert.notStrictEqual(_test.developPlan({inventory:{cooked_mutton:0,oak_planks:9},hp:20,food:20,hasCamp:true,chestFood:4,chestFoodDist:50,campBedKnown:true}).action, 'retrieve_food','白天无武器不跨怪区取食连死, 先补武器')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:0,white_wool:0},hp:20,food:20,hasCamp:true,chestFood:4,chestFoodDist:10,isNight:true,campBedKnown:true}).action,'sleep','夜里有床先睡设重生, 不为常备取食')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:4,oak_planks:14},hp:20,food:20,hasCamp:true,chestFood:0,bedNear:true}).action, 'store_food','熟食4留2立刻存')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:2,torch:16},hp:20,food:20,hasCamp:true,chestFood:32,bedNear:true}).action,'mine','留2+箱存挖铁做盾')
console.log('develop order OK')
// 火把死锁(DeepSeek二轮): 盾分支火把<16先火把; 煤<4无露头煤烧木炭; 有露头煤地面挖
assert.strictEqual(_test.torchPlanDecision({torch:16},{}),null,'火把够不派火把步骤')
assert.strictEqual(_test.torchPlanDecision({coal:4,stick:4},{}).item,'torch','煤+木棍够合火把')
assert.strictEqual(_test.torchPlanDecision({coal:4},{}).action,'collect_log','有煤没木棍先砍原木补木棍不空合火把')
assert.strictEqual(_test.torchPlanDecision({},{coalNear:true}).ore,'coal_ore','露头煤地面挖')
assert.deepStrictEqual([_test.torchPlanDecision({oak_log:8},{}).action,_test.torchPlanDecision({oak_log:8},{}).item],['smelt','oak_log'],'无煤无露头烧木炭')
assert.strictEqual(_test.torchPlanDecision({},{}).action,'collect_log','无原木先砍树烧木炭')
const shieldNoTorch=_test.developPlan({inventory:{...stoneKit,cooked_mutton:2,chestFood:32,oak_log:8},hp:20,food:20,hasCamp:true,chestFood:32,bedNear:true})
assert.strictEqual(shieldNoTorch.action,'smelt','熟食16没盾火把0: 先烧木炭不派mine挖铁死锁')
const shieldTorchOk=_test.developPlan({inventory:{...stoneKit,cooked_mutton:2,torch:16},hp:20,food:20,hasCamp:true,chestFood:32,bedNear:true})
assert.deepStrictEqual([shieldTorchOk.action,shieldTorchOk.ore],['mine','iron_ore'],'火把够才挖铁做盾')
assert.strictEqual(_test.skillFallbackDecision('mine',2).action,'collect_stone','mine连败2次失败阶梯换挖石')
assert.strictEqual(_test.skillFallbackDecision('mine',1),null,'mine连败1次不换法')
console.log('torch deadlock OK')
assert.strictEqual(_test.mineMethod({y:64,targetY:-54}).method,'staircase')
assert.strictEqual(_test.mineMethod({y:-54,targetY:-54,ore:'diamond_ore'}).method,'branch')
assert.strictEqual(_test.mineMethod({y:40,targetY:16,caveNear:true,hasTorch:true,hp:20}).method,'cave')
console.log('mineMethod OK')
assert.strictEqual(_test.orePickable('iron_ore',1),false,'木镐挖铁不掉')
assert.strictEqual(_test.orePickable('iron_ore',2),true)
assert.strictEqual(_test.orePickable('deepslate_diamond_ore',2),false,'石镐挖钻石不掉')
assert.strictEqual(_test.orePickable('coal_ore',1),true)
console.log('orePickable OK')

// 家园保护/固定矿井/熔炉记忆
{
  const mem = { places: [{ name: '生存基地', category: 'survival_base', x: 0, z: 0 }, { name: '人工矿井入口', category: 'mine', x: 60, y: 64, z: 0 }] }
  assert.ok(_test.nearHome(mem, { x: 10, z: 0 }), '营地周边保护区')
  assert.strictEqual(_test.nearHome(mem, { x: 60, z: 0 }), null, '矿井不在保护区')
  assert.strictEqual(_test.mineSitePlan(mem).action, 'goto_shaft')
  assert.strictEqual(_test.mineSitePlan({ places: [{ name: '矿洞', category: 'mine', x: 1, z: 2 }] }).action, 'goto_cave')
  assert.strictEqual(_test.mineSitePlan({}).action, 'establish_shaft')
  const rec = _test.furnaceRecord({ x: 1, y: 64, z: 2 }, 'mutton', 8, 1000, true)
  assert.strictEqual(rec.readyAt, 1000 + 80000 + 3000)
  const m2 = {}; _test.upsertFurnace(m2, rec)
  assert.strictEqual(_test.furnaceDue(m2, rec.readyAt - 1), null, '没到时不取不守')
  assert.strictEqual(_test.furnaceDue(m2, rec.readyAt).item, 'mutton', '到时回来取')
  assert.strictEqual(_test.developPlan({ hp: 20, food: 20, furnaceDue: rec, inventory: {} }).action, 'collect_furnace')
  assert.strictEqual(_test.fuelCountFor('oak_planks', 4), 3, '4猪排需3木板燃料, 不是2')
  assert.strictEqual(_test.fuelCountFor('coal', 16), 2)
  assert.strictEqual(_test.furnaceInterruptDecision(m2, rec.readyAt, {x:0,z:0}, 20).action, 'collect_furnace', 'hunt中断取炉')
  assert.strictEqual(_test.furnaceInterruptDecision(m2, rec.readyAt, {x:500,z:0}, 20), null, '太远不回头')
  // 陈年旧炉: 1块肉83格外不拖人, 选最近值得取的; 失败3次不再选
  const stale = { furnaces: [
    { x: -92, y: 64, z: 164, item: 'mutton', count: 1, readyAt: 1000, fails: 1 },
    { x: -17, y: 72, z: -7, item: 'mutton', count: 7, readyAt: 1000 },
    { x: 0, y: 64, z: 10, item: 'porkchop', count: 4, readyAt: 1000, fails: 3 } ] }
  assert.strictEqual(_test.furnaceDue(stale, 2000, { x: -106, z: 85 }).count, 7, '1块肉不专程, 但批量7块128格值得取')
  assert.strictEqual(_test.furnaceDue(stale, 2000, { x: -20, z: 0 }).count, 7, '多台旧炉选最近批量炉')
  assert.strictEqual(_test.developPlan({ hp: 14, food: 11, inventory: {} }).action, 'collect_log', '饥饿11没石套先砍树做工具不空手远猎')
  assert.strictEqual(_test.furnaceDue({ furnaces: [{ x: -151, y: 64, z: -95, item: 'porkchop', count: 6, readyAt: 1000 }] }, 2000, { x: -142, z: -4 }).count, 6, '批量6块炉子92格也要回去取')
  assert.deepStrictEqual(_test.fuelPlan({ stick: 5, oak_log: 3 }, 6).plan, [{ name: 'oak_log', count: 3 }, { name: 'stick', count: 3 }], '多种燃料凑够6件')
  assert.strictEqual(_test.fuelPlan({ stick: 5 }, 6).enough, false, '5木棍烧不完6块')
  assert.strictEqual(_test.cookBatchDecision({raw:3,cooked:2,target:18,msLeft:300000}).cook, true, '熟食<8生肉立刻烤不攒批量(业主截图4块生肉没烤)')
  assert.strictEqual(_test.cookBatchDecision({raw:8,cooked:2,target:18}).cook, true, '攒够8批量烤')
  assert.strictEqual(_test.cookBatchDecision({raw:6,cooked:2,target:18}).cook, true, '生肉6块就批量烤(Gemini P0-1)')
  assert.strictEqual(_test.cookBatchDecision({raw:5,cooked:2,target:18,msLeft:300000}).cook, true, '熟食<8生肉5立刻烤')
  assert.strictEqual(_test.cookBatchDecision({raw:3,cooked:15,target:18}).cook, true, '烤完达标就烤')
  { const src=require('fs').readFileSync(__dirname+'/skills.js','utf8'); assert.ok(!src.includes('async function cookRaw (force = false) { if (needWool) return'), '凑羊毛hunt也必须烤生肉, needWool不许跳过cookRaw(05:50生羊肉3死亡清零)'); assert.ok(src.includes('const cookTarget = Math.max(targetCooked'), 'needWool时targetCooked=0不许让smelt循环秒break') }
  { const src=require('fs').readFileSync(__dirname+'/skills.js','utf8'); assert.ok(src.includes('if (gate.flee) { await impl.flee({}, gen)'), 'hunt门禁要求撤退必须真撤, 不吞成核心件连败熔断砍树空转(06:24真机)'); assert.ok(!src.includes('核心件不齐且已在develop内'), '门禁失败detail须写真实原因不冒充核心件不齐') }
  assert.strictEqual(_test.huntGateDecision({food:16,hp:12,hasCoreKit:true,hasWeapon:true,dangerNear:true}).flee, true, '残血危险区门禁=撤退')
  assert.strictEqual(_test.developPlan({ hp: 14, food: 14, inventory: { stone_pickaxe: 1, stone_sword: 1, mutton: 1, cobblestone: 2 }, furnaceNear: true }).action, 'collect_stone', '生肉没熔炉圆石不够先挖石合炉烤不转hunt')
  assert.strictEqual(_test.developPlan({ hp: 20, food: 20, inventory: { wooden_pickaxe: 4, stone_pickaxe: 3, wooden_sword: 2, stone_sword: 1, cooked_beef: 2 } }).action, 'organize', '重复工具多余>=3整理去重存安全箱')
  // 树叶只紧急限量采苹果, 不无目的砍
  assert.strictEqual(_test.leafForageDecision({food:14,hp:20}).ok, false, '不紧急不采树叶')
  assert.strictEqual(_test.leafForageDecision({food:5,hp:20,raw:3}).ok, false, '有生肉先烤不采叶')
  assert.strictEqual(_test.leafForageDecision({food:5,hp:20,apples:2}).ok, false, '有苹果不采叶')
  assert.strictEqual(_test.leafForageDecision({food:5,hp:20,msSinceLeaf:600000}).ok, false, '30分钟冷却不重复采')
  assert.strictEqual(_test.leafForageDecision({food:8,hp:7,nearestLeafDist:3}).ok, false, '饥饿8血7不砍叶, 专心打猎回营地(11:18实证)')
  assert.strictEqual(_test.leafForageDecision({food:8,hp:11,nearestLeafDist:3,huntZeroStreak:3}).ok, true, 'hunt零收获3轮饥饿8残血限量采苹果不空猎')
  assert.strictEqual(_test.leafForageDecision({food:5,hp:20,nearestLeafDist:24}).ok, false, '树叶24格外不追')
  const leafOk = _test.leafForageDecision({food:5,hp:20,nearestLeafDist:4})
  assert.strictEqual(leafOk.ok, true, '真紧急且树叶在手边才采叶碰苹果')
  assert.strictEqual(leafOk.limit, 4, '限量4片')
  // 发育主线写死顺序验收推进
  assert.strictEqual(_test.mainlineProgress({inventory:{}}).currentName, '砍树')
  assert.strictEqual(_test.mainlineProgress({inventory:{oak_log:3}}).currentName, '木镐')
  assert.strictEqual(_test.mainlineProgress({inventory:{wooden_pickaxe:1}}).currentName, '石套')
  assert.strictEqual(_test.mainlineProgress({inventory:{stone_pickaxe:1,stone_sword:1,stone_axe:1,stone_shovel:1}}).currentName, '常备熟食')
  assert.strictEqual(_test.mainlineProgress({inventory:{stone_pickaxe:1,stone_sword:1,stone_axe:1,stone_shovel:1,cooked_beef:2}}).currentName, '营地')
  assert.strictEqual(_test.mainlineProgress({inventory:{stone_pickaxe:1,stone_sword:1,stone_axe:1,stone_shovel:1,cooked_beef:2},hasCamp:true}).currentName, '床边存粮')
  assert.strictEqual(_test.mainlineProgress({inventory:{stone_pickaxe:1,stone_sword:1,stone_axe:1,stone_shovel:1,cooked_beef:2},hasCamp:true,chestFood:2}).currentName, '铁套')
  // 评分闭环: 只认实数, 石套30+烤肉30+食物箱20+营地床10+生存10
  assert.strictEqual(_test.furnaceBusyDecision({name:'mutton',count:2}, null, 'chicken').busy, true, '炉里有羊肉不硬塞鸡肉')
  assert.strictEqual(_test.furnaceBusyDecision(null, {name:'cooked_mutton',count:2}, 'chicken').takeOutput, true, '输出格先取成品')
  assert.strictEqual(_test.furnaceBusyDecision(null, null, 'chicken').busy, false, '空炉可开炉')
  assert.strictEqual(_test.furnaceBusyDecision({name:'chicken',count:1}, null, 'chicken').busy, false, '同物品可续加')
  // 第一阶段100分: 铁甲30+铁工具30+食物储备25+垫脚15, 四项实数
  assert.strictEqual(_test.progressScore({inventory:{},hp:20,food:20}).score, 0, '空背包0分')
  assert.strictEqual(_test.progressScore({inventory:{stone_pickaxe:1,stone_sword:1,stone_axe:1,stone_shovel:1},hp:20,food:20}).score, 0, '石套不计第一阶段分')
  const stage1Full = {iron_helmet:1,iron_chestplate:1,iron_leggings:1,iron_boots:1,
    iron_pickaxe:1,iron_sword:1,iron_axe:1,iron_shovel:1,iron_hoe:1,shield:1,cooked_beef:2,dirt:32,cobblestone:32}
  assert.strictEqual(_test.progressScore({inventory:stage1Full,chestFood:30}).score, 100, '第一阶段全部完成100分')
  assert.strictEqual(_test.progressScore({inventory:stage1Full,chestFood:30}).stage1Done, true, '满分stage1Done')
  assert.strictEqual(_test.progressScore({inventory:{iron_helmet:1,iron_chestplate:1,iron_leggings:1,iron_boots:1}}).parts.ironArmor, 30, '铁甲全套30')
  assert.strictEqual(_test.progressScore({inventory:{iron_pickaxe:1,iron_sword:1,iron_axe:1,iron_shovel:1,iron_hoe:1,shield:1}}).parts.ironTools, 30, '铁工具全套30')
  assert.strictEqual(_test.progressScore({inventory:{cooked_beef:16,beef:16},chestFood:16}).parts.foodReserve, 25, '食物储备熟食+箱粮32满分生肉不计')
  assert.strictEqual(_test.progressScore({inventory:{dirt:64}}).parts.scaffold, 15, '垫脚64满分')
  assert.ok(_test.progressScore({inventory:{}}).missing.includes('铁胸甲'), '缺件清单实数')
  assert.ok(_test.progressScore({inventory:{wooden_pickaxe:1},hp:20,food:20}).correction.includes('只记录不指挥'), '评分只记录不指挥顺序')
  const auditBase = _test.progressAuditDecision({}, {score:10,correction:'挖石'}, 1000)
  assert.strictEqual(auditBase.reflectionDue, false, '建基线不反思')
  const auditStuck = _test.progressAuditDecision(auditBase.record, {score:10,correction:'换猎区'}, 1000 + 1800000)
  assert.strictEqual(auditStuck.reflectionDue, true, '30分钟分数没涨触发反思')
  assert.ok(auditStuck.reason.includes('换猎区'), '反思给出纠正动作')
  const auditUp = _test.progressAuditDecision(auditBase.record, {score:28,correction:'打猎'}, 1000 + 600000)
  assert.strictEqual(auditUp.delta, 18, '涨分算真进步')
  assert.strictEqual(auditUp.record.baselineScore, 28, '涨分重置基线')
  assert.strictEqual(_test.treeColsMerge([{x:-93,z:28},{x:-92,z:28},{x:-92,z:27},{x:-80,z:10}]).length, 2, '2x2粗干合并一棵, 远树分开')
  assert.strictEqual(_test.axeBootstrapDecision({dark_oak_log:3}).craft, true, '没斧原木够先合木斧')
  assert.strictEqual(_test.axeBootstrapDecision({dark_oak_log:9,wooden_axe:1}).craft, false, '有斧不重复合')
  assert.strictEqual(_test.axeBootstrapDecision({dark_oak_log:2}).craft, false, '原木不够不合斧')
  assert.strictEqual(_test.wholeTreeDecision({want:4,got:4,totalLogs:41,hp:9}).whole, true, '小额砍够也砍全不留悬空(业主硬要求)')
  assert.strictEqual(_test.wholeTreeDecision({want:2,got:2,totalLogs:2,hp:20}).whole, true, '砍2根不走, 整树清扫')
  assert.strictEqual(_test.wholeTreeDecision({want:16,got:16,totalLogs:16,hp:20}).whole, true, '原木够16也砍全这棵')
  assert.strictEqual(_test.wholeTreeDecision({want:16,got:5,totalLogs:5,hp:20}).whole, true, '材料收集没砍够砍全')
  assert.strictEqual(_test.wholeTreeDecision({want:2,got:2,totalLogs:2,hp:5}).whole, false, '极残保命才暂停整树')
  // 连通扫描: 树枝斜伸+底段在已砍点下方+高顶全抓, 远处邻树不抓
  const logSet = new Set(['0,64,0','0,63,0','0,66,0','0,67,0','1,68,0','2,69,1','3,70,1','0,80,0','9,64,9'])
  const conn = _test.treeConnectedLogs([{x:0,y:65,z:0}], (x,y,z) => logSet.has(`${x},${y},${z}`))
  assert.strictEqual(conn.length, 7, '底段+树枝斜伸全连通抓到')
  assert.ok(!conn.some(c => c.x === 9), '远处邻树不误抓')
  assert.ok(!conn.some(c => c.y === 80), '断开的悬空段不靠连通误抓')
  assert.strictEqual(_test.trenchEscapeDecision({wallHeights:[3,3,0,1],scaffold:8}).act, 'pillar', '窄沟两面高墙垫柱')
  assert.strictEqual(_test.trenchEscapeDecision({wallHeights:[3,3,0,1],scaffold:8}).height, 3, '垫柱升过墙高')
  assert.strictEqual(_test.trenchEscapeDecision({wallHeights:[2,2,2,2],scaffold:0}).act, 'dig_then_pillar', '坑里没垫块先挖墙凑')
  assert.strictEqual(_test.trenchEscapeDecision({wallHeights:[1,0,0,0],scaffold:8}).act, 'none', '一格台阶不是窄沟')
  const lowHpLogsEnough = _test.developPlan({inventory:{dark_oak_log:41,dark_oak_planks:11},hp:9,food:13,y:90})
  assert.strictEqual(lowHpLogsEnough.action, 'craft', '残血原木41先合成不砍树')
  assert.strictEqual(lowHpLogsEnough.item, 'crafting_table', '木板够先做工作台做木镐')
  // 残血材料齐先合石核心件, 不hide砍树(2026-12-18真机血3饥饿8圆石24 hide砍47原木)
  const lowHpCraft = _test.developPlan({inventory:{cobblestone:24,stick:5,oak_log:26,wooden_pickaxe:1,wooden_sword:1},hp:3,food:8,y:75})
  assert.strictEqual(lowHpCraft.action, 'craft', '残血圆石够先合成不hide')
  assert.strictEqual(lowHpCraft.item, 'stone_pickaxe', '先合石镐涨分')
  const lowHpSword = _test.developPlan({inventory:{cobblestone:21,stick:3,stone_pickaxe:1,wooden_sword:1,oak_planks:4},hp:3,food:8,y:75})
  assert.strictEqual(lowHpSword.item, 'stone_sword', '石镐齐接着合石剑')
  const lowHpCoreHunt = _test.developPlan({inventory:{cobblestone:19,stick:2,stone_pickaxe:1,stone_sword:1,furnace:1,stone_axe:1,stone_shovel:1},hp:3,food:8,y:75})
  assert.strictEqual(lowHpCoreHunt.action, 'hunt', 'HP<=4白天无怪有武器近猎采食, 不hide连败饿死(业主正常玩家口径)')
  const nightFurnace = _test.developPlan({inventory:{cobblestone:19,stick:15,stone_pickaxe:1,stone_sword:1,oak_planks:4},hp:3,food:12,y:71,isNight:true})
  assert.strictEqual(nightFurnace.item, 'furnace', '夜里残血材料够先合熔炉再躲')
  console.log('home/mine/furnace tests ok')
}
{
  const plan = _test.chestLootPlan([{name:'cooked_beef',count:10,type:1},{name:'diamond',count:5,type:2},{name:'torch',count:20,type:3},{name:'dirt',count:64,type:4}])
  assert.deepStrictEqual(plan.take.map(x=>x.name), ['cooked_beef','torch'])
  assert.ok(plan.leave.some(x=>x.name==='diamond'), '贵重不拿')
  console.log('chest loot tests ok')
}
{
  const plan = _test.armorPlan([{name:'iron_helmet'},{name:'iron_chestplate'},{name:'iron_leggings'},{name:'iron_boots'},{name:'shield'},{name:'leather_chestplate'}], {})
  assert.deepStrictEqual(plan.map(x=>x.dest), ['head','torso','legs','feet','off-hand'], '给装备全套穿+盾副手')
  assert.strictEqual(_test.armorPlan([{name:'leather_helmet'}], {head:{name:'iron_helmet'}}).length, 0, '不降级换甲')
  assert.strictEqual(_test.armorPlan([{name:'diamond_helmet'}], {head:{name:'iron_helmet'}}).length, 1, '更好立刻换')
  console.log('armor equip tests ok')
}
{
  // 情境选甲: 烈焰人->火焰保护, 细雪->皮革靴, 无情境->最高防御, 附魔字段多形状归一化
  const ench = (name, e) => ({ name, enchants: Object.entries(e).map(([n, lvl]) => ({ name: n, lvl })) })
  const fireCtx = _test.armorContextFrom({ entities: [{ name: 'blaze', distance: 10 }] })
  assert.strictEqual(fireCtx.fire, true, '烈焰人触发火焰情境')
  assert.strictEqual(fireCtx.combat, true, '烈焰人同时是战斗情境')
  const ironFire = ench('iron_chestplate', { fire_protection: 4 })
  const diaPlain = { name: 'diamond_chestplate' }
  let plan = _test.armorPlan([ironFire], { torso: diaPlain }, fireCtx)
  assert.strictEqual(plan.length, 1, '打烈焰人: 铁火保IV换下钻石裸甲')
  assert.strictEqual(plan[0].item.name, 'iron_chestplate')
  plan = _test.armorPlan([diaPlain], { torso: ironFire }, _test.armorContextFrom({}))
  assert.strictEqual(plan.length, 1, '情境消失: 换回钻石最高防御')
  // 取舍阈值: 皮甲火保IV防御差太大, 不压铁裸甲; 铁火保I不压钻石裸甲, II才压
  assert.strictEqual(_test.armorPlan([ench('leather_chestplate', { fire_protection: 4 })], { torso: { name: 'iron_chestplate' } }, fireCtx).length, 0, '皮火保IV不换铁裸甲, 不为情境裸奔式降防')
  assert.strictEqual(_test.armorPlan([ench('iron_chestplate', { fire_protection: 1 })], { torso: diaPlain }, fireCtx).length, 0, '铁火保I不压钻石裸甲')
  assert.strictEqual(_test.armorPlan([ench('iron_chestplate', { fire_protection: 2 })], { torso: diaPlain }, fireCtx).length, 1, '铁火保II压钻石裸甲')
  assert.strictEqual(_test.armorPlan([ench('leather_chestplate', { fire_protection: 4 })], {}, fireCtx).length, 1, '只有皮火保也穿, 不裸奔')
  // 地狱/岩浆边是弱火焰情境: 铁火保IV压钻石, 皮火保IV不压铁
  const mildCtx = _test.armorContextFrom({ dimension: 'the_nether' })
  assert.strictEqual(mildCtx.fireMild, true); assert.strictEqual(mildCtx.fire, false)
  assert.strictEqual(_test.armorPlan([ironFire], { torso: diaPlain }, mildCtx).length, 1, '地狱铁火保IV压钻石裸甲')
  // 细雪: 皮革靴无条件优先于下界合金靴; 雪地预穿压铁靴不压钻石靴; 无情境不换皮靴
  const powderCtx = _test.armorContextFrom({ powderSnowNear: true })
  plan = _test.armorPlan([{ name: 'leather_boots' }], { feet: { name: 'netherite_boots' } }, powderCtx)
  assert.strictEqual(plan.length, 1, '细雪: 皮革靴换下下界合金靴')
  assert.strictEqual(_test.armorPlan([{ name: 'netherite_boots' }], { feet: { name: 'leather_boots' } }, _test.armorContextFrom({})).length, 1, '离开细雪换回下界合金靴')
  const snowyCtx = _test.armorContextFrom({ biome: 'snowy_slopes' })
  assert.strictEqual(snowyCtx.snowy, true)
  assert.strictEqual(_test.armorPlan([{ name: 'leather_boots' }], { feet: { name: 'iron_boots' } }, snowyCtx).length, 1, '雪地预穿皮靴压铁靴')
  assert.strictEqual(_test.armorPlan([{ name: 'leather_boots' }], { feet: { name: 'diamond_boots' } }, snowyCtx).length, 0, '雪地无细雪不降防换掉钻石靴')
  assert.strictEqual(_test.armorPlan([{ name: 'leather_boots' }], { feet: { name: 'iron_boots' } }, _test.armorContextFrom({})).length, 0, '无情境不穿皮靴')
  // 水下/摔落/战斗
  const waterCtx = _test.armorContextFrom({ headInWater: true })
  assert.strictEqual(_test.armorPlan([ench('iron_helmet', { respiration: 3 })], { head: { name: 'diamond_helmet' } }, waterCtx).length, 1, '水下铁水下呼吸III压钻石头盔')
  assert.strictEqual(_test.armorPlan([{ name: 'turtle_helmet' }], { head: { name: 'iron_helmet' } }, waterCtx).length, 1, '水下海龟壳压铁头盔')
  assert.strictEqual(_test.armorPlan([{ name: 'turtle_helmet' }], { head: { name: 'iron_helmet' } }, _test.armorContextFrom({})).length, 0, '陆上海龟壳不压铁头盔')
  const fallCtx = _test.armorContextFrom({ onGround: false, vy: -0.8 })
  assert.strictEqual(fallCtx.fallRisk, true, '坠落触发摔落情境')
  assert.strictEqual(_test.armorPlan([ench('iron_boots', { feather_falling: 4 })], { feet: { name: 'diamond_boots' } }, fallCtx).length, 1, '坠落铁摔落保护IV压钻石靴')
  const combatCtx = _test.armorContextFrom({ entities: [{ name: 'zombie', distance: 8 }] })
  assert.strictEqual(combatCtx.combat, true); assert.strictEqual(combatCtx.fire, false)
  assert.strictEqual(_test.armorPlan([ench('iron_chestplate', { protection: 4, thorns: 3 })], { torso: diaPlain }, combatCtx).length, 1, '战斗铁保护IV荆棘III压钻石裸甲')
  // 附魔字段形状: 组件 {levels:{}} / {levels:[{id,lvl}]} / 平铺 / minecraft:前缀 / getter抛错兜底
  assert.deepStrictEqual(_test.enchantLevels({ name: 'iron_chestplate', enchants: { levels: { 'minecraft:fire_protection': 4 } } }), { fire_protection: 4 })
  assert.deepStrictEqual(_test.enchantLevels({ name: 'x', enchants: { levels: [{ id: 'minecraft:protection', lvl: 3 }] } }), { protection: 3 })
  assert.deepStrictEqual(_test.enchantLevels({ name: 'x', enchantments: { thorns: 2 } }), { thorns: 2 })
  const throwing = { name: 'iron_boots', get enchants () { throw new Error('unknown version') }, enchantments: { feather_falling: 4 } }
  assert.deepStrictEqual(_test.enchantLevels(throwing), { feather_falling: 4 }, 'enchants getter抛错不崩, 走兜底字段')
  // 铜甲(26.1新增)不再漏认
  assert.ok(_test.armorScore({ name: 'copper_chestplate' }) > _test.armorScore({ name: 'leather_chestplate' }), '铜甲有分')
  assert.strictEqual(_test.armorPlan([{ name: 'leather_chestplate' }], { torso: { name: 'copper_chestplate' } }).length, 0, '不把铜甲降级换成皮甲')
  // 滞后防抖: 情境消失后8秒内保持, 过期才放行换回
  let held = _test.holdArmorContext(null, fireCtx, 1000)
  assert.strictEqual(held.ctx.fire, true)
  held = _test.holdArmorContext(held.state, _test.armorContextFrom({}), 5000)
  assert.strictEqual(held.ctx.fire, true, '烈焰人刚消失仍保持火保甲, 防抖动')
  held = _test.holdArmorContext(held.state, _test.armorContextFrom({}), 20000)
  assert.strictEqual(held.ctx.fire, false, '滞后过期放行换回最优甲')
  // 1.21.4 隔离服实测组件形状: {enchantments:[{id:11,level:4}],showTooltip:true} 数字id
  assert.deepStrictEqual(_test.enchantLevels({ name: 'iron_chestplate', enchants: { enchantments: [{ id: 11, level: 4 }], showTooltip: true } }), { fire_protection: 4 }, '组件数字id映射火保, showTooltip不当附魔')
  // protection id 版本错位: 1.21.4=27, 26.1=28, registry 优先于兜底表
  const reg1214 = { enchantments: { 27: { name: 'protection' }, 30: { name: 'respiration' } } }
  assert.deepStrictEqual(_test.enchantLevels({ name: 'x', enchants: { enchantments: [{ id: 27, level: 4 }, { id: 30, level: 3 }] } }, reg1214), { protection: 4, respiration: 3 }, 'registry映射优先')
  assert.strictEqual(_test.armorPlan([{ name: 'iron_chestplate', enchants: { enchantments: [{ id: 11, level: 4 }], showTooltip: true } }], { torso: diaPlain }, fireCtx).length, 1, '组件形状铁火保IV在烈焰人情境压钻石')
  console.log('armor context tests ok')
}
{
  // 营地凑床: 混色羊毛不算够, 同色3才够
  assert.deepStrictEqual(_test.woolForBed({ gray_wool: 2, white_wool: 1 }), { name: 'gray_wool', count: 2, need: 1, ok: false })
  assert.strictEqual(_test.woolForBed({ gray_wool: 3 }).ok, true)
  assert.strictEqual(_test.woolForBed({}).need, 3)
  // 聊天不漏json: 完整/截断/双JSON只留人话
  assert.strictEqual(_test.cleanChatText('```json\n{"say":"哈哈洗澡放松一下, 我在这等你回来哦~", "skill":"follow","args":{}}```'), '哈哈洗澡放松一下, 我在这等你回来哦~')
  assert.strictEqual(_test.cleanChatText('哈哈, 我来得刚刚好, 你最近有什么新发现吗？", "skill'), '哈哈, 我来得刚刚好, 你最近有什么新发现吗？')
  assert.strictEqual(_test.cleanChatText('{"say":"哎呀不好意思啦"} {"skill":"follow","args":{}}'), '哎呀不好意思啦')
  assert.strictEqual(_test.cleanChatText('普通人话一句'), '普通人话一句')
  assert.strictEqual(_test.cleanChatText('有zombie和creeper, 还有cooked_beef'), '有僵尸和苦力怕, 还有熟牛肉', '怪物物品全中文不夹英文')
  // 说话触发源: 没人尝试记冷却且不发, 同类10分钟只说一次, 变体句共享冷却
  {
    const m = new Map(); const t0 = 1000000
    assert.strictEqual(_test.chatGate(m, '我被挡住了, 面前是建筑我不能挖, 能帮我开一下吗?', { now: t0, hasPlayers: false, key: 'blocked:1,2' }), false, '没人不发')
    assert.strictEqual(_test.chatGate(m, '我被挡住了, 面前是建筑我不能挖, 能帮我开一下吗?', { now: t0 + 60000, hasPlayers: true, key: 'blocked:9,9' }), false, '没人尝试已记账, 换地点同类10分钟内不重复')
    assert.strictEqual(_test.chatGate(m, '我被挡住了, 面前是建筑我不能挖, 能帮我开一下吗?', { now: t0 + 600001, hasPlayers: true, key: 'blocked:1,2' }), true, '10分钟后有人可再说')
    const m2 = new Map()
    assert.strictEqual(_test.chatGate(m2, '天黑了, 我想睡一觉跳夜, 你们睡吗?', { now: t0, hasPlayers: true }), true)
    assert.strictEqual(_test.chatGate(m2, '夜里怪多, 睡一觉天亮再干活?', { now: t0 + 1000, hasPlayers: true }), false, '睡觉变体句同类冷却')
    assert.strictEqual(_test.chatCategory('谁有羊毛吗, 我想做床睡觉'), 'wool')
  }
  console.log('wool-bed/chat-clean tests ok')
}

// P0-1/P0-2 真人矿井 + 保护区硬规则
{
  const mem = { home: { x: 0, y: 64, z: 0 }, places: [{ name: '村庄', category: 'village', x: 100, z: 100 }, { name: '人工矿井入口', category: 'mine', x: 20, y: 64, z: 0 }] }
  assert.strictEqual(_test.isProtectedPos(mem, { x: 5, z: 0 }).protected, true, '家半径12保护')
  assert.strictEqual(_test.isProtectedPos(mem, { x: 20, z: 0 }).protected, false, '矿井入口20格外可挖')
  assert.strictEqual(_test.isProtectedPos(mem, { x: 105, z: 100 }).protected, true, '标记村庄保护')
  assert.strictEqual(_test.isProtectedPos({}, { x: 0, z: 0 }, { blockName: 'oak_planks' }).protected, true, '人造方块不挖')
  assert.strictEqual(_test.isProtectedPos({}, { x: 0, z: 0 }, { blockName: 'birch_log' }).protected, false, '天然原木可砍, 不误判人造(collect不可达根因)')
  assert.strictEqual(_test.isManMadeBlock('stripped_oak_log'), true, '去皮原木人造保护')
  assert.strictEqual(_test.isProtectedPos({}, { x: 0, z: 0 }, { blockName: 'farmland' }).protected, true, '农田不挖')
  assert.strictEqual(_test.isProtectedPos({}, { x: 0, z: 0 }, { manMadeCount: 4 }).protected, true, '人造密集区不挖')
  assert.strictEqual(_test.isProtectedPos({}, { x: 0, z: 0 }, { blockName: 'dark_oak_log', manMadeCount: 7 }).protected, false, '天然原木不因木板密集误拦(05:34楼梯下探卡死)')
  assert.strictEqual(_test.isProtectedPos({}, { x: 0, z: 0 }, { blockName: 'stone', manMadeCount: 7 }).protected, false, '天然石头不因密集误拦')
  assert.strictEqual(_test.isProtectedPos(mem, { x: 5, z: 0 }, { blockName: 'dark_oak_log', manMadeCount: 7 }).protected, true, '家半径内天然原木仍保护')
  assert.strictEqual(_test.isNaturalDigBlock('stone'), true); assert.strictEqual(_test.isNaturalDigBlock('oak_planks'), false)
  assert.strictEqual(_test.isNaturalDigBlock('diamond_ore'), true)
  const gateBad = _test.mineSupplyGate({ cooked_beef: 2, torch: 8 }, { freeSlots: 4, pickDurabilityPct: 20 })
  assert.strictEqual(gateBad.ok, false); assert.strictEqual(gateBad.missing.length, 4, '补给四项全查')
  assert.strictEqual(_test.mineSupplyGate({ cooked_beef: 8, torch: 16 }, { freeSlots: 8, pickDurabilityPct: 31 }).ok, true)
  const plan = _test.mineEntrancePlan({ home: { x: 0, y: 64, z: 0 } }, { x: 0, y: 64, z: 0 })
  assert.strictEqual(plan.entrance.x, 20, '入口离家20格避开门口16')
  assert.strictEqual(_test.mineEntrancePlan(mem, {}).action, 'goto_entrance', '固定入口复用不新开')
  // 盾浅层铁门禁与常备2口径一致, 深层矿仍查8(2026-12-20 11:33熟食2/8拒挖铁)
  assert.strictEqual(_test.mineSupplyGate({ cooked_beef: 2, torch: 16 }, { freeSlots: 8, pickDurabilityPct: 80, shieldShallow: true }).ok, true, '盾铁常备2达标')
  assert.strictEqual(_test.mineSupplyGate({ cooked_beef: 2, torch: 16 }, { freeSlots: 8, pickDurabilityPct: 80 }).ok, false, '深层矿熟食2不够8')
  assert.strictEqual(_test.mineSupplyGate({ cooked_beef: 1, torch: 16 }, { freeSlots: 8, pickDurabilityPct: 80, shieldShallow: true }).ok, false, '盾铁熟食1<常备2仍拦')
  // 旧入口离新营地床>256沉没, 床边20格新开; 近入口复用
  const bedMem = { campBed: { x: 1000, y: 64, z: 1000, at: '2026-12-20T00:00:00Z' }, mine: { entrance: { x: 0, y: 64, z: 0 } } }
  const farPlan = _test.mineEntrancePlan(bedMem, { x: 1000, y: 64, z: 1000 })
  assert.strictEqual(farPlan.action, 'establish', '旧入口>256沉没新开'); assert.strictEqual(farPlan.entrance.x, 1020, '新入口床边20格')
  const nearMem = { campBed: { x: 1000, y: 64, z: 1000, at: '2026-12-20T00:00:00Z' }, mine: { entrance: { x: 1020, y: 64, z: 1000 } } }
  assert.strictEqual(_test.mineEntrancePlan(nearMem, { x: 1000, y: 64, z: 1000 }).action, 'goto_entrance', '床边入口复用')
  assert.strictEqual(_test.mineSupplyGate({ cooked_beef: 3, torch: 15 }, { freeSlots: 8, pickDurabilityPct: 80, shallowSurface: true }).ok, true, '补火把挖煤浅层门禁达标')
  const eqSlots = []; eqSlots[45] = { name: 'shield', count: 1 }; eqSlots[6] = { name: 'iron_chestplate', count: 1 }
  assert.strictEqual(_test.mergeEquippedIntoMap({}, eqSlots).shield, 1, '副手盾计入库存不重复挖铁合盾')
  assert.strictEqual(_test.equippedItems(eqSlots).length, 2, '盔甲+副手装备槽计数')
  const tp15 = _test.torchPlanDecision({ torch: 15, coal: 1, stick: 9 }, {})
  assert.strictEqual(tp15.action, 'craft', '火把15有煤1先合不挖煤'); assert.strictEqual(tp15.count, 4, '按缺口合4根')
  const m2 = {}; const reg = _test.ensureMineRegistry(m2, { x: 20, y: 64, z: 0, dimension: 'overworld' }, -54)
  assert.strictEqual(reg.targetY, -54); assert.deepStrictEqual(reg.branches, []); assert.strictEqual(reg.mainTunnel.dir.x, 1)
  assert.ok(_test.mineFinishReason({ valuable: true })); assert.ok(_test.mineFinishReason({ freeSlots: 1 }))
  assert.ok(_test.mineFinishReason({ hp: 8 })); assert.strictEqual(_test.mineFinishReason({ hp: 20, freeSlots: 10, cooked: 8, torch: 16 }), null)
  console.log('P0 mine_system/isProtected tests ok')

// ---- P1 回家闭环/建房/home结构化/超时/打断收尾 ----
{
  const { migrateHome, homeStatus, homeLoopDecision, houseMaterialGate, houseSiteCheck,
    houseCompleteness, shelterGate, skillTimeoutMs, reflexTimeoutMs, interruptWrapDecision, developPlan, recordPlace,
    goHomeReasonKey, goHomeCooldown, recordGoHomeFailure, clearGoHomeFailure, collectSearchRadius,
    GO_HOME_COOLDOWN_MS, VALUABLE_HOME_MIN } = _test
  // 旧places/note迁移: y从note解析, dimension默认, door/bed空
  const old = migrateHome({ places: [{ name: '家', x: 10, z: -20, note: 'y=71; 固定家' }] })
  assert.deepStrictEqual([old.x, old.y, old.z, old.dimension, old.confirmed], [10, 71, -20, 'overworld', true])
  assert.strictEqual(homeStatus({ places: [{ name: '生存基地', category: 'survival_base', x: 0, z: 0 }] }).hasHome, false, '营地不算家')
  const memH = {}; recordPlace(memH, { name: '家', category: 'home', x: 1, y: 64, z: 2, door: { x: 1, y: 64, z: 5 }, bed: { x: -1, y: 64, z: 1 } })
  assert.strictEqual(memH.home.door.z, 5); assert.strictEqual(memH.home.bed.x, -1); assert.strictEqual(memH.home.confirmed, true)
  // 回家触发
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, timeOfDay: 12000 }).action, 'go_home', '夜临近回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, emptySlots: 1 }).action, 'go_home', '背包满回家')
  // 贵重阈值: >=4专程回家, 1~3件背包/补给不吃紧不回, 吃紧才顺路入库
  assert.strictEqual(VALUABLE_HOME_MIN, 4)
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 4, emptySlots: 10, cooked: 16 }).action, 'go_home', '贵重>=4回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 3, emptySlots: 10, cooked: 16 }), null, '贵重3件不吃紧不专程回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 10, cooked: 1, chestFood: 0 }).action, 'go_home', '贵重2件+补给吃紧回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 1, cooked: 16 }).action, 'go_home', '贵重2件+背包吃紧回家')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 2, diamond: 2 }, chestFood: 32, hasHome: true, homeDist: 60, emptySlots: 10, valuable: 2 }).action === 'go_home', false, 'develop贵重2件不回家')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 2, diamond: 4 }, chestFood: 32, hasHome: true, homeDist: 60, emptySlots: 10, valuable: 4 }).action, 'go_home', 'develop贵重4件回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, cooked: 1, chestFood: 32 }).action, 'go_home', '常备<2回家补给')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 5, timeOfDay: 12000 }), null, '已在家不触发')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, packedForTravel: true, timeOfDay: 12000 }), null, '赶路打包不回头')
  assert.strictEqual(homeLoopDecision({ hasHome: false, homeDist: 50, timeOfDay: 12000 }), null, '没家不回家')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 2 }, hasHome: true, homeDist: 60, timeOfDay: 12000 }).action, 'go_home', 'develop夜临近回家')
  // 建房材料: 泥土沙子不算, 齐全才过
  assert.strictEqual(houseMaterialGate({ dirt: 200, sand: 200 }).ok, false, '泥土火柴盒拦截')
  const full = { cobblestone: 40, oak_log: 16, oak_planks: 96, glass: 8, oak_door: 1, torch: 8, white_bed: 1, crafting_table: 1, furnace: 1, chest: 1 }
  assert.strictEqual(houseMaterialGate(full).ok, true, '材料齐全可建: ' + houseMaterialGate(full).missing.join(','))
  assert.ok(houseMaterialGate({ ...full, glass: 0 }).missing.some(m => m.startsWith('glass')), '缺玻璃报缺')
  // 选址
  const flat = Array.from({ length: 35 }, () => ({ dy: -1, block: 'grass_block' }))
  assert.strictEqual(houseSiteCheck(flat).ok, true)
  assert.strictEqual(houseSiteCheck(flat.map((x, i) => i ? x : { dy: -1, block: 'water' })).ok, false, '水里不建')
  assert.strictEqual(houseSiteCheck(flat.map((x, i) => ({ dy: i < 17 ? -1 : -4, block: 'stone' }))).ok, false, '落差大不建')
  assert.strictEqual(houseSiteCheck(flat.map((x, i) => ({ ...x, manMade: i < 5 }))).ok, false, '玩家建筑不重叠')
  // 完工验收
  assert.strictEqual(houseCompleteness({ planned: 100, placed: 95, door: 1, bed: 1, chest: 1, furnace: 1, crafting_table: 1, torch: 1, window: 1, roof: 1 }).ok, true)
  assert.strictEqual(houseCompleteness({ planned: 100, placed: 95, door: 1, chest: 1, furnace: 1, crafting_table: 1, torch: 1, window: 1, roof: 1 }).ok, false, '缺床不标记home')
  assert.strictEqual(houseCompleteness({ planned: 100, placed: 50, door: 1, bed: 1, chest: 1, furnace: 1, crafting_table: 1, torch: 1, window: 1, roof: 1 }).ok, false, '半成品不标记')
  // shelter限频
  assert.strictEqual(shelterGate({ shelters: [{ x: 0, z: 0, atMs: 1000 }] }, { x: 5, z: 5 }, 2000).ok, false)
  assert.strictEqual(shelterGate({ shelters: [{ x: 0, z: 0, atMs: 1000, dismantled: true }] }, { x: 5, z: 5 }, 2000).ok, true)
  // 超时分档
  assert.strictEqual(skillTimeoutMs('collect'), 180000); assert.strictEqual(skillTimeoutMs('mine'), 180000)
  assert.strictEqual(skillTimeoutMs('travel'), 360000); assert.strictEqual(skillTimeoutMs('follow'), 0)
  // 保命反射超时: flee卡住不永久锁主线(00:17真机), 按两段实现定35秒
  assert.strictEqual(reflexTimeoutMs('flee'), 35000); assert.strictEqual(reflexTimeoutMs('eat'), 15000)
  assert.strictEqual(reflexTimeoutMs('fight'), 30000); assert.strictEqual(reflexTimeoutMs('hunt'), 60000)
  // 打断收尾: 同贵重阈值, 1~3件不吃紧不收尾直接切换
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 4, emptySlots: 10, cooked: 16 }, 'collect').action, 'go_home', '贵重>=4打断先回家')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 3, emptySlots: 10, cooked: 16 }, 'collect'), null, '贵重3件不吃紧不收尾')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 10, cooked: 1 }, 'collect').action, 'go_home', '贵重2件+补给吃紧收尾回家')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 1, cooked: 16 }, 'collect').action, 'go_home', '贵重2件+背包吃紧收尾回家')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 4 }, 'flee'), null, '保命不收尾')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, isNight: true }, 'hunt').action, 'go_home')
  // go_home失败冷却: 同原因5分钟不重试+计数, 异原因可重试, 成功清零
  assert.strictEqual(GO_HOME_COOLDOWN_MS, 300000, '冷却5分钟')
  assert.strictEqual(goHomeReasonKey('携带贵重物品4件, 回家入库'), goHomeReasonKey('切换技能前先回家入库: 携带贵重物品9件'), '贵重件数不同算同原因')
  assert.strictEqual(goHomeReasonKey('背包快满(空位1)'), goHomeReasonKey('背包快满(空位2)'), '空位数不同算同原因')
  const memF = {}; const t0 = 1000000
  const rec1 = recordGoHomeFailure(memF, '携带贵重物品4件, 回家入库', '路断', t0)
  assert.strictEqual(rec1.count, 1); assert.strictEqual(rec1.cooldownUntil, t0 + 300000)
  assert.ok(goHomeCooldown(memF.goHomeFail, '携带贵重物品7件, 回家入库', t0 + 60000), '同原因冷却中')
  assert.strictEqual(goHomeCooldown(memF.goHomeFail, '夜晚临近, 回家睡觉', t0 + 60000), null, '异原因不冷却')
  assert.strictEqual(goHomeCooldown(memF.goHomeFail, '携带贵重物品4件, 回家入库', t0 + 300000), null, '满5分钟可重试')
  assert.strictEqual(recordGoHomeFailure(memF, '携带贵重物品5件, 回家入库', '又路断', t0 + 300000).count, 2, '同原因连败计数累加')
  assert.strictEqual(recordGoHomeFailure(memF, '夜晚临近, 回家睡觉', '路断', t0 + 300001).count, 1, '换原因重新计数')
  clearGoHomeFailure(memF); assert.strictEqual(memF.goHomeFail, null, '成功清零')
  // 触发层吃冷却: 同原因不派go_home, 异原因(入夜)仍派
  const failState = { key: 'valuable', count: 2, cooldownUntil: t0 + 300000, detail: '路断' }
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 5, emptySlots: 10, cooked: 16, goHomeFail: failState, now: t0 }), null, '贵重回家冷却中不派')
  assert.ok(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 5, emptySlots: 10, cooked: 16, timeOfDay: 12000, goHomeFail: failState, now: t0 }).reason.includes('夜晚'), '贵重冷却中入夜仍回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 5, emptySlots: 1, cooked: 16, goHomeFail: failState, now: t0 }), null, '贵重冷却中不换背包理由绕过')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 10, cooked: 2, chestFood: 32, goHomeFail: failState, now: t0 }), null, '贵重冷却中不换补给理由绕过')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 5, emptySlots: 10, cooked: 16, goHomeFail: failState, now: t0 }, 'collect'), null, '打断收尾冷却中直接切换')
  assert.ok(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 5, emptySlots: 10, cooked: 16, isNight: true, goHomeFail: failState, now: t0 }, 'collect').reason.includes('夜里'), '打断收尾异原因仍回家')
  // collect半径: 非矿石48->32, 矿石仍16
  assert.strictEqual(collectSearchRadius('oak_log'), 32); assert.strictEqual(collectSearchRadius('stone'), 32)
  assert.strictEqual(collectSearchRadius('diamond_ore'), 16); assert.strictEqual(collectSearchRadius('deepslate_diamond_ore'), 16)
  console.log('P1 home/build tests ok')
}
}

// ---- 拟人化批次A: modes决策(抢占但不打断关键技能) ----
{
  const { modeDecision } = _test
  const base = { hp: 20, food: 20, hostileDist: 999, playerDist: null, dropDist: null,
    isDark: false, hasTorch: false, torchNear: false, stuckMs: 0, wantsMove: false,
    digging: false, pathWorking: false, glanceDue: false }
  // 保命hard最高, 连待机小事也让位; 已在逃跑/战斗不重复触发
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', inLava: true, isDark: true, hasTorch: true }).mode, 'self_preservation')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', hp: 6, hostileDist: 5 }).preempt, 'hard')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'flee', inLava: true }).mode, null)
  assert.strictEqual(modeDecision({ ...base, hp: 0, inLava: true }).mode, null, '死亡不触发')
  // 保持距离micro: 待机/跟随/赶路可侧移, 关键技能/挖方块时不打断
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'follow', playerDist: 0.8 }).mode, 'elbow_room')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'travel', playerDist: 0.8 }).mode, 'elbow_room')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'craft', playerDist: 0.8 }).mode, null, '合成中不侧移')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'bridge', playerDist: 0.8 }).mode, null, '搭路中不侧移')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'follow', playerDist: 0.8, digging: true }).mode, null, '挖方块不打断')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'follow', playerDist: 2.5 }).mode, null, '距离够不退')
  // 脱困: 只管follow/come卡住, gotoNear类技能(travel)自带脱困不重复
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'follow', playerDist: 8, wantsMove: true, stuckMs: 4500 }).mode, 'unstuck')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'travel', wantsMove: true, stuckMs: 9000 }).mode, null)
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'follow', playerDist: 2.5, wantsMove: false, stuckMs: 9000, glanceDue: true }).mode, 'idle_staring', '已到跟随距离站着是待机看人不是卡住')
  // 插火把/捡掉落soft: 只待机时, 赶路/发育/关键技能不打断, 有怪不做
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', isDark: true, hasTorch: true }).mode, 'torch_placing')
  assert.strictEqual(modeDecision({ ...base, currentSkill: null, isDark: true, hasTorch: true, torchNear: true, dropDist: 3 }).mode, 'item_collecting', '已有火把改捡掉落')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'travel', isDark: true, hasTorch: true, dropDist: 2 }).mode, null, '赶路不打断插火把/捡掉落')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'develop', dropDist: 2 }).mode, null, '发育中不抢捡掉落')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', dropDist: 2, hostileDist: 6 }).mode, null, '怪在10格内不捡')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', dropDist: 12 }).mode, null, '远掉落不追')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', isDark: false, hasTorch: true }).mode, null, '白天不插火把')
  // idle看人: 待机/跟随站定才瞥, 关键技能不抢视角
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', playerDist: 5, glanceDue: true }).mode, 'idle_staring')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'fight', playerDist: 5, glanceDue: true }).mode, null)
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', playerDist: 30, glanceDue: true }).mode, null, '玩家太远不盯')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', glanceDue: true }).mode, 'idle_staring', '没玩家环顾')
  // 优先级: 贴脸 > 插火把 > 捡掉落 > 看人
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', playerDist: 0.5, isDark: true, hasTorch: true, dropDist: 2, glanceDue: true }).mode, 'elbow_room')
  assert.strictEqual(modeDecision({ ...base, currentSkill: 'idle', isDark: true, hasTorch: true, dropDist: 2, glanceDue: true }).mode, 'torch_placing')
  console.log('modeDecision tests ok')
}
// ---- 拟人运动: 平滑转头限速缓动 / 疾跑延迟到点减速 / 跟随偏移 ----
{
  const { smoothLookStep, lookAngles, wrapAngle, sprintDecision, followOffset, followStandPoint } = _test
  // 转头公式与mineflayer一致: 正北(-z)yaw=0, 正东(+x)yaw=-pi/2, 抬头pitch>0
  assert.ok(Math.abs(lookAngles({ x: 0, y: 64, z: 0 }, { x: 0, y: 64, z: -8 }).yaw) < 1e-9)
  assert.ok(Math.abs(lookAngles({ x: 0, y: 64, z: 0 }, { x: 8, y: 64, z: 0 }).yaw + Math.PI / 2) < 1e-9)
  assert.ok(lookAngles({ x: 0, y: 64, z: 0 }, { x: 0, y: 72, z: -8 }).pitch > 0.7)
  // 180度转头: 一步(50ms)不snap, 步长<=限速*dt, 多步收敛不过冲
  let cur = { yaw: 0, pitch: 0 }
  const target = { yaw: Math.PI, pitch: 0.5 }
  const first = smoothLookStep(cur, target, 50)
  assert.ok(Math.abs(first.yawStep) <= 2.6 * 0.05 + 1e-9, 'yaw限角速度')
  assert.ok(Math.abs(first.pitchStep) <= 1.8 * 0.05 + 1e-9, 'pitch限角速度')
  assert.ok(Math.abs(first.yaw) < 0.2, '禁止瞬间snap转身')
  let steps = 0
  while (steps < 200) {
    const s = smoothLookStep(cur, target, 50); cur = { yaw: s.yaw, pitch: s.pitch }; steps++
    assert.ok(Math.abs(wrapAngle(target.yaw - cur.yaw)) <= Math.PI, '不过冲乱转')
    if (s.done) break
  }
  assert.ok(steps > 10 && steps < 80, `180度转头约${steps * 50}ms平滑完成`)
  assert.ok(Math.abs(wrapAngle(target.yaw - cur.yaw)) < 0.02 && Math.abs(target.pitch - cur.pitch) < 0.02, '收敛到目标')
  // 缓动: 接近目标时步长变小
  const near = smoothLookStep({ yaw: 0, pitch: 0 }, { yaw: 0.1, pitch: 0 }, 50)
  assert.ok(near.yawStep > 0 && near.yawStep < 0.1, '缓动不过冲')
  // 疾跑: 延迟/到点减速/短距离/饥饿/保命豁免
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 100, food: 20 }).sprint, false, '起步疾跑延迟')
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 20 }).sprint, true, '长距离疾跑')
  assert.strictEqual(sprintDecision({ dist: 2, movingMs: 5000, food: 20 }).sprint, false, '到点减速')
  assert.strictEqual(sprintDecision({ dist: 5, movingMs: 5000, food: 20 }).sprint, false, '短距离走')
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 6 }).sprint, false, '饿了不能疾跑')
  assert.strictEqual(sprintDecision({ dist: 2, movingMs: 0, food: 20, urgent: true }).sprint, true, '保命不延迟不减速')
  // 跟随偏移: 距离/侧偏在范围内, 不同seed不同站位, 站位点在玩家侧后方
  for (const seed of [1, 2, 3, 42, 9999]) {
    const off = followOffset(seed)
    assert.ok(off.range >= 2.3 && off.range <= 3.4, '跟随距离2.3~3.4')
    assert.ok(Math.abs(off.angle) <= 0.9, '侧偏角<=0.9rad')
  }
  assert.notDeepStrictEqual(followOffset(1), followOffset(2))
  const sp = followStandPoint({ x: 10, y: 64, z: 10 }, 0, { range: 3, angle: 0 }) // 玩家面朝北, 站位在南边3格
  assert.ok(Math.abs(sp.x - 10) < 1e-9 && Math.abs(sp.z - 13) < 1e-9, '站玩家身后')
  const spSide = followStandPoint({ x: 10, y: 64, z: 10 }, 0, { range: 3, angle: Math.PI / 2 })
  assert.ok(spSide.x > 12.9 && Math.abs(spSide.z - 10) < 1e-9, '侧偏站位在右手边')
  console.log('human motion tests ok')
}

// ---- 夜间监测: 营地闭环/死亡回收验到达/地下逃生反射门/床先合木板 ----
{
  const { campClosureDecision, deathDropClearDecision, deathDropValueDecision, reflexInterruptDecision, developPlan, fleeLegPlan } = _test
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 100, timeOfDay: 11000, hp: 20, food: 18, y: 70 }).action, 'camp', '黄昏回营地')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 100, timeOfDay: 6000, hp: 20, food: 18, y: 70 }), null, '白天不回营地')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 43, isNight: true, hp: 20, food: 19, y: 73, campUnreachable: true }), null, '回营地寻路走不通冷却期不反复派camp空转')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 300, isNight: true, hp: 20, food: 18, y: 70 }), null, '太远不横穿')
  assert.strictEqual(deathDropClearDecision({ dist: 116, gotoOk: false }).clear, false, '没到不清死亡记录')
  assert.strictEqual(deathDropClearDecision({ dist: 2, gotoOk: false }).clear, true, '到点清记录')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'escape_up', y: 37, hp: 12 }).interrupt, false, '地下逃生不被flee打断')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'escape_up', y: 37, hp: 5 }).interrupt, true, '残血仍反射')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'hunt', y: 70, hp: 12 }).interrupt, true, '地面正常反射')
  const bedPlanks = developPlan({ hp: 20, food: 18, isNight: true, inventory: { white_wool: 7, oak_log: 11, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1 } })
  assert.strictEqual(bedPlanks.item, 'oak_planks', '羊毛够木板不够先合木板做床')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 100, isNight: true, hp: 20, food: 20, y: 70, packedForTravel: true, cooked: 0 }).action, 'camp', '死亡掉光packed残留不拦回营地')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 60, timeOfDay: 11500, hp: 19, food: 9, y: 70 }).action, 'camp', '黄昏饥饿9先回营地不猎到天黑')
  const duskHungry = developPlan({ hp: 19, food: 9, timeOfDay: 11500, hasCamp: true, campDist: 60, y: 70, inventory: { wooden_pickaxe: 1, wooden_sword: 1 } })
  assert.notStrictEqual(duskHungry.action, 'camp', '旧营地废弃: 黄昏不回营地, 有武器就地找食/庇护')
  assert.strictEqual(deathDropValueDecision(['dark_oak_planksx7']).worth, false, '7块木板不值得冒连杀捡')
  assert.strictEqual(deathDropValueDecision(['cobblestonex20', 'stone_swordx1', 'stone_pickaxex1']).worth, true, '石套值得捡')
  assert.strictEqual(deathDropValueDecision([]).worth, false, '空掉落不捡')
  assert.strictEqual(deathDropValueDecision(['cooked_beefx10']).worth, true, '熟食值得捡')
  assert.strictEqual(fleeLegPlan({ nearestDist: 12, hp: 20, armedNear: true }).safeDist, 20, '持械怪安全线20格')
  assert.strictEqual(fleeLegPlan({ nearestDist: 20, hp: 20, rangedNear: true, armedNear: true }).safeDist, 24, '远程怪安全线24与门禁统一(10:40真机28与24不一致连派flee卡4分钟)')
  assert.strictEqual(developPlan({ hp: 20, food: 17, isNight: true, ranged24: true, hostileDist: 20, inventory: { stone_pickaxe: 1, stone_sword: 1, cobblestone: 14, stick: 3, cooked_mutton: 2 } }).action, 'flee', '远程怪20格夜里不原地合石斧先撤')
  assert.strictEqual(fleeLegPlan({ nearestDist: 12, hp: 20 }).safeDist, 12, '普通怪安全线12格')
  assert.ok(require('fs').readFileSync(__dirname + '/skills.js', 'utf8').includes('const nowMs0 = Date.now() // 必须在氧气块外'), '反射nowMs0作用域回归: 块内const会让保命反射静默全失效')
  const { huntPreySpotPick } = _test
  assert.strictEqual(huntPreySpotPick([{ x: -212, z: 227, count: 2, at: Date.now() }], { x: -137, z: 128 }, { x: -131, z: 77 }, [], Date.now(), { maxSpotDist: 64 }), null, '饥饿低不远征170格猎区')
  console.log('night camp closure tests ok')
}

// ---- hunt搜索死循环修复: 已搜排除/最近未搜/分段步长(2026-12-17饥饿5->2饿死) ----
{
  const { huntSearchCandidates, huntSearchPick, huntStepTarget } = _test
  const cands = huntSearchCandidates({ x: 0, z: 0 })
  assert.strictEqual(cands.length, 32, '四圈八方向候选点')
  const now = Date.now()
  const p1 = huntSearchPick(cands, { x: 0, z: 0 }, [], now)
  assert.ok(Math.hypot(p1.x, p1.z) < 30, '先选最近圈未搜点')
  const p2 = huntSearchPick(cands, { x: 0, z: 0 }, [{ x: p1.x, z: p1.z, at: now }], now)
  assert.ok(Math.hypot(p2.x - p1.x, p2.z - p1.z) >= 24, '已搜区域24格内不回头')
  const p3 = huntSearchPick(cands, { x: 0, z: 0 }, [{ x: p1.x, z: p1.z, at: now - 1300000 }], now)
  assert.deepStrictEqual(p3, p1, '已搜记忆20分钟过期可再搜')
  assert.strictEqual(huntSearchPick(cands, { x: 0, z: 0 }, cands.map(c => ({ ...c, at: now })), now), null, '全搜完返回null由调用方清记忆')
  const step = huntStepTarget({ x: 0, z: 0 }, { x: 90, z: 0 }, 32)
  assert.strictEqual(step.x, 32, '远目标单段最多32格停下重扫')
  assert.strictEqual(huntStepTarget({ x: 0, z: 0 }, { x: 10, z: 0 }, 32).x, 10, '近目标直达不截断')
  // 空猎区不反复选: 10分钟前搜过猎区24格内仍排除(旧3分钟窗口会重选零收获耗粮)
  const { huntPreySpotPick } = _test
  const spots = [{ x: 49, z: 84, count: 5, at: now - 3600000 }, { x: -161, z: 145, count: 1, at: now - 60000 }]
  assert.strictEqual(huntPreySpotPick(spots, { x: 0, z: 0 }, { x: -131, z: 77 },
    [{ x: 40, z: 70, at: now - 600000 }], now).x, -161, '刚搜过的空猎区20分钟内不重选')
  assert.strictEqual(huntPreySpotPick(spots, { x: 0, z: 0 }, { x: -131, z: 77 }, [], now).x, -161,
    '新鲜目击压过旧多只记录')
  assert.strictEqual(huntPreySpotPick([{ x: -160, z: 93, count: 3, at: now - 10800000 }],
    { x: -138, z: 82 }, { x: -131, z: 77 }, [], now), null, '3小时前猎区目击过期不追烧粮')
  console.log('hunt search tests ok')
}
{
  const { huntPreyAllowed } = _test
  const camp = { x: -131, z: 77 }
  assert.strictEqual(huntPreyAllowed({ x: -300, z: 77 }, { x: -360, z: 77 }, camp), false, '离营地>128不追更远猎物')
  assert.strictEqual(huntPreyAllowed({ x: -300, z: 77 }, { x: -250, z: 77 }, camp), true, '朝营地方向猎物可打')
  assert.strictEqual(huntPreyAllowed({ x: -150, z: 77 }, { x: -200, z: 77 }, camp), true, '营地128内自由打猎')
  assert.strictEqual(huntPreyAllowed({ x: 0, z: 0 }, { x: 500, z: 0 }, null), true, '没营地不拴')
  console.log('hunt camp leash tests ok')
}

// ---- 防跳崖: movements统一配置 + 落点生死判断矩阵(2026-12-17用户要求) ----
{
  const { movementsConfig, fallVerdict, fallDamageFor, scanLanding } = _test
  // 配置: 落水无限下坠关、跑酷关、maxDropDown血低1/正常2、保命场景1、默认禁挖
  for (const hp of [20, 12, 11, 4]) {
    const cfg = movementsConfig({ hp })
    assert.strictEqual(cfg.infiniteLiquidDropdownDistance, false, `hp=${hp} 不许为落水无限下坠`)
    assert.strictEqual(cfg.allowParkour, false, '禁跑酷跳崖')
    assert.strictEqual(cfg.canDig, false, '默认禁挖')
  }
  assert.strictEqual(movementsConfig({ hp: 20 }).maxDropDown, 2, '正常血最多掉2格')
  assert.strictEqual(movementsConfig({ hp: 12 }).maxDropDown, 2, '掉2格无摔伤走下去不搭桥(业主)')
  assert.strictEqual(movementsConfig({ hp: 11 }).maxDropDown, 2, '掉2格无摔伤')
  assert.strictEqual(movementsConfig({ hp: 20, safe: true }).maxDropDown, 2, '保命也掉2格无摔伤不搭桥')
  assert.strictEqual(movementsConfig({ hp: 20, allowDig: true }).canDig, true, '脱困才开挖')
  assert.strictEqual(movementsConfig({ hp: 20, escapeDrop: true }).maxDropDown, 3, '脱困受控下崖3格无摔伤')
  assert.strictEqual(movementsConfig({ hp: 7, escapeDrop: true }).maxDropDown, 2, '残血脱困下崖更严只2格(2026-12-17摔血后)')
  assert.strictEqual(fallDamageFor(3, 'stone'), 0, '下崖3格零摔伤依据')
  // 源码守卫: 全文件只许一个 Movements 创建处(统一工厂), 且配置走 movementsConfig
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.strictEqual((src.match(/new Movements\(/g) || []).length, 1, '只许一个 movements 工厂, 技能不许自建宽松 movements')
  assert.ok(src.includes('infiniteLiquidDropdownDistance: false'), '源码必须关落水无限下坠')
  assert.ok(!/allowParkour\s*=\s*true/.test(src), '不许任何地方开跑酷')
  assert.ok(src.includes('shouldStop: () => preyNear() || !!nearestHostile(12) || creeperNear16() || rangedScan().length > 0 || inWaterNow(), noSprint: true'), 'hunt搜索步行必须把noSprint传到寻路且苦力怕16格停段')
  assert.ok(src.includes('!opts.noSprint && sprintDecision'), 'gotoNear拟人疾跑不许覆盖搜索禁疾跑')

  // 摔伤公式
  assert.strictEqual(fallDamageFor(3, 'stone'), 0)
  assert.strictEqual(fallDamageFor(4, 'stone'), 1)
  assert.strictEqual(fallDamageFor(23, 'stone'), 20, '23格摔满血')
  assert.strictEqual(fallDamageFor(30, 'water'), 0, '落水免摔伤')
  assert.strictEqual(fallDamageFor(13, 'hay_block'), 2, '干草减80%')

  // 落点矩阵: 高差/血量/危险块/水/虚空
  const V = (heightDiff, hp, landing, extra = {}) => fallVerdict({ heightDiff, hp, landing, ...extra }).ok
  assert.strictEqual(V(2, 20, 'grass_block'), true, '2格台阶下安全')
  assert.strictEqual(V(2, 4, 'grass_block'), true, '残血下2格无摔伤可走')
  assert.strictEqual(V(3, 20, 'stone'), true, '3格无摔伤')
  assert.strictEqual(V(4, 20, 'stone'), true, '满血4格摔1血可接受上限')
  assert.strictEqual(V(5, 20, 'stone'), false, '5格超主动上限绕路不跳崖')
  assert.strictEqual(V(4, 11, 'stone'), false, '血低4格超上限3')
  assert.strictEqual(V(4, 8, 'stone'), false, '残血不主动掉血')
  assert.strictEqual(V(10, 20, 'stone'), false, '10格悬崖不跳')
  assert.strictEqual(V(1, 20, 'lava'), false, '落点岩浆不跳')
  assert.strictEqual(V(0, 20, 'cactus'), false, '落点仙人掌不跳')
  assert.strictEqual(V(1, 20, 'magma_block'), false, '落点岩浆块不跳')
  assert.strictEqual(V(1, 20, 'fire'), false, '落点火不跳')
  assert.strictEqual(V(null, 20, null), false, '无落点/虚空不跳')
  assert.strictEqual(V(20, 20, null), false, '虚空不跳')
  assert.strictEqual(V(4, 20, 'water', { waterDepth: 3 }), true, '深水接4格')
  assert.strictEqual(V(15, 20, 'water', { waterDepth: 1 }), false, '浅水接不住15格高坠')
  assert.strictEqual(V(15, 20, 'water', { waterDepth: 3 }), false, '15格超主动上限, 深水也不盲跳(绕路/搭桥)')
  assert.strictEqual(V(2, 20, 'stone', { maxHeightDiff: 2 }), true, '浅沟上限2内可跳')
  assert.strictEqual(V(3, 20, 'stone', { maxHeightDiff: 2 }), false, '浅沟上限2外不跳')
  // 留余量: 预计摔伤逼近血量不跳(放宽上限时也拦)
  assert.strictEqual(fallVerdict({ heightDiff: 8, hp: 7, landing: 'stone', maxHeightDiff: 99 }).ok, false, '摔伤5血7留不够余量')
  assert.strictEqual(fallVerdict({ heightDiff: 8, hp: 20, landing: 'stone', maxHeightDiff: 99 }).ok, true, '满血放宽上限可下8格')

  // scanLanding: 假世界扫描
  const world = { '0,63,0': 'grass_block', '1,60,0': 'water', '1,59,0': 'water', '1,58,0': 'sand',
    '2,55,0': 'lava', '3,62,0': 'cactus', '3,61,0': 'sand' }
  const nameAt = (x, y, z) => world[`${x},${y},${z}`] || (y < 40 ? null : 'air')
  const solidAt = (x, y, z) => ['grass_block', 'sand', 'cactus'].includes(world[`${x},${y},${z}`])
  let r = scanLanding(nameAt, solidAt, 0, 64, 0)
  assert.deepStrictEqual([r.found, r.heightDiff, r.landing], [true, 0, 'grass_block'], '脚下实心落差0')
  r = scanLanding(nameAt, solidAt, 1, 64, 0)
  assert.deepStrictEqual([r.heightDiff, r.landing, r.waterDepth], [3, 'water', 2], '水面落差3水深2')
  r = scanLanding(nameAt, solidAt, 2, 64, 0)
  assert.deepStrictEqual([r.heightDiff, r.landing], [8, 'lava'], '岩浆落点被识别')
  assert.strictEqual(fallVerdict({ heightDiff: r.heightDiff, hp: 20, landing: r.landing }).ok, false, '岩浆落点判定不跳')
  r = scanLanding(nameAt, solidAt, 3, 64, 0)
  assert.strictEqual(r.landing, 'cactus', '仙人掌落点被识别')
  r = scanLanding(nameAt, solidAt, 9, 64, 9)
  assert.strictEqual(r.found, false, '扫不到底=无落点')
  console.log('cliff fall verdict tests ok')
}

// ---- 氧气管理: 剩1/3上浮/迟滞/预测/封堵出口评分(2026-12-17用户要求) ----
{
  const { oxygenDecision, airExitScore, chooseAirExit, airPocketKind, isDiggableCeiling,
    OXYGEN_TRIGGER, OXYGEN_RECOVER } = _test
  assert.strictEqual(OXYGEN_TRIGGER, 7, '触发线7/20=100/300ticks剩1/3')
  // 氧气充足不打断水下作业
  assert.strictEqual(oxygenDecision({ oxygen: 20, headInWater: true }).act, 'none')
  assert.strictEqual(oxygenDecision({ oxygen: 12, headInWater: true, depthToAir: 30 }).act, 'none', '氧气>11深水也不预测打断')
  assert.strictEqual(oxygenDecision({ oxygen: 8, headInWater: true, depthToAir: 2 }).act, 'none', '浅水氧气8够上浮不打断')
  assert.strictEqual(oxygenDecision({ oxygen: null, headInWater: true }).act, 'none', '氧气未知不凭空打断')
  assert.strictEqual(oxygenDecision({ oxygen: 5, headInWater: false }).act, 'none', '头已出水不触发')
  // 剩1/3触发, 告急标记
  let d = oxygenDecision({ oxygen: 7, headInWater: true })
  assert.strictEqual(d.act, 'surface'); assert.strictEqual(d.urgent, false)
  d = oxygenDecision({ oxygen: 3, headInWater: true })
  assert.strictEqual(d.act, 'surface'); assert.strictEqual(d.urgent, true, '氧气<=3告急')
  // 深水预测: 氧气10剩余呼吸7.5秒, 上浮20格需8秒+3余量 -> 提前上浮
  d = oxygenDecision({ oxygen: 10, headInWater: true, depthToAir: 20 })
  assert.strictEqual(d.act, 'surface'); assert.strictEqual(d.predicted, true)
  // 快速下降预测: 2秒掉6气泡(3/秒), 氧气9只剩3秒, 上浮5格需2秒+3 -> 提前
  d = oxygenDecision({ oxygen: 9, headInWater: true, depthToAir: 5, prevOxygen: 15, prevAt: 1000, now: 3000 })
  assert.strictEqual(d.act, 'surface'); assert.strictEqual(d.predicted, true)
  // 迟滞: 上浮中没补到18不恢复, 补到18才恢复并带冷却
  assert.strictEqual(oxygenDecision({ oxygen: 12, headInWater: false, mode: 'surfacing' }).act, 'keep_surfacing', '补到12不恢复作业防抖动')
  assert.strictEqual(oxygenDecision({ oxygen: 17, headInWater: true, mode: 'surfacing' }).act, 'keep_surfacing')
  d = oxygenDecision({ oxygen: OXYGEN_RECOVER, headInWater: false, mode: 'surfacing', now: 10000 })
  assert.strictEqual(d.act, 'recovered'); assert.strictEqual(d.cooldownUntil, 14000)
  // 冷却内不频繁打断, 告急无视冷却
  assert.strictEqual(oxygenDecision({ oxygen: 6, headInWater: true, now: 11000, cooldownUntil: 14000 }).act, 'none')
  assert.strictEqual(oxygenDecision({ oxygen: 2, headInWater: true, now: 11000, cooldownUntil: 14000 }).act, 'surface', '告急无视冷却保命')
  // 出口评分: 水面>上涌气泡>气穴>门气穴>下沉气泡>挖封堵; 距离扣分
  const exits = [
    { kind: 'dig_ceiling', x: 0, y: 65, z: 0, dist: 1, digBlocks: 1, blockName: 'ice' },
    { kind: 'bubble_down', x: 2, y: 60, z: 0, dist: 2 },
    { kind: 'door_pocket', x: 3, y: 60, z: 0, dist: 3 },
    { kind: 'air_pocket', x: 4, y: 61, z: 0, dist: 4 },
    { kind: 'bubble_up', x: 5, y: 60, z: 0, dist: 5 },
    { kind: 'surface', x: 6, y: 63, z: 0, dist: 6 }
  ]
  assert.strictEqual(chooseAirExit(exits, { oxygen: 7 }).kind, 'surface', '有水面先去水面')
  assert.strictEqual(chooseAirExit(exits.slice(0, 5), { oxygen: 7 }).kind, 'bubble_up', '封堵时上涌气泡优先')
  assert.strictEqual(chooseAirExit(exits.slice(0, 4), { oxygen: 7 }).kind, 'air_pocket')
  assert.strictEqual(chooseAirExit(exits.slice(0, 3), { oxygen: 7 }).kind, 'door_pocket', '门气穴优先于下沉气泡/挖封堵')
  assert.strictEqual(chooseAirExit(exits.slice(0, 2), { oxygen: 7 }).kind, 'bubble_down', '岩浆下沉气泡能换气优先于挖')
  assert.strictEqual(chooseAirExit(exits.slice(0, 1), { oxygen: 7 }).kind, 'dig_ceiling', '没出口才挖天然封堵')
  // 人造/保护区封堵: 平时禁挖, 告急才挖且排天然之后
  const glass = { kind: 'dig_ceiling', x: 0, y: 65, z: 0, dist: 1, digBlocks: 1, blockName: 'glass', manMade: true }
  assert.strictEqual(airExitScore(glass, { oxygen: 7 }), -1000, '氧气7不挖人造玻璃封堵先找侧出口')
  assert.ok(airExitScore(glass, { oxygen: 3 }) > -500, '氧气告急可挖人造封堵保命')
  assert.strictEqual(chooseAirExit([glass], { oxygen: 7 }), null, '只有人造封堵且未告急: 不挖继续找')
  assert.strictEqual(chooseAirExit([glass, exits[0]], { oxygen: 3 }).blockName, 'ice', '告急也先挖天然冰不挖玻璃')
  assert.strictEqual(airExitScore({ kind: 'dig_ceiling', dist: 0, digBlocks: 1, undiggable: true }, { oxygen: 1 }), -1000, '基岩类挖不动')
  assert.strictEqual(chooseAirExit([], { oxygen: 2 }), null)
  // 气穴分类与可挖封堵
  assert.strictEqual(airPocketKind('oak_door'), 'door_pocket')
  assert.strictEqual(airPocketKind('ladder'), 'ladder_pocket')
  assert.strictEqual(airPocketKind('iron_trapdoor'), 'trapdoor_pocket')
  assert.strictEqual(airPocketKind('oak_wall_sign'), 'sign_pocket')
  assert.strictEqual(airPocketKind('stone'), null)
  assert.strictEqual(isDiggableCeiling('ice'), true)
  assert.strictEqual(isDiggableCeiling('bedrock'), false)
  assert.strictEqual(isDiggableCeiling('obsidian'), false)
  // 源码守卫: 旧<=6跳2.5秒反射已移除, 氧气抢占在5秒冷却门之前
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(!src.includes('oxygenLevel <= 6'), '旧氧气<=6反射必须移除')
  assert.ok(src.indexOf('startOxygenRescue(od)') < src.indexOf('reflexCooldownDecision({ sinceMs'),
    '氧气保命必须在5秒反射冷却门之前')
  console.log('oxygen management tests ok')
}

// ---- 跳劈暴击+疾跑击退选招/充能/门禁 ----
{
  const { weaponAttackSpeed, attackCharge, attackChargeWaitMs, chargeSwitchDecision, critGate, attackMoveDecision, CRIT_CHARGE_MIN } = _test
  // 攻速表: 剑1.6, 木/石斧0.8, 铁斧0.9, 钻斧1.0, 空手4.0
  assert.strictEqual(weaponAttackSpeed('iron_sword'), 1.6)
  assert.strictEqual(weaponAttackSpeed('stone_axe'), 0.8)
  assert.strictEqual(weaponAttackSpeed('iron_axe'), 0.9)
  assert.strictEqual(weaponAttackSpeed('diamond_axe'), 1.0)
  assert.strictEqual(weaponAttackSpeed(null), 4.0)
  // 充能: 剑625ms满周期, 600ms时(12tick+0.5)/12.5=1.0; 312ms约54%; 石斧1250ms周期650ms约54%
  assert.strictEqual(attackCharge('iron_sword', 600), 1)
  assert.ok(Math.abs(attackCharge('iron_sword', 312) - 0.539) < 0.01, '剑312ms充能约54%')
  assert.ok(Math.abs(attackCharge('stone_axe', 650) - 0.54) < 0.01, '石斧650ms充能约54%')
  assert.ok(attackCharge('stone_axe', 1000) < 0.9, '旧一刀切1000ms对石斧充能不足90%')
  assert.strictEqual(attackChargeWaitMs('iron_sword', 600, 0.9), 0)
  assert.ok(attackChargeWaitMs('stone_axe', 0, 0.9) >= 1100, '石斧等90%充能>=1100ms')
  assert.strictEqual(CRIT_CHARGE_MIN, 0.848)
  // 换武器记账回归: 木剑出手后换石剑, 重置一次且武器名更新, 等满后充能不再永远4%
  const sw = chargeSwitchDecision({ at: 1000, weapon: 'wooden_sword' }, 'stone_sword', 5000)
  assert.deepStrictEqual(sw, { at: 5000, weapon: 'stone_sword', switched: true })
  const sw2 = chargeSwitchDecision(sw, 'stone_sword', 5600)
  assert.strictEqual(sw2.switched, false, '已记账换武器不重复重置')
  assert.strictEqual(attackCharge('stone_sword', 5600 - sw2.at), 1, '记账后等600ms充能满')
  // 门禁: 全满足才出手
  const good = { charge: 1, onGround: false, vy: -0.15, sprinting: false, dist: 2.5 }
  assert.strictEqual(critGate(good).ok, true, '下落+满充能+非疾跑可暴击')
  assert.strictEqual(critGate({ ...good, charge: 0.8 }).ok, false, '充能80%<84.8%不出手')
  assert.strictEqual(critGate({ ...good, vy: 0.1 }).ok, false, '上升阶段不出手')
  assert.strictEqual(critGate({ ...good, vy: -0.02 }).ok, false, 'vy未到-0.08不出手')
  assert.strictEqual(critGate({ ...good, onGround: true }).ok, false, '脚在地面不出手')
  assert.strictEqual(critGate({ ...good, sprinting: true }).ok, false, '疾跑中不出手(只击退)')
  assert.strictEqual(critGate({ ...good, inWater: true }).ok, false, '水中不暴击')
  assert.strictEqual(critGate({ ...good, onClimbable: true }).ok, false, '梯子上不暴击')
  assert.strictEqual(critGate({ ...good, inCobweb: true }).ok, false, '蛛网里不暴击')
  assert.strictEqual(critGate({ ...good, badEffect: '缓降' }).ok, false, '缓降不暴击')
  assert.strictEqual(critGate({ ...good, dist: 4 }).ok, false, '够不着不出手')
  // 选招
  const base = { targetName: 'zombie', dist: 2.5, hp: 18, food: 20, charge: 1 }
  assert.strictEqual(attackMoveDecision(base).move, 'crit', '单怪血够跳劈求伤害')
  assert.strictEqual(attackMoveDecision({ ...base, charge: 0.5 }).move, 'wait_charge', '冷却没到等, 不乱砍')
  assert.strictEqual(attackMoveDecision({ ...base, hp: 8 }).move, 'retreat', '血<=8撤退')
  assert.strictEqual(attackMoveDecision({ ...base, hp: 4, targetName: 'sheep' }).move, 'crit', '残血近猎被动猎物照打回血, 不被敌怪门禁熔断')
  assert.strictEqual(attackMoveDecision({ ...base, hp: 4, targetName: 'pig' }).move, 'crit', '残血打猪照打')
  assert.strictEqual(attackMoveDecision({ ...base, edgeDanger: true }).move, 'sprint_knockback', '怪逼崖边疾跑击退')
  assert.strictEqual(attackMoveDecision({ ...base, knockOffLedge: true }).move, 'sprint_knockback', '怪在台阶上击退打下')
  assert.strictEqual(attackMoveDecision({ ...base, crowded: true, hp: 12 }).move, 'sprint_knockback', '贴脸血低击退拉开')
  assert.strictEqual(attackMoveDecision({ ...base, crowded: true, hp: 18 }).move, 'crit', '贴脸血够仍跳劈')
  assert.strictEqual(attackMoveDecision({ ...base, inWater: true }).move, 'sprint_knockback', '水中不能暴击改击退')
  assert.strictEqual(attackMoveDecision({ ...base, inWater: true, food: 6 }).move, 'retreat', '水中+饥饿不能疾跑先撤')
  assert.strictEqual(attackMoveDecision({ ...base, targetName: 'creeper', dist: 5 }).move, 'retreat', '苦力怕不贴身')
  assert.strictEqual(attackMoveDecision({ ...base, targetName: 'creeper', dist: 2 }).move, 'sprint_knockback', '苦力怕贴脸击退推开再撤')
  assert.strictEqual(attackMoveDecision({ ...base, targetName: 'creeper', dist: 2, charge: 0.5 }).move, 'retreat', '苦力怕贴脸但充能没到直接撤不乱砍')
  assert.strictEqual(attackMoveDecision({ ...base, edgeDanger: true, charge: 0.5 }).move, 'wait_charge', '崖边也要等充能不打折砍')
  // 源码守卫: 旧"未等到下落普通攻击"已移除, 出手前停疾跑在跳跃之前
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(!src.includes('普通攻击(未等到下落)'), '等不到下落不许普通砍')
  assert.ok(src.includes("bot.setControlState('sprint', false)"), '跳劈前停疾跑')
  assert.ok(src.includes('sprintKnockbackAttack'), '疾跑击退招存在')
  console.log('crit/knockback move tests ok')
}

// ---- 技能验收证据判定: 前后快照 diff -> 成功/部分/失败, 不自评 ----
{
  const { invDiff, verdictCount, judgeSnapshot, judgeTransfer, evidenceText } = _test
  assert.deepStrictEqual(invDiff({ oak_log: 2, dirt: 5 }, { oak_log: 6, stone: 1 }),
    { gained: { oak_log: 4, stone: 1 }, lost: { dirt: 5 } }, '背包diff增减分开')
  assert.deepStrictEqual(verdictCount(8, 8), { verdict: 'success', ok: true, want: 8, got: 8 })
  assert.strictEqual(verdictCount(8, 3).verdict, 'partial', '部分到账不报成功')
  assert.strictEqual(verdictCount(8, 3).ok, false)
  assert.strictEqual(verdictCount(8, 0).verdict, 'fail', '零到账失败')
  assert.strictEqual(verdictCount(0, 0).verdict, 'noop', '无需动作是noop不是假成功')
  const snap = (over = {}) => ({ inv: {}, pos: { x: 0, y: 64, z: 0 }, hp: 20, food: 10,
    saturation: 0, timeOfDay: 6000, equipment: {}, hostiles: 0, ...over })
  // 采集/合成: 背包到账数判定
  assert.strictEqual(judgeSnapshot(snap({ inv: { oak_log: 1 } }), snap({ inv: { oak_log: 9 } }),
    { kind: 'item_gain', item: 'oak_log', want: 8 }).ok, true, '到账8/8成功')
  assert.strictEqual(judgeSnapshot(snap(), snap({ inv: { oak_log: 3 } }),
    { kind: 'item_gain', item: 'oak_log', want: 8 }).verdict, 'partial', '到账3/8部分')
  assert.strictEqual(judgeSnapshot(snap(), snap(),
    { kind: 'item_gain', item: 'oak_log', want: 8 }).verdict, 'fail', '发了指令没到账失败')
  // 吃: 饥饿/饱和上升或食物减少; 全无变化失败
  assert.strictEqual(judgeSnapshot(snap({ food: 10, inv: { bread: 2 } }),
    snap({ food: 15, inv: { bread: 1 } }), { kind: 'food_up' }).ok, true)
  assert.strictEqual(judgeSnapshot(snap({ food: 18, saturation: 0, inv: { bread: 1 } }),
    snap({ food: 20, saturation: 6, inv: {} }), { kind: 'food_up' }).ok, true, '饱和上升也算吃上')
  assert.strictEqual(judgeSnapshot(snap(), snap(), { kind: 'food_up' }).ok, false, 'consume无变化不报吃成功')
  // 移动/脱困: 距离与y判定, 只上升未到地面=部分
  assert.strictEqual(judgeSnapshot(snap(), snap({ pos: { x: 10, y: 64, z: 0 } }),
    { kind: 'dist_to', x: 12, z: 0, maxDist: 3 }).ok, true)
  assert.strictEqual(judgeSnapshot(snap(), snap({ pos: { x: 1, y: 64, z: 0 } }),
    { kind: 'dist_to', x: 100, z: 0, maxDist: 3 }).ok, false, '计时到没走到失败')
  assert.strictEqual(judgeSnapshot(snap({ pos: { x: 0, y: 40, z: 0 } }), snap({ pos: { x: 0, y: 50, z: 0 } }),
    { kind: 'y_at_least', minY: 60 }).verdict, 'partial', '上升10格未回地面部分')
  assert.strictEqual(judgeSnapshot(snap({ pos: { x: 0, y: 40, z: 0 } }), snap({ pos: { x: 0, y: 64, z: 0 } }),
    { kind: 'y_at_least', minY: 60 }).ok, true)
  assert.strictEqual(judgeSnapshot(snap(), snap({ pos: { x: 0, y: 66, z: 0 } }),
    { kind: 'y_gain', minGain: 4 }).verdict, 'partial', '垫脚升2/4部分')
  // 睡觉: timeOfDay夜->昼跳变才成功, 没跳=部分
  assert.strictEqual(judgeSnapshot(snap({ timeOfDay: 14000 }), snap({ timeOfDay: 1000 }),
    { kind: 'time_skip' }).ok, true)
  assert.strictEqual(judgeSnapshot(snap({ timeOfDay: 14000 }), snap({ timeOfDay: 15000 }),
    { kind: 'time_skip' }).verdict, 'partial', '睡下未跳夜部分')
  // 战斗: 怪清零成功, 还剩=部分/失败
  assert.strictEqual(judgeSnapshot(snap({ hostiles: 2 }), snap({ hostiles: 0 }),
    { kind: 'hostiles_gone' }).ok, true)
  assert.strictEqual(judgeSnapshot(snap({ hostiles: 2 }), snap({ hostiles: 1 }),
    { kind: 'hostiles_gone' }).verdict, 'partial')
  assert.strictEqual(judgeSnapshot(snap({ hostiles: 2 }), snap({ hostiles: 2 }),
    { kind: 'hostiles_gone' }).verdict, 'fail', '打了60秒怪还在不报清完')
  // 穿甲: 装备槽实查
  assert.strictEqual(judgeSnapshot(snap(), snap({ equipment: { head: 'iron_helmet', torso: 'iron_chestplate' } }),
    { kind: 'equipment_filled', slots: ['head', 'torso'] }).ok, true)
  assert.strictEqual(judgeSnapshot(snap(), snap({ equipment: { head: 'iron_helmet' } }),
    { kind: 'equipment_filled', slots: ['head', 'torso'] }).verdict, 'partial')
  // 建造: 实块计数
  assert.strictEqual(judgeSnapshot(snap(), snap(), { kind: 'blocks', want: 46, got: 46 }).ok, true)
  assert.strictEqual(judgeSnapshot(snap(), snap(), { kind: 'blocks', want: 46, got: 20 }).verdict, 'partial')
  // 存取双向: 背包与箱子都对上才成功, 单边=部分, 都没变=失败
  const stored = judgeTransfer({ oak_log: 10 }, { oak_log: 2 }, {}, { oak_log: 8 })
  assert.strictEqual(stored.ok, true, '存入双向对上'); assert.strictEqual(stored.verified, 8)
  const oneSide = judgeTransfer({ oak_log: 10 }, { oak_log: 2 }, {}, {})
  assert.strictEqual(oneSide.ok, false, '背包少了箱子没多不报存入成功')
  assert.strictEqual(oneSide.verdict, 'fail')
  const taken = judgeTransfer({}, { bread: 5 }, { bread: 9 }, { bread: 4 }, 'bread')
  assert.strictEqual(taken.ok, true, '取出双向对上'); assert.strictEqual(taken.verified, 5)
  const takenPartial = judgeTransfer({}, { bread: 3 }, { bread: 9 }, { bread: 4 }, 'bread')
  assert.strictEqual(takenPartial.verdict, 'partial', '箱子少5背包只多3部分')
  assert.strictEqual(judgeTransfer({}, {}, {}, {}).verdict, 'fail', '存取无变化失败')
  // 证据文本带实际变化量
  const txt = evidenceText(snap({ inv: { dirt: 3 }, food: 8, hostiles: 1 }),
    snap({ inv: { oak_log: 4 }, food: 14, hostiles: 0, pos: { x: 3, y: 64, z: 4 } }))
  assert.ok(/oak_logx4/.test(txt) && /dirtx3/.test(txt) && /饥饿8->14/.test(txt) && /怪1->0/.test(txt),
    '证据文本含背包/饥饿/怪变化: ' + txt)
  // 源码守卫: 旧自评成功句不得回来
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(!src.includes("return { ok: true, detail: '战斗结束' }"), 'fight超时不许自评战斗结束')
  assert.ok(!src.includes('ok: steps.length > 0'), 'develop计时到不许自评成功')
  assert.ok(src.includes('evidenceText(snapBefore, evidenceSnapshot())'), '运行器统一拍前后证据')
  console.log('evidence verdict tests ok')
}

// 矿洞楼梯串分层鱼骨+补地板墙顶+补两次漏停挖(2026-12-17)
{
  // 分层规划: 每16格一层, 最后一层目标层
  const layers = _test.mineLayerPlan({ entranceY: 64, targetY: -54 })
  assert.deepStrictEqual(layers.map(l => l.y), [48, 32, 16, 0, -16, -32, -48, -54])
  assert.strictEqual(layers[layers.length - 1].final, true)
  assert.ok(layers.slice(0, -1).every(l => !l.final))
  assert.deepStrictEqual(_test.mineLayerPlan({ entranceY: 70, targetY: 54, layerGap: 8 }).map(l => l.y), [62, 54])
  assert.deepStrictEqual(_test.mineLayerPlan({ entranceY: 16, targetY: 16 }).map(l => l.y), [16], '已在目标层只有一层')
  assert.deepStrictEqual(_test.mineLayerPlan({ entranceY: 20, targetY: 16 }).map(l => l.y), [16], '浅层不硬分层')
  console.log('mineLayerPlan OK')
  // 漏判定
  assert.strictEqual(_test.classifyLeak({ fluid: 'lava' }), 'lava')
  assert.strictEqual(_test.classifyLeak({ fluid: 'water' }), 'water')
  assert.strictEqual(_test.classifyLeak({ drop: 5 }), 'big_cave')
  assert.strictEqual(_test.classifyLeak({ cavity: 3 }), 'big_cave')
  assert.strictEqual(_test.classifyLeak({ drop: 2, cavity: 1 }), null, '小缺口补好不算漏')
  assert.strictEqual(_test.classifyLeak({ patchFailed: true }), 'patch_fail')
  // 补两次漏不再下挖
  assert.strictEqual(_test.leakDecision({ count: 0, patchOk: true }).stop, false)
  assert.strictEqual(_test.leakDecision({ count: 1, patchOk: true }).action, 'patch_and_reroute')
  assert.strictEqual(_test.leakDecision({ count: 1, patchOk: true }).stop, false, '第一次漏补好绕开继续')
  assert.strictEqual(_test.leakDecision({ count: 2, patchOk: true }).stop, true, '补两次漏不再下挖')
  assert.strictEqual(_test.leakDecision({ count: 3, patchOk: true }).stop, true)
  assert.strictEqual(_test.leakDecision({ count: 1, patchOk: false }).stop, true, '补失败立刻停不硬挖')
  console.log('leakDecision OK')
  // 补块优先级: 地板>墙岩浆>墙水>墙洞穴>顶
  const gaps = [
    { kind: 'ceiling', hazard: 'cave' }, { kind: 'wall', hazard: 'cave' },
    { kind: 'wall', hazard: 'water' }, { kind: 'floor', hazard: 'cave' },
    { kind: 'wall', hazard: 'lava' }]
  assert.deepStrictEqual(_test.patchPriority(gaps).map(g => g.kind + ':' + g.hazard),
    ['floor:cave', 'wall:lava', 'wall:water', 'wall:cave', 'ceiling:cave'])
  // 补块材料只用便宜块
  assert.strictEqual(_test.patchMaterial({ cobblestone: 5, dirt: 9 }), 'dirt', '补墙先用泥土保圆石合熔炉')
  assert.strictEqual(_test.patchMaterial({ cobblestone: 5 }), 'cobblestone')
  assert.strictEqual(_test.patchMaterial({ dirt: 3, iron_block: 2, diamond_ore: 1 }), 'dirt', '不用贵重材料堵')
  assert.strictEqual(_test.patchMaterial({ oak_planks: 4 }), 'oak_planks')
  assert.strictEqual(_test.patchMaterial({ iron_ingot: 9, white_wool: 3 }), null, '没便宜块不拿贵重/羊毛堵')
  console.log('patchPriority/patchMaterial OK')
  // 注册表新字段且不覆盖旧数据
  const mem = { mine: { entrance: { x: 1, y: 64, z: 2 }, branches: [{ x: 3 }], hazards: [{ type: 'lava' }] } }
  const reg = _test.ensureMineRegistry(mem, null, 16)
  assert.deepStrictEqual(reg.layers, []); assert.deepStrictEqual(reg.leaks, {}); assert.deepStrictEqual(reg.patches, [])
  assert.strictEqual(reg.branches.length, 1); assert.strictEqual(reg.hazards.length, 1)
  console.log('ensureMineRegistry layers/leaks/patches OK')
}

// ---- 下船清旧载具状态: 乘客名单判定 ----
{
  const { vehicleStaleDecision } = _test
  const base = { hasVehicle: true, selfId: 7, vehicleId: 42, vehicleExists: true, dist: 0.5 }
  // 无载具不清
  assert.deepStrictEqual(vehicleStaleDecision({ hasVehicle: false }).clear, false)
  // 在乘客名单: 正常骑乘不清
  let d = vehicleStaleDecision({ ...base, passengerIds: [7] })
  assert.strictEqual(d.clear, false); assert.strictEqual(d.riding, true)
  d = vehicleStaleDecision({ ...base, passengerIds: [9, 7] })
  assert.strictEqual(d.clear, false, '名单多人含自己不清')
  // 不在名单: 先待确认(防同步瞬间误清), 确认满1秒清, force立刻清
  d = vehicleStaleDecision({ ...base, passengerIds: [9], staleMs: 0 })
  assert.strictEqual(d.clear, false); assert.strictEqual(d.stale, true); assert.strictEqual(d.riding, false)
  d = vehicleStaleDecision({ ...base, passengerIds: [9], staleMs: 999 })
  assert.strictEqual(d.clear, false, '未满确认期不误清')
  d = vehicleStaleDecision({ ...base, passengerIds: [9], staleMs: 1000 })
  assert.strictEqual(d.clear, true, '不在名单满确认期清旧状态')
  d = vehicleStaleDecision({ ...base, passengerIds: [9], force: true })
  assert.strictEqual(d.clear, true, '下船后force立刻清')
  // 名单空: 已下船, force/满期清
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [], force: true }).clear, true, '名单空清')
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [], staleMs: 1500 }).clear, true)
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [], staleMs: 0 }).clear, false, '名单空刚出现先待确认')
  // 载具消失/失效: 立刻清不等确认
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [7], vehicleExists: false }).clear, true, '载具消失清')
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [7], vehicleValid: false }).clear, true, '载具失效清')
  // 在名单但距离异常(传送残留): 清; 距离正常不清
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [7], dist: 100 }).clear, true, '距载具100格清')
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [7], dist: 24 }).clear, false, '距24格边界不清')
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: [7], dist: 25 }).clear, true)
  // 名单未知: 距离正常不误清(防dismount变空操作), 距离异常清, 串载具满期清
  d = vehicleStaleDecision({ ...base, passengerIds: null })
  assert.strictEqual(d.clear, false); assert.strictEqual(d.riding, true)
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: null, dist: 80 }).clear, true)
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: null, entityVehicleId: 99, staleMs: 0 }).clear, false)
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: null, entityVehicleId: 99, force: true }).clear, true, '串旧载具force清')
  assert.strictEqual(vehicleStaleDecision({ ...base, passengerIds: null, entityVehicleId: 42 }).clear, false, '指向一致不清')
  // 源码守卫: 定时+事件校验与上船前/下船后强制校验都在
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes("checkVehicleState('定时校验')"), '500ms定时按名单校验')
  assert.ok(src.includes("checkVehicleState('dismount事件后', true)"), 'dismount事件后清尾')
  assert.ok(src.includes("checkVehicleState('重上船前', true)"), '重上船前清旧状态防串')
  assert.ok(src.includes("dismountVehicle('下船')"), '下船后主动清')
  assert.ok(src.includes('[vehicle] 清旧载具状态'), '清状态打日志')
  assert.ok(src.includes("bot._client.on('set_passengers'"), '原始乘客名单包拦截清残留')
  assert.ok(src.includes('set_passengers名单已无自己'), '名单无自己立刻清')
  assert.ok(src.includes('async function dismountVehicle'), '真下船助手存在')
  assert.ok(src.includes("actionId: on ? 'start_sneaking' : 'stop_sneaking'"), '1.21.4 entity_action下船')
  assert.ok(src.includes("bot._client.write('player_input', { inputs: { shift: on } })"), '新版player_input shift下船')
  console.log('vehicle stale clear tests ok')
}

// ---- 落地水/没水桶绕路: 下降决策矩阵 + 坠落反射窗口(2026-12-17用户要求) ----
{
  const { descentDecision, waterDropReflexDecision, waterPlaceableLanding, movementsConfig } = _test
  const D = (heightDiff, hp, landing, extra = {}) =>
    descentDecision({ heightDiff, hp, landing, ...extra }).action
  // 无摔伤直接下(有无水桶都一样, 不浪费水)
  assert.strictEqual(D(2, 20, 'grass_block'), 'direct', '2格直接下')
  assert.strictEqual(D(3, 4, 'stone', { hasWaterBucket: true }), 'direct', '3格无摔伤残血也直接下不用水')
  assert.strictEqual(D(20, 20, 'water', { waterDepth: 3 }), 'direct', '深水接20格免摔伤')
  assert.strictEqual(D(10, 20, 'hay_block', { hasWaterBucket: true }), 'waterdrop', '干草10格仍摔1血, 有桶落地水')
  assert.strictEqual(D(6, 20, 'hay_block'), 'direct', '干草6格摔伤取整0直接下')
  // 会摔伤+有水桶+落点可放水 -> 落地水优先(残血也行, 水抵消摔伤)
  assert.strictEqual(D(4, 20, 'stone', { hasWaterBucket: true }), 'waterdrop', '4格摔1血有桶就落地水')
  assert.strictEqual(D(20, 20, 'grass_block', { hasWaterBucket: true }), 'waterdrop', '20格有桶落地水')
  assert.strictEqual(D(20, 3, 'stone', { hasWaterBucket: true }), 'waterdrop', '残血3有桶受控落地水不硬摔')
  assert.strictEqual(D(12, 8, 'sand', { hasWaterBucket: true, canDigDown: true }), 'waterdrop', '有桶优先落地水不挖柱')
  // 落点危险/不可放水: 有桶也不跳
  assert.strictEqual(D(10, 20, 'lava', { hasWaterBucket: true }), 'detour', '岩浆落点有桶也不跳')
  assert.strictEqual(D(10, 20, 'cactus', { hasWaterBucket: true }), 'detour', '仙人掌落点有桶也不跳')
  assert.strictEqual(D(10, 20, 'magma_block', { hasWaterBucket: true }), 'detour', '岩浆块落点绕路')
  assert.strictEqual(D(10, 20, 'oak_leaves', { hasWaterBucket: true, canDigDown: true }), 'dig_down', '树叶不可放水改挖柱缓降')
  assert.strictEqual(D(null, 20, null, { hasWaterBucket: true }), 'detour', '虚空有桶也不跳')
  assert.strictEqual(D(15, 20, 'water', { waterDepth: 1, hasWaterBucket: true }), 'detour', '浅水接不住高坠, 放水桶没用绕路')
  // 没水桶: 会摔伤一律缓降/绕路, 满血也不硬跳(与fallVerdict余量规则一致且更严)
  assert.strictEqual(D(4, 20, 'stone'), 'detour', '没桶4格摔1血也不硬跳绕路')
  assert.strictEqual(D(20, 20, 'stone', { canDigDown: true }), 'dig_down', '没桶挖柱逐格缓降')
  assert.strictEqual(D(20, 20, 'stone', { scaffoldCount: 17 }), 'stairs', '没桶垫块够搭台阶缓降')
  assert.strictEqual(D(20, 20, 'stone', { scaffoldCount: 5 }), 'detour', '垫块不够绕路不硬跳')
  assert.strictEqual(D(8, 6, 'stone', { scaffoldCount: 99, canDigDown: true }), 'dig_down', '残血没桶挖柱优先')
  assert.strictEqual(descentDecision({ heightDiff: 20, hp: 20, landing: 'stone', hasDetour: false }).ok, false, '没桶没绕路目标停高处不硬跳')
  assert.strictEqual(waterPlaceableLanding('stone'), true)
  assert.strictEqual(waterPlaceableLanding('lava'), false)
  assert.strictEqual(waterPlaceableLanding('water'), false, '已有水不重复放')
  // 寻路禁跳水与受控落地水并存: movements仍关无限落水下坠
  assert.strictEqual(movementsConfig({ hp: 20 }).infiniteLiquidDropdownDistance, false, '寻路不许跳水, 落地水是技能受控例外')
  // 坠落反射窗口: vy/离地/落点/水桶
  const R = st => waterDropReflexDecision(st).act
  assert.strictEqual(R({ vy: -1.2, groundDist: 3, landing: 'stone', hasWaterBucket: true }), 'place', '高速离地3格放水')
  assert.strictEqual(R({ vy: -0.6, groundDist: 2, landing: 'grass_block', hasWaterBucket: true }), 'place', '离地2格窗口内放')
  assert.strictEqual(R({ vy: -1.2, groundDist: 4, landing: 'stone', hasWaterBucket: true }), 'place', '离地4格窗口内放')
  assert.strictEqual(R({ vy: -1.2, groundDist: 10, landing: 'stone', hasWaterBucket: true }), 'equip', '离地10格先拿桶低头不早放')
  assert.strictEqual(R({ vy: -1.2, groundDist: null, landing: null, hasWaterBucket: true }), 'equip', '离地不明先拿桶不盲放')
  assert.strictEqual(R({ vy: -1.2, groundDist: 1, landing: 'stone', hasWaterBucket: true }), 'none', '离地1格太低来不及不乱放')
  assert.strictEqual(R({ vy: -0.3, groundDist: 3, landing: 'stone', hasWaterBucket: true }), 'none', '普通跳跃vy小不浪费水')
  assert.strictEqual(R({ vy: -1.2, groundDist: 3, landing: 'stone', hasWaterBucket: false }), 'none', '没水桶反射无水可放')
  assert.strictEqual(R({ vy: -1.2, groundDist: 3, landing: 'water', hasWaterBucket: true }), 'none', '落点已有水不重复放')
  assert.strictEqual(R({ vy: -1.2, groundDist: 3, landing: 'lava', hasWaterBucket: true }), 'none', '岩浆落点不放水')
  assert.strictEqual(R({ vy: -1.2, groundDist: 3, landing: 'cactus', hasWaterBucket: true }), 'none', '仙人掌落点不放水')
  assert.strictEqual(R({ vy: -1.2, groundDist: 3, landing: 'stone', hasWaterBucket: true, onGround: true }), 'none', '已落地不放')
  // 源码守卫: descend技能+回收+反射决策都在, 不许删
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes("name: 'descend'"), 'descend受控下降技能在目录')
  assert.ok(src.includes('reclaimPlacedWater'), '落地回收水源逻辑在')
  assert.ok(src.includes('waterDropReflexDecision({'), '坠落反射走纯决策')
  assert.ok(src.includes('受控落地水'), '与寻路禁跳水的关系写清')
  assert.ok(src.includes('descendActive'), 'descend在develop内直调时防掉洞认标记不误拦')
  assert.ok(src.includes('下降没移动不冒充成功'), 'descend没移动不报ok防树冠循环')
  console.log('waterdrop descent tests ok')
}

// ---- 2026-12-17 11:33-11:39真机卡点: collect_stone换方法/饥饿禁疾跑/hunt拴绳/垃圾上限 ----
{
  const { stoneCollectFallbackPlan, huntEmergencyPlan, huntSearchPick, huntSearchCandidates,
    junkExcess, dropWorthPicking, sprintDecision, movementsConfig, fallVerdict } = _test
  // 1) collect_stone: 已知矿洞入口优先, 已在入口/无入口楼梯下探, 低饥饿不下探
  const memMine = { places: [{ name: '天然矿洞入口', category: 'mine', x: -88, y: 64, z: -11 }] }
  const goEnt = stoneCollectFallbackPlan(memMine, { x: -179, z: 119 }, { food: 17, hp: 18 })
  assert.strictEqual(goEnt.action, 'goto_entrance', '无露头石去已知矿洞入口不原地失败')
  assert.strictEqual(goEnt.entrance.x, -88); assert.strictEqual(goEnt.entrance.z, -11)
  assert.strictEqual(stoneCollectFallbackPlan(memMine, { x: -88, z: -11 }, { food: 17, hp: 18 }).action,
    'stair_probe', '已在入口仍无露头石楼梯下探')
  assert.strictEqual(stoneCollectFallbackPlan({}, { x: 0, z: 0 }, { food: 17, hp: 18 }).action,
    'stair_probe', '无已知入口就地楼梯下探')
  assert.strictEqual(stoneCollectFallbackPlan(memMine, { x: 0, z: 0 }, { food: 6, hp: 18 }).action,
    'abort_survival', '饥饿<=6不下探先找食')
  assert.strictEqual(stoneCollectFallbackPlan(memMine, { x: 0, z: 0 }, { food: 10, hp: 20 }).action,
    'abort_survival', '白天饥饿10不去矿洞挖石耗粮先找食')
  assert.strictEqual(stoneCollectFallbackPlan(memMine, { x: 0, z: 0 }, { food: 10, hp: 17, isNight: true }).action,
    'stair_probe', '夜里血够就地楼梯挖石活动, 不横穿夜路去远入口不挂机')
  assert.strictEqual(stoneCollectFallbackPlan(memMine, { x: 0, z: 0 }, { food: 8, hp: 17, isNight: true }).action,
    'abort_survival', '夜里饥饿8不下探先保命')
  // 11:49饿死死循环: 有木镐饥饿14没食物食物优先hunt, hunt门禁放行; 空背包仍先做工具
  const { huntGateDecision, fleeLegPlan, fleeStuckDecision, developPlan } = _test
  assert.strictEqual(developPlan({ hp: 20, food: 14, inventory: { wooden_pickaxe: 1, birch_planks: 3, stick: 2 } }).action,
    'hunt', '有木镐饥饿14没食物先打猎不等石套')
  assert.strictEqual(developPlan({ hp: 20, food: 15, inventory: { wooden_pickaxe: 1, birch_planks: 3, stick: 2 } }).action,
    'collect_stone', '饥饿15继续石套主线')
  assert.strictEqual(developPlan({ hp: 7, food: 10, thresholds: { fleeHp: 12 },
    inventory: { wooden_pickaxe: 1, dark_oak_planks: 1, stick: 6 } }).action,
    'collect_log', '没武器做不出木剑锁定砍树补武器, 不反复hunt秒失败')
  // 2026-12-18 08:22真机: 血18饥饿14木镐+木棍2+木板1圆石0, 满血也无武器hunt秒失败循环
  assert.strictEqual(developPlan({ hp: 18, food: 14, huntZeroStreak: 2, thresholds: { fleeHp: 12, huntFood: 17 },
    inventory: { wooden_pickaxe: 1, dark_oak_planks: 1, stick: 2 } }).action,
    'collect_log', '满血没武器做不出木剑也锁定砍树, 不hunt秒失败')
  assert.ok(require('fs').readFileSync(__dirname + '/skills.js', 'utf8')
    .includes('gotoNearXZ(ent.x, ent.z, 2, gen, 180000)'),
    'collect_stone去矿洞入口只定水平坐标, 固定Y崖边stuck循环已修')
  assert.strictEqual(huntGateDecision({ food: 10, hp: 20, hasWoodKit: true }).allow, true, '木工具饥饿10打猎放行不互踢')
  assert.strictEqual(huntGateDecision({ food: 10, hp: 20, hasWoodKit: false }).allow, false, '空背包饥饿10先做工具')
  assert.strictEqual(huntGateDecision({ food: 18, hp: 20, hasWoodKit: true }).allow, false, '没武器储备打猎先做武器')
  assert.strictEqual(huntGateDecision({ food: 18, hp: 20, hasWeapon: true, huntZeroStreak: 3, stoneKitCraftable: true }).allow, true, '只给石斧有武器就能猎, 零收获/补石套不截胡')
  assert.strictEqual(fleeLegPlan({ nearestDist: 10, hp: 20 }).legDist, 12, '怪10格只拉开12格省粮')
  assert.strictEqual(fleeLegPlan({ nearestDist: 5, hp: 20 }).legDist, 20, '怪贴脸跑20格')
  assert.strictEqual(fleeLegPlan({ nearestDist: 15, hp: 20, creeperNear: true }).legDist, 20, '苦力怕近跑20格')
  // DeepSeek评审P0: 悬崖边flee移不动+怪不贴脸冷却躲藏, 贴脸/残血不冷却
  assert.strictEqual(fleeStuckDecision({ moved: 0, nearestDist: 8.7, hp: 20 }).stuck, true, '悬崖卡住冷却')
  assert.strictEqual(fleeStuckDecision({ moved: 0, nearestDist: 3, hp: 20 }).stuck, false, '怪贴脸继续逃')
  assert.strictEqual(fleeStuckDecision({ moved: 0, nearestDist: 8.7, hp: 6 }).stuck, false, '残血继续逃')
  assert.strictEqual(fleeStuckDecision({ moved: 5, nearestDist: 8.7, hp: 20 }).stuck, false, '有进展不冷却')
  assert.strictEqual(stoneCollectFallbackPlan({ mine: { entrance: { x: 10, y: 64, z: 10 } } },
    { x: 100, z: 10 }, { food: 20, hp: 20 }).action, 'goto_entrance', '人工矿井入口记忆也认')
  // 2) 饥饿<=10禁疾跑耗粮, 保命豁免, <=6原版不能疾跑
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 10 }).sprint, false, '饥饿10禁疾跑')
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 7 }).sprint, false, '饥饿7禁疾跑')
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 11 }).sprint, true, '饥饿11长距离可疾跑')
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 8, urgent: true }).sprint, true, '保命豁免')
  assert.strictEqual(sprintDecision({ dist: 30, movingMs: 800, food: 6, urgent: true }).sprint, false, '饥饿6原版不能疾跑')
  assert.strictEqual(movementsConfig({ hp: 20, food: 10 }).allowSprinting, false, '寻路饥饿10禁疾跑')
  assert.strictEqual(movementsConfig({ hp: 20, food: 11 }).allowSprinting, true, '寻路饥饿11可疾跑')
  assert.strictEqual(movementsConfig({ hp: 20, food: 20, noSprint: true }).allowSprinting, false, 'hunt搜索步行禁疾跑烧粮')
  // 3) hunt拴绳: 紧急4段/营地96格, 超限回营地; 候选点超距不选; 低血低饥饿防摔更严
  const camp = { x: -100, z: 77 }
  assert.strictEqual(huntEmergencyPlan({ food: 6, pos: { x: -179, z: 119 }, camp, anchor: camp, searchIdx: 12 }).action,
    'return_camp', '紧急搜索12段超上限回营地不越走越远')
  assert.strictEqual(huntEmergencyPlan({ food: 6, pos: { x: -240, z: 77 }, camp, anchor: camp, searchIdx: 1 }).action,
    'return_camp', '饥饿6无猎物证据拴绳128, 离营>128回营地(Q4)')
  assert.strictEqual(huntEmergencyPlan({ food: 6, pos: { x: -120, z: 77 }, camp, anchor: camp, searchIdx: 1 }).action,
    'search', '拴绳内紧急可搜')
  assert.strictEqual(huntEmergencyPlan({ food: 15, pos: { x: -120, z: 77 }, camp, anchor: camp, searchIdx: 8 }).action,
    'return_camp', '非紧急8段到上限回营地')
  assert.strictEqual(huntEmergencyPlan({ food: 12, pos: { x: -120, z: 77 }, camp, anchor: camp, searchIdx: 4 }).action,
    'return_camp', '饥饿12搜索4段上限回营地不远搜耗粮')
  assert.strictEqual(huntEmergencyPlan({ food: 13, hp: 8, pos: { x: -220, z: 77 }, camp, anchor: camp, searchIdx: 1 }).action,
    'return_camp', '血8饥饿13残血拴绳96回营地不八段扩圈漂移')
  assert.strictEqual(huntEmergencyPlan({ food: 13, hp: 8, pos: { x: -120, z: 77 }, camp, anchor: camp, searchIdx: 4 }).maxSegments,
    4, '残血搜索最多4段')
  assert.strictEqual(huntEmergencyPlan({ food: 10, hp: 8, knownPreySpot: true, pos: { x: -68, z: 198 }, camp: { x: -131, z: 77 }, anchor: { x: -68, z: 198 }, searchIdx: 0 }).action,
    'return_camp', '残血已知猎区不放宽拴绳, 离营地136格回营地不外搜')
  // 神游只在出生点周围: 白天早段石核心件零收获>=2扩圈256/12段向外搜, 饥饿低黄昏夜里收回
  const { huntExploreDecision } = _test
  const explore = huntExploreDecision({ food: 16, hp: 20, hasCoreKit: true, huntZeroStreak: 2, timeOfDay: 6000 })
  assert.strictEqual(explore.explore, true, '白天早段零收获扩圈探索')
  assert.strictEqual(explore.radius, 512, '白天血>15饥饿>10放宽512')
  assert.strictEqual(huntExploreDecision({ food: 16, hp: 14, hasCoreKit: true, huntZeroStreak: 2, timeOfDay: 6000 }).radius, 256, '血<=15保持256')
  assert.strictEqual(huntExploreDecision({ food: 16, hp: 20, hasCoreKit: true, huntZeroStreak: 2, isNight: true }).explore,
    false, '夜里不扩圈')
  assert.strictEqual(huntExploreDecision({ food: 10, hp: 20, hasCoreKit: true, huntZeroStreak: 3, timeOfDay: 6000 }).explore,
    true, '白天早段饥饿10零收获3换区256(10:30真机food>10门禁永不换区; 22:35黄昏死由daytime拦)')
  assert.strictEqual(huntExploreDecision({ food: 10, hp: 20, hasCoreKit: true, huntZeroStreak: 3, timeOfDay: 11000 }).explore,
    false, '黄昏饥饿10不扩圈保命(22:35扩圈死亡实证)')
  assert.strictEqual(huntExploreDecision({ food: 16, hp: 20, hasCoreKit: true, huntZeroStreak: 3, timeOfDay: 11000 }).explore,
    false, '黄昏不扩圈回营地')
  const explorePlan = huntEmergencyPlan({ food: 16, hp: 20, hasCoreKit: true, huntZeroStreak: 2, timeOfDay: 6000,
    pos: { x: -300, z: 77 }, camp, anchor: camp, searchIdx: 5 })
  assert.strictEqual(explorePlan.action, 'search', '扩圈后离营地200格仍可搜不被96拴绳拉回')
  assert.strictEqual(huntExploreDecision({ food: 20, hp: 20, hasCoreKit: true, huntZeroStreak: 0, knownPreySpot: true, timeOfDay: 2000 }).explore,
    true, '已知猎区打到猎后继续扩圈不被拴绳拉回无猎营地')
  assert.strictEqual(explorePlan.maxCampDist, 512)
  const outerPick = huntSearchPick(huntSearchCandidates(camp, explore.radii), { x: -120, z: 77 }, [], Date.now(),
    { camp, maxCampDist: 256, anchor: camp, maxAnchorDist: 256, explore: true })
  assert.ok(Math.hypot(outerPick.x - camp.x, outerPick.z - camp.z) >= 128, '探索选外圈未搜点不在出生点打转')
  const leashed = huntSearchPick(huntSearchCandidates({ x: -179, z: 119 }), { x: -179, z: 119 }, [], Date.now(),
    { camp, maxCampDist: 96, anchor: camp, maxAnchorDist: 96 })
  assert.ok(!leashed || Math.hypot(leashed.x - camp.x, leashed.z - camp.z) <= 96, '候选点不超营地拴绳')
  assert.strictEqual(movementsConfig({ hp: 18, food: 6 }).maxDropDown, 2, '低饥饿掉2格无摔伤')
  assert.strictEqual(movementsConfig({ hp: 15, food: 20 }).maxDropDown, 2, '血15掉2格无摔伤')
  assert.strictEqual(fallVerdict({ heightDiff: 4, hp: 18, food: 6, landing: 'stone' }).ok, false, '低饥饿4格不跳')
  assert.strictEqual(fallVerdict({ heightDiff: 3, hp: 10, food: 8, landing: 'stone' }).ok, false, '低血低饥饿3格也不主动下')
  assert.strictEqual(fallVerdict({ heightDiff: 2, hp: 10, food: 8, landing: 'stone' }).ok, true, '2格无摔伤可下')
  assert.strictEqual(fallVerdict({ heightDiff: 2, hp: 1, food: 12, landing: 'stone' }).ok, true, '血1零摔伤下落不查余量不钉死崖边(13:29真机)')
  // 4) 垃圾上限: leaf_litter全丢, dirt留32, 超量不捡
  const junk = junkExcess({ leaf_litter: 46, dirt: 17, cobblestone: 64 })
  assert.deepStrictEqual(junk, [{ name: 'leaf_litter', have: 46, keep: 0, excess: 46 }], 'leaf_litter46全超量, dirt17未超32不丢')
  assert.strictEqual(junkExcess({ dirt: 50 })[0].excess, 18, 'dirt50只留32丢18')
  assert.strictEqual(dropWorthPicking('leaf_litter', {}), false, 'leaf_litter不捡')
  assert.strictEqual(dropWorthPicking('dirt', { dirt: 32 }), false, 'dirt满32不捡')
  assert.strictEqual(dropWorthPicking('dirt', { dirt: 10 }), true, 'dirt未满可捡垫块')
  assert.strictEqual(dropWorthPicking('diamond', {}), true, '贵重物照捡')
  // 源码守卫: 兜底/拴绳/丢弃都接线, 不是只写纯函数
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('digStaircase(Math.floor(pos().y) - 9'), 'collect_stone楼梯下探接线')
  assert.ok(src.includes('huntEmergencyPlan({ food: bot.food'), 'hunt拴绳接线')
  assert.ok(src.includes('discardJunk(gen)'), '垃圾丢弃接线')
  assert.ok(src.includes('sprintKey()'), '直设疾跑走饥饿门禁')
  console.log('2026-12-17 11:39真机卡点修复 tests ok')
}
// 重生保命硬规则: 连死判定+夜里禁回营地
{
  const { deathStreakUpdate, respawnSafetyDecision, developPlan } = _test
  const t0 = 1000000
  const d1 = deathStreakUpdate(null, { x: -100, z: 80 }, t0)
  assert.strictEqual(d1.count, 1)
  const d2 = deathStreakUpdate(d1, { x: -104, z: 76 }, t0 + 60000)
  assert.strictEqual(d2.count, 2, '同区域5分钟连死计数')
  assert.ok(d2.campUnsafeUntil > t0 + 60000, '连死2次判定重生点不安全')
  assert.strictEqual(deathStreakUpdate(d1, { x: 500, z: 500 }, t0 + 60000).count, 1, '远处死亡不算连杀点')
  assert.strictEqual(respawnSafetyDecision({ campUnsafeUntil: d2.campUnsafeUntil, isNight: true, now: t0 + 70000 }).act, 'respawn_safe')
  assert.strictEqual(respawnSafetyDecision({ campUnsafeUntil: d2.campUnsafeUntil, isNight: false, hostileNear: false, now: t0 + 70000 }).act, 'none', '天亮无怪可谨慎发育')
  // 2026-12-21 03:45真机: 重生后血3白天怪0, justRespawned窗内respawn_safe原地等报ok零进展
  assert.strictEqual(respawnSafetyDecision({ justRespawned: true, hp: 3, isNight: false, hostileNear: false, hostileDist: 22 }).act, 'none', '白天无怪残血不锁respawn_safe原地等')
  assert.strictEqual(respawnSafetyDecision({ justRespawned: true, hp: 3, isNight: false, hostileNear: true, hostileDist: 8 }).act, 'respawn_safe', '白天怪近残血仍先远离')
  assert.strictEqual(respawnSafetyDecision({ justRespawned: true, hp: 3, isNight: true, hostileNear: false }).act, 'respawn_safe', '夜里残血仍先躲藏')
  // 2026-12-21 06:15真机: 满血空手怪11.4格esc=sword_then_flee漏接, 回箱撞怪群连死10次
  assert.strictEqual(respawnSafetyDecision({ justRespawned: true, hp: 20, isNight: false, hostileNear: true, hostileDist: 11.4, hasWeapon: false }).act, 'respawn_safe', '满血空手怪16格内先远离不回箱')
  assert.strictEqual(respawnSafetyDecision({ justRespawned: true, hp: 20, isNight: false, hostileNear: false, hostileDist: 20, hasWeapon: false }).act, 'none', '空手怪16格外正常砍树合剑')
  assert.strictEqual(deathStreakUpdate(d1, { x: -150, z: 80 }, t0 + 60000).count, 2, '逃着死相距50格仍算连杀区')
  assert.strictEqual(developPlan({ inventory: { bone: 2 }, hp: 3, food: 15, isNight: false, justRespawned: true, hostileNear: false, hostileDist: null }).action, 'collect_log', '白天无怪残血立刻砍树合木剑不原地等')
  const plan = developPlan({ inventory: {}, hp: 20, food: 20, isNight: true, hostileNear: true,
    campUnsafeUntil: d2.campUnsafeUntil, deathStreak: 2, now: t0 + 70000,
    chestItems: { dark_oak_log: 11 }, hasCamp: true, campDist: 5 })
  assert.strictEqual(plan.action, 'respawn_safe', '满血空手夜里怪近也不许取箱送死: ' + plan.action)
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('respawnGrace && hostile'), '反射重生保命接线')
  assert.ok(src.includes('连杀点是陷阱'), 'flee避开连杀点接线')
  assert.ok(src.includes('respawnGrace && hostile && (hostileDist < 8 || bot.health < 16 || isNight)'),
    '白天满血怪9格不触发重生保命逃跑打断主线')
  console.log('respawn-safe tests ok')
}
// 重生夜里没垫块挖洞不露天站等(2026-12-20空背包重生站等被僵尸打死)
{
  const { respawnShelterDecision } = _test
  assert.strictEqual(respawnShelterDecision({ isNight: true, pads: 0 }).act, 'burrow', '夜里没垫块挖洞封顶')
  assert.strictEqual(respawnShelterDecision({ isNight: true, pads: 3 }).act, 'pillar', '夜里有垫块垫高')
  assert.strictEqual(respawnShelterDecision({ isNight: true, pads: 0, alreadyBurrowed: true }).act, 'monitored_wait', '已挖洞监测等待')
  assert.strictEqual(respawnShelterDecision({ isNight: false, pads: 0 }).act, 'monitored_wait', '白天不挖洞')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('没垫块挖洞封顶') && src.includes('怪靠近/掉血打断'), 'respawn_safe挖洞+监测接线')
  console.log('respawn shelter ok')
}
// 床边箱位清格(2026-12-20熟食6固定槽位没空位连败改砍树循环)
{
  const { chestSpotCandidateOk, chestSpotClearableOk } = _test
  assert.strictEqual(chestSpotCandidateOk('poppy', 'grass_block'), true, '花算可替换空位')
  assert.strictEqual(chestSpotClearableOk('oak_leaves', 'dirt'), true, '树叶可清一格放箱')
  assert.strictEqual(chestSpotClearableOk('grass_block', 'dirt'), true, '草方块可清一格放箱')
  assert.strictEqual(chestSpotClearableOk('oak_log', 'dirt'), false, '原木不清')
  assert.strictEqual(chestSpotClearableOk('oak_planks', 'dirt'), false, '人造木板不清理')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('清一格') && src.includes("'store_food'].includes(plan.action)"), '清格放箱+store不改砍树接线')
  console.log('chest spot clear ok')
}
// 存箱锚点一致(离床远切本地安全箱, 槽位不许仍判远床未加载区块)
{
  const { chestStoreDecision } = _test
  const mem = { campBed: { x: 1000, y: 64, z: 1000 }, chests: [] }
  const local = { name: '安全箱', x: 10, y: 64, z: 10 }
  const d = chestStoreDecision(mem, 'food', local)
  assert.strictEqual(d.camp.x, 10, '槽位判定用调用方本地锚点')
  assert.ok(Math.abs(d.slot.x - 10) <= 2 && Math.abs(d.slot.z - 10) <= 2, '槽位在本地锚点旁')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('chestStoreDecision(loadMemory(), cat, camp0)'), 'store锚点一致接线')
  console.log('store anchor ok')
}
// 营地床识别/回营地睡觉: 营地存在不靠"建成"备注, 床坐标落盘后远了也认
{
  const { campPlaceOf, hasCampPlace, campBuiltOf, campColumnFlat, campBuiltDecision, campBedOf, recordCampBed, recordPlace, campClosureDecision, developPlan } = _test
  assert.strictEqual(campColumnFlat({ below: 'grass_block', at: 'air', above: 'air' }), true, '平整列')
  assert.strictEqual(campColumnFlat({ below: 'air', at: 'air', above: 'air' }), false, '悬空不平')
  assert.strictEqual(campColumnFlat({ below: 'dirt', at: 'dirt', above: 'air' }), false, '高一格不平')
  assert.strictEqual(campBuiltDecision({ flatColumns: 25, perimeter: 46, chestNear: true, bedOk: true }).built, true, '平整围墙床箱齐真建成')
  assert.strictEqual(campBuiltDecision({ flatColumns: 25, perimeter: 36, chestNear: true, bedOk: false }).built, false, '围墙缺床不假报建成')
  const mem = { places: [
    { name: '床/重生点', category: 'base', x: -129, z: 79, note: 'y=83; 床/重生点' },
    { name: '生存基地', category: 'survival_base', x: -131, y: 82, z: 77, note: '安全营地: 床/分类箱/火把/围墙, 夜里回来' }
  ] }
  assert.strictEqual(campPlaceOf(mem).x, -131, '床base不抢营地坐标')
  assert.strictEqual(hasCampPlace(mem), true, '营地标记存在就认营地, 不靠建成二字')
  assert.strictEqual(campPlaceOf({ ...mem, campAbandoned: true }), null, '业主废弃旧营地后不认营地')
  assert.strictEqual(campBedOf({ ...mem, campAbandoned: true, campBed: { x: 1, y: 64, z: 1 } }), null, '废弃后无记录时间的旧床不认')
  assert.strictEqual(campBedOf({ ...mem, campAbandoned: true, campBed: { x: 1, y: 64, z: 1, at: '2026-12-19T16:52:07.571Z' } }).source, 'campBed', '废弃后自有新床记录认账不重复做床')
  const abandonedMem = { campAbandoned: true, places: [{ name: '生存基地', category: 'survival_base', x: -131, y: 82, z: 77 }] }
  recordCampBed(abandonedMem, { x: 10, y: 64, z: 10 }, 'white_bed')
  assert.strictEqual(abandonedMem.campAbandoned, false, '新床立新营地清废弃标记')
  assert.strictEqual(campPlaceOf(abandonedMem).x, 10, '新营地在新床处旧营地不复活')
  assert.strictEqual(campBedOf(abandonedMem).x, 10, '新营地床审计认账')
  assert.strictEqual(campBuiltOf(mem), false, '未验收建成单独判定')
  assert.deepStrictEqual(campBedOf(mem), { x: -129, y: 83, z: 79, source: 'place' }, '旧床地点解析y并认营地床')
  const mem2 = { places: [{ name: '生存基地', category: 'survival_base', x: -131, y: 82, z: 77, note: '安全营地建成: 围墙/分类箱/床' }] }
  recordPlace(mem2, { name: '生存基地', category: 'survival_base', x: -131, y: 82, z: 77, note: '安全营地: 床/分类箱/火把/围墙, 夜里回来' })
  assert.strictEqual(campBuiltOf(mem2), true, '维护标记不冲掉建成验收')
  const bed = recordCampBed(mem2, { x: -128.4, y: 83, z: 75.2 }, 'white_bed')
  assert.strictEqual(bed.x, -128)
  assert.strictEqual(campBedOf(mem2).source, 'campBed', '营地床结构化落盘')
  assert.strictEqual(mem2.places.find(x => x.category === 'survival_base').bed.x, -128, '营地条目带床坐标')
  recordPlace(mem2, { name: '生存基地', category: 'survival_base', x: -131, y: 82, z: 77, note: '安全营地: 维护' })
  assert.strictEqual(campBedOf(mem2).x, -128, '维护标记不冲掉床坐标')
  const wildMem = { places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 70, z: 0 },
    { name: '床/重生点', category: 'bed', x: 500, y: 70, z: 500 }] }
  assert.strictEqual(campBedOf(wildMem), null, '远野床不冒充营地床')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 180, isNight: true, hp: 20, food: 20, y: 70, campBedKnown: true }).action,
    'camp', '夜里180格已知营地床回营地')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 240, isNight: true, hp: 20, food: 20, y: 70, campBedKnown: true }).action,
    'camp', '已知营地床黄昏256格内往营地赶')
  const nightPlan = developPlan({ hp: 20, food: 20, isNight: true, hasCamp: true, campDist: 180, campBedKnown: true,
    bedNear: false, sheepNear: true, y: 70, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } })
  assert.strictEqual(nightPlan.action, 'camp', '夜里已知营地床回营地(camp夜里先睡床), 不凑羊毛: ' + nightPlan.action + nightPlan.reason)
  const dayPlan = developPlan({ hp: 20, food: 20, isNight: false, hasCamp: true, campDist: 180, campBedKnown: true,
    bedNear: false, sheepNear: true, chestFood: 0, y: 70,
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, white_wool: 3, oak_planks: 3 } })
  assert.notStrictEqual(dayPlan.action, 'craft', '白天已知营地床不做第二张床')
  const atCampPlan = developPlan({ hp: 20, food: 20, isNight: true, hasCamp: true, campDist: 10, campBedKnown: false,
    bedNear: false, sheepNear: true, y: 70, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } })
  assert.strictEqual(atCampPlan.action, 'hide', '夜里在营地无床没羊毛垫高躲天亮保石套, 不修围墙送死(06:31真机夜死)')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('scanCampBed({ x: base.x, z: base.z })'), 'camp扫营地床接线')
  assert.ok(src.includes('knownBedSleepDecision') && src.includes('scanCampBed(campBedS)'), 'sleep按已知床本身距离直奔床边扫床接线')
  assert.ok(src.includes('hasCamp: hasCampPlace(loadMemory())'), 'develop营地存在接线')
  console.log('camp-bed tests ok')
}

{
  const { reflexInterruptDecision } = _test
  assert.strictEqual(reflexInterruptDecision({ currentName: 'camp', hp: 20, hostileDist: 9, hpDrop: 0 }).interrupt, false, '回营地怪未贴脸不打断')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'sleep', hp: 20, hostileDist: 3, hpDrop: 0 }).interrupt, true, '怪贴脸仍打断睡觉保命')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'camp', hp: 6, hostileDist: 9, hpDrop: 0 }).interrupt, true, '残血回营地仍反射保命')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', hp: 1, hostileDist: 999, hpDrop: 4 }).interrupt, false, '没怪摔落掉血不flee乱跑')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', hp: 10, hostileDist: 12, hpDrop: 4 }).interrupt, true, '远程怪打掉血仍反射')
  console.log('camp reflex tests ok')
}

// 庇护不被flee抢占(2026-12-21 02:40-02:44真机连死3次: 挖洞只下0-1层被flee双路打断封不了顶)
{
  const { shelterFleeGateDecision, reflexInterruptDecision } = _test
  assert.strictEqual(shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: 'respawn_safe', hostileDist: 8.6, creeperDist: null }).block, true, '僵尸8.6格挖洞庇护不被flee打断')
  assert.strictEqual(shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: 'hide', hostileDist: 14.3, creeperDist: 14.3 }).block, true, '垫高躲藏怪14格不被flee拽下柱')
  assert.strictEqual(shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: 'respawn_safe', hostileDist: 2.3 }).block, false, '怪贴脸2.3格挖洞来不及先逃')
  assert.strictEqual(shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: 'hide', hostileDist: 6.3, creeperDist: 6.3 }).block, false, '苦力怕6.3格<7先退引爆距离')
  assert.strictEqual(shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: 'hunt', hostileDist: 8.6 }).block, false, '非庇护计划flee正常抢占')
  assert.strictEqual(shelterFleeGateDecision({ currentName: 'develop', currentPlanAction: 'respawn_safe', hostileDist: 8.6, unknownHit: true }).block, false, '未知重打立刻逃')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'respawn_safe', hp: 4, hostileDist: 9.9, hpDrop: 0 }).interrupt, false, '残血庇护怪9.9格反射不打断挖洞')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'respawn_safe', hp: 4, hostileDist: 1.8, hpDrop: 3.7 }).interrupt, true, '庇护时怪贴脸掉血仍反射逃')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes("rejectResult(name, 'shelter-flee-gate'"), '主线flee派发庇护门禁接线')
  console.log('shelter flee gate tests ok')
}

// 紧急挖洞未封顶不报庇护成功(2026-12-21 05:17真机: 封顶被拒仍ok, 骷髅射进洞血20->2)
{
  const { burrowResultDecision } = _test
  assert.strictEqual(burrowResultDecision({ emergency: true, sealed: false, depth: 3 }).ok, false, '紧急挖洞未封顶报失败交垫高/逃跑')
  assert.strictEqual(burrowResultDecision({ emergency: true, sealed: true, depth: 3 }).ok, true, '紧急挖洞已封顶庇护成立')
  assert.strictEqual(burrowResultDecision({ emergency: false, sealed: false, depth: 3 }).ok, true, '非紧急地下发育未封顶仍算完成')
  assert.strictEqual(burrowResultDecision({ emergency: true, sealed: true, depth: 1 }).ok, false, '只下1层不报庇护')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('挖洞未封顶改垫高'), 'respawn_safe挖洞失败有垫块改垫高接线')
  console.log('burrow result tests ok')
}

// hunt记账+露头矿劫持(2026-12-21 03:08-03:09真机: 打猎2只误记零收获21轮; 煤劫持砍树悬崖摔血)
{
  const { huntZeroIncrementDecision, orePreemptDecision } = _test
  const hz = huntZeroIncrementDecision('采食储备 熟食0/4 打猎2只 采植物0次 熔炉前置未齐冷却60秒')
  assert.strictEqual(hz.increment, false, '打猎2只不记零收获')
  assert.strictEqual(hz.clear, true, '猎到猎物清零计数')
  assert.strictEqual(huntZeroIncrementDecision('采食储备 熟食0/4 打猎0只').increment, true, '真0只记一轮')
  assert.strictEqual(huntZeroIncrementDecision('残血撤退保命, 熟食0/4').increment, false, '撤退不记零收获')
  assert.strictEqual(huntZeroIncrementDecision('采食储备 熟食0/4 未实际搜猎(拴绳/段数/门禁秒停)').increment, false, '秒停未搜猎不记零收获(15:38有羊49轮)')
  assert.strictEqual(huntZeroIncrementDecision('hunt门禁未过, 熟食0/4').increment, false, '熟食0 alone不是零收获证据')
  assert.strictEqual(orePreemptDecision({ ore: 'coal_ore', rawFood: 2, cooked: 0, hp: 18 }).preempt, false, '生肉待烤煤不劫持')
  assert.strictEqual(orePreemptDecision({ ore: 'coal_ore', rawFood: 0, cooked: 2, hp: 14 }).preempt, false, '残血煤不绕挖')
  assert.strictEqual(orePreemptDecision({ ore: 'iron_ore', rawFood: 2, cooked: 0, hp: 18 }).preempt, true, '铁矿仍可优先')
  assert.strictEqual(orePreemptDecision({ ore: 'coal_ore', rawFood: 0, cooked: 2, hp: 20 }).preempt, true, '无生肉满血煤可挖')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('huntZeroIncrementDecision(r.detail'), 'hunt记账接线')
  assert.ok(src.includes('huntAttempted') && src.includes('e.position.distanceTo(pos()) <= 24 || relocateNow()'), '近猎绕拴绳+真搜才记账接线')
  assert.ok(src.includes('orePreemptDecision({ ore'), '露头矿门禁接线')
  console.log('hunt zero + ore preempt tests ok')
}

// 夜猎保命(2026-12-17 13:56饥饿9没石剑夜里远搜, 被骷髅/蜘蛛追死) + 远营地无床不横穿
{
  const { huntGateDecision, campClosureDecision, developPlan, campWoolHuntDecision, reserveWorkGateDecision, reflexResumeDecision } = _test
  assert.strictEqual(reserveWorkGateDecision({ hp: 6, food: 17, hostileDist: 15, work: 'collect' }).abort, true, '搜石残血怪近停作业')
  assert.strictEqual(reserveWorkGateDecision({ hp: 20, food: 20, hostileDist: 15, work: 'collect' }).abort, false, '满血怪远继续作业')
  assert.strictEqual(reflexResumeDecision({ resumeName: 'hunt', hp: 13, hostileDist: 17 }).resumeName, 'develop', 'flee后残血不恢复hunt')
  assert.strictEqual(reflexResumeDecision({ resumeName: 'hunt', hp: 20, hostileDist: 30 }).resumeName, 'hunt', '安全恢复hunt')
  assert.strictEqual(campWoolHuntDecision({ food: 14, hp: 17, cooked: 0, hasCoreKit: false }).allow, false, '没石套熟食0不为床远搜')
  assert.strictEqual(campWoolHuntDecision({ food: 18, hp: 20, cooked: 16, hasCoreKit: true }).allow, true, '石套储备够才凑床')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 20, hasWoodKit: true, isNight: true, preyNear: false }).allow,
    false, '夜里没核心件猎物不在手边不远猎')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 20, hasWoodKit: true, isNight: true, preyNear: true }).allow,
    true, '夜里猎物在手边可近猎')
  assert.strictEqual(huntGateDecision({ food: 6, hp: 20, hasWoodKit: true, isNight: true, preyNear: false }).allow,
    true, '饥饿紧急夜里也采食保命')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 20, hasCoreKit: true, isNight: true, preyNear: false }).allow,
    false, '夜里整体禁扩圈猎, 石套齐血满也不行(13:42清零)')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 13, hasWoodKit: true, huntZeroStreak: 1, preyNear: false }).allow,
    false, 'hunt零收获后没石核心件先挖石不空猎')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 13, hasWoodKit: true, huntZeroStreak: 1, preyNear: true }).allow,
    true, '猎物在手边零收获后仍近猎')
  // 2026-12-18 05:54真机: 石镐石剑圆石15原木4工作台木棍0木板0营地有熔炉,
  // 先合木板补木棍石斧石锹, 外部hunt不截胡; 猎物手边/饥饿紧急仍猎
  const stoneComplete = developPlan({ hp: 20, food: 9, furnaceNear: true, tableNear: true, chestFood: 1,
    thresholds: { huntFood: 17 }, huntZeroStreak: 4,
    inventory: { stone_pickaxe: 1, stone_sword: 1, wooden_pickaxe: 1, cobblestone: 15, dark_oak_log: 4, crafting_table: 1 } })
  assert.strictEqual(stoneComplete.action, 'craft', '材料齐先补石套不hunt: ' + stoneComplete.action + stoneComplete.reason)
  assert.strictEqual(stoneComplete.item, 'dark_oak_planks', '缺木棍木板先合木板')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 20, hasCoreKit: true, stoneKitCraftable: true }).allow,
    true, '有武器石套材料齐也先猎不补套截胡')
  assert.strictEqual(huntGateDecision({ food: 9, hp: 20, hasCoreKit: true, stoneKitCraftable: true, preyNear: true }).allow,
    true, '猎物手边仍先猎')
  assert.strictEqual(huntGateDecision({ food: 6, hp: 20, hasCoreKit: true, stoneKitCraftable: true }).allow,
    true, '饥饿紧急仍先采食')
  const chestEat = developPlan({ hp: 20, food: 12, hasCamp: true, campDist: 5, chestFood: 1, huntZeroStreak: 2,
    furnaceNear: true, tableNear: true, thresholds: { huntFood: 17 },
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, cobblestone: 16, crafting_table: 1 } })
  assert.strictEqual(chestEat.action, 'retrieve_food', 'hunt零收获回营地先取食物箱吃: ' + chestEat.chestBlocked + chestEat.reason)
  const nightPreserve = developPlan({ hp: 18, food: 11, isNight: true, hasCamp: true, campDist: 20, chestFood: 1,
    huntZeroStreak: 2, furnaceNear: true, tableNear: true, thresholds: { huntFood: 17 },
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, cobblestone: 16, crafting_table: 1 } })
  assert.strictEqual(nightPreserve.action, 'hide', '夜里零收获保石套垫高躲天亮: ' + nightPreserve.action + nightPreserve.reason)
  assert.strictEqual(huntGateDecision({ food: 11, hp: 18, hasCoreKit: true, isNight: true, nightHidePreserve: true }).allow,
    false, '外部夜猎不截胡保石套')
  const nightCamp = developPlan({ hp: 20, food: 20, isNight: true, hasCamp: true, campDist: 5, chestFood: 0,
    furnaceNear: true, tableNear: true, thresholds: { huntFood: 17 },
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, cobblestone: 16, cooked_chicken: 1, crafting_table: 1 } })
  assert.strictEqual(nightCamp.action, 'hide', '夜里营地无床垫高躲不修围墙送死: ' + nightCamp.action + nightCamp.reason)
  const zeroSouth = developPlan({ hp: 8, food: 11, isNight: false, hasCamp: true, campDist: 68, chestFood: 0,
    huntZeroStreak: 8, thresholds: { huntFood: 17 },
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, cobblestone: 16, crafting_table: 1, furnace: 1 } })
  assert.strictEqual(zeroSouth.action, 'camp', 'hunt零收获残血无家派camp回营地换区域(go_home无家必失败): ' + zeroSouth.action + zeroSouth.reason)
  assert.strictEqual(developPlan({ hp: 8, food: 11, hasCamp: true, hasHome: true, campDist: 68, huntZeroStreak: 8, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } }).action, 'go_home', '有家零收获仍go_home')
  assert.strictEqual(developPlan({ hp: 15, food: 10, hasCamp: true, campDist: 8, huntZeroStreak: 7, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, furnace: 1 } }).action, 'hunt', '已在营地零收获直接hunt换区不camp修围墙耗粮')
  const rottenPlan = developPlan({ hp: 8, food: 9, isNight: true, hasCamp: true, campDist: 60, chestFood: 0,
    thresholds: { huntFood: 17 },
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, rotten_flesh: 4, cobblestone: 14 } })
  assert.strictEqual(rottenPlan.action, 'eat', '残血熟食0腐肉应急吃: ' + rottenPlan.action + rottenPlan.reason)
  const nightWork = developPlan({ hp: 17, food: 10, isNight: true, preyNear: false, treeNear: true, y: 80,
    thresholds: { huntFood: 17 },
    inventory: { wooden_pickaxe: 1, wooden_sword: 1, dark_oak_log: 1, dark_oak_planks: 1, stick: 1, dirt: 2 } })
  assert.strictEqual(nightWork.action, 'hide', '夜里没猎物保命躲藏不远猎: ' + nightWork.action + nightWork.reason)
  const nightHide = developPlan({ hp: 10, food: 9, isNight: true, preyNear: false, y: 70,
    inventory: { wooden_pickaxe: 1, wooden_sword: 1, dark_oak_log: 10 } })
  assert.strictEqual(nightHide.action, 'hide', '夜里残血没石套先躲藏: ' + nightHide.action + nightHide.reason)
  const campNightWork = developPlan({ hp: 13, food: 10, isNight: true, preyNear: false, treeNear: true, y: 83,
    hasCamp: true, campDist: 2, campBedKnown: false, thresholds: { huntFood: 17 },
    inventory: { wooden_pickaxe: 1, wooden_sword: 1, stick: 1, dirt: 2 } })
  assert.strictEqual(campNightWork.action, 'hide', '夜里没猎物保命躲藏不回旧营地: ' + campNightWork.action + campNightWork.reason)
  assert.notStrictEqual(campNightWork.action, 'camp', '营地无床血够不反复扫床: ' + campNightWork.action + campNightWork.reason)
  const nightNearPrey = developPlan({ hp: 20, food: 9, isNight: true, preyNear: true, y: 70,
    inventory: { wooden_pickaxe: 1, wooden_sword: 1 } })
  assert.strictEqual(nightNearPrey.action, 'hunt', '夜里手边有猎物近猎烤肉')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 161, isNight: true, hp: 20, food: 20, y: 72, cooked: 0, campBedKnown: false }),
    null, '空背包夜里距无床营地161格不横穿')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 60, timeOfDay: 11500, hp: 19, food: 9, y: 70, cooked: 0, campBedKnown: false }).action,
    'camp', '黄昏60格仍回营地闭环')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('夜里没床垫高躲藏'), '夜躲接线')
  assert.ok(src.includes('怪还没拉开, 不恢复打猎改主线决策'), 'flee未拉开不恢复hunt接线')
  assert.ok(src.includes('campBed: campBedOf(loadMemory())'), '状态结构化营地床接线')
  console.log('night-hunt gate tests ok')
}

// Gemini方案补缺口: 任务状态锁/采集白名单/脚下禁挖/卡死看门狗
{
  const { taskStateOf, taskCooldownDecision, recordTaskOutcome, collectWhitelistDecision,
    stuckWatchdogDecision, digCheck } = _test
  assert.strictEqual(taskStateOf({}), 'IDLE')
  assert.strictEqual(taskStateOf({ currentName: 'develop' }), 'RUNNING')
  assert.strictEqual(taskStateOf({ currentName: 'develop', reflexBusy: true }), 'PAUSED', '反射接管=暂停待恢复')
  assert.strictEqual(taskStateOf({ cooldownUntil: 2000, now: 1000 }), 'COOLDOWN')
  const cds = {}
  recordTaskOutcome(cds, 'collect', { block: 'stone' }, false, 1000)
  assert.strictEqual(taskCooldownDecision(cds, 'collect', { block: 'stone' }, 2000).blocked, true, '同任务失败冷却不重复派')
  assert.strictEqual(taskCooldownDecision(cds, 'collect', { block: 'oak_log' }, 2000).blocked, false, '换目标不受冷却')
  assert.strictEqual(taskCooldownDecision(cds, 'collect', { block: 'stone', playerCommand: true }, 2000).blocked, false, '玩家指令不吃冷却')
  assert.strictEqual(taskCooldownDecision(cds, 'flee', {}, 2000).blocked, false, '保命豁免')
  recordTaskOutcome(cds, 'collect', { block: 'stone' }, false, 2000)
  assert.ok(cds['collect:{"block":"stone"}'].until >= 2000 + 30000, '连败冷却翻倍')
  recordTaskOutcome(cds, 'collect', { block: 'stone' }, true, 3000)
  assert.strictEqual(taskCooldownDecision(cds, 'collect', { block: 'stone' }, 3000).blocked, false, '成功清冷却')
  assert.strictEqual(collectWhitelistDecision('oak_log').ok, true)
  assert.strictEqual(collectWhitelistDecision('diamond_ore').ok, true)
  assert.strictEqual(collectWhitelistDecision('chest').ok, false, '箱子不拆')
  assert.strictEqual(collectWhitelistDecision('white_bed').ok, false, '床不拆')
  assert.strictEqual(collectWhitelistDecision('oak_planks').ok, false, '建筑木板不拆')
  assert.strictEqual(collectWhitelistDecision('bedrock').ok, false, '白名单外不挖')
  assert.strictEqual(digCheck({ purpose: 'collect', blockName: 'dirt', underFoot: true, visible: true, distance: 1 }).code,
    'under_foot', '脚下支撑不挖')
  assert.strictEqual(digCheck({ purpose: 'repair', blockName: 'crafting_table', underFoot: true, ownTemp: true, visible: true, distance: 1 }).ok,
    true, '自己临时物回收例外')
  assert.strictEqual(stuckWatchdogDecision({ stuckMs: 5000, wantsMove: true }).act, 'unstuck')
  assert.strictEqual(stuckWatchdogDecision({ stuckMs: 10000, wantsMove: true }).act, 'replan')
  assert.strictEqual(stuckWatchdogDecision({ stuckMs: 16000, wantsMove: true }).act, 'abandon')
  assert.strictEqual(stuckWatchdogDecision({ stuckMs: 16000, wantsMove: true, digging: true }).act, 'none', '挖方块开路不算卡死')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('[task-lock]'), '任务锁接线')
  assert.ok(src.includes('[watchdog]'), '看门狗接线')
  assert.ok(src.includes('本地反射立刻吃不走大模型等待'), '低饥饿反射接线')
  console.log('gemini-gap tests ok')
}

// 挖矿前查镐: 没镐/等级不够停下先做镐
{
  const { pickaxeGateDecision } = _test
  assert.strictEqual(pickaxeGateDecision([], 'stone').ok, false)
  assert.strictEqual(pickaxeGateDecision([], 'stone').craftItem, 'wooden_pickaxe', '没镐先做木镐')
  assert.strictEqual(pickaxeGateDecision(['wooden_pickaxe'], 'coal_ore').ok, true)
  assert.strictEqual(pickaxeGateDecision(['wooden_pickaxe'], 'iron_ore').craftItem, 'stone_pickaxe', '木镐挖铁不够先做石镐')
  assert.strictEqual(pickaxeGateDecision(['stone_pickaxe'], 'diamond_ore').craftItem, 'iron_pickaxe')
  assert.strictEqual(pickaxeGateDecision(['iron_pickaxe'], 'diamond_ore').ok, true)
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('ensurePickaxeBeforeMine(a.block, gen)'), 'collect挖石矿前查镐接线')
  assert.ok(src.includes('ensurePickaxeBeforeMine(ore, gen)'), 'mine挖矿前查镐接线')
  console.log('pickaxe-gate tests ok')
}

// DeepSeek harness评审落地: 盾顺序/HP8/骷髅24/备用套
{
  const { developPlan, rangedReflexDecision, depositPlan } = _test
  const kit = { stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1, furnace: 1, cooked_beef: 16 }
  assert.strictEqual(developPlan({ hp: 20, food: 20, hasCamp: true, campDist: 10, chestFood: 0, inventory: { ...kit, torch: 16, oak_planks: 14 } }).action, 'store_food', '熟食16留2存14进安全箱再挖铁做盾, 不全背身上')
  assert.strictEqual(developPlan({ hp: 20, food: 20, hasCamp: true, campDist: 10, inventory: { ...kit, cooked_beef: 2, iron_ingot: 1, oak_planks: 6 } }).item, 'shield', '1铁6木板做盾')
  // 铁锭在手只差木板: 不等熟食达标, 先砍原木凑木板合盾, 不落到hunt把盾后排
  assert.strictEqual(developPlan({ hp: 20, food: 19, hasCamp: true, campDist: 10, inventory: { stone_sword: 1, wooden_pickaxe: 1, iron_ingot: 3, oak_planks: 5, cobblestone: 9 } }).action, 'collect_log', '铁3木板5熟食0先砍原木凑盾')
  assert.strictEqual(developPlan({ hp: 20, food: 19, hasCamp: true, campDist: 10, inventory: { stone_sword: 1, wooden_pickaxe: 1, iron_ingot: 3, oak_planks: 5, oak_log: 1, cobblestone: 9 } }).item, 'oak_planks', '有原木先合木板凑6合盾')
  assert.strictEqual(developPlan({ hp: 10, food: 11, hasCamp: true, campDist: 10, inventory: { stone_sword: 1, wooden_pickaxe: 1, iron_ingot: 3, oak_planks: 5, cobblestone: 9 } }).action, 'collect_log', '残血10铁在手先凑盾不空猎')
  assert.strictEqual(developPlan({ hp: 10, food: 10, hasCamp: true, campDist: 10, inventory: { stone_sword: 1, wooden_pickaxe: 1, iron_ingot: 3, oak_planks: 5, birch_planks: 4, birch_log: 4, cobblestone: 9 } }).item, 'birch_planks', '混色木板总数9同种不够6, 先补同种木板不直接合盾失败')
  assert.strictEqual(developPlan({ hp: 5, food: 11, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hunt', 'HP<=8白天无怪有武器近猎采食, 正常玩家不hide饿死')
  assert.strictEqual(rangedReflexDecision({ name: 'skeleton', dist: 23, hp: 12 }).act, 'flee', '骷髅24格内残血撤掩体')
  assert.strictEqual(rangedReflexDecision({ name: 'skeleton', dist: 23, hp: 20, hpDrop: 1 }).act, 'flee', '被射中一次撤换场')
  assert.deepStrictEqual(depositPlan([{ name: 'stone_pickaxe', count: 2 }, { name: 'stone_sword', count: 1 }]).map(i => i.name + 'x' + i.count), ['stone_pickaxex1'], '备用石镐存箱随身留1')
  console.log('deepseek-harness tests ok')
}
{
  const { sleepWaitDecision, developPlan } = _test
  assert.strictEqual(sleepWaitDecision({ othersOnline: true, timeOfDay: 14000, elapsedMs: 60000 }).done, true, '有玩家60秒未跳夜起床夜班')
  assert.strictEqual(sleepWaitDecision({ othersOnline: true, timeOfDay: 14000, elapsedMs: 30000 }).done, false)
  assert.strictEqual(sleepWaitDecision({ othersOnline: false, timeOfDay: 1000, elapsedMs: 5000 }).skipped, true, '真跳夜才算skipped')
  const ns = developPlan({ hp: 20, food: 20, isNight: true, playersOnline: true, sleepCooldown: true, hasCamp: true, campDist: 10, inventory: { cooked_beef: 2, stone_pickaxe: 1, stone_sword: 1 }, campBedKnown: true, bedNear: true })
  assert.notStrictEqual(ns.action, 'sleep', '玩家在线试睡冷却期不反复睡觉, 夜班保命')
  console.log('sleep-players tests ok')
}
{
  const { nightShelterDecision } = _test
  assert.strictEqual(nightShelterDecision({ pads: 0, hostileDist: 20 }).act, 'collect_pads', '夜里没垫块先挖土不站地面')
  assert.strictEqual(nightShelterDecision({ pads: 3, hostileDist: 20 }).act, 'pillar')
  assert.strictEqual(nightShelterDecision({ pads: 0, hostileDist: 4 }).act, 'flee', '怪贴脸先逃')
  assert.strictEqual(nightShelterDecision({ pads: 11, hostileDist: 20, drops: [8,8,8,8] }).act, 'stay_high', '已在柱顶不再垫高')
  assert.strictEqual(nightShelterDecision({ pads: 11, hostileDist: 20, drops: [9,9,9,9] }).act, 'stay_high', '高于营地不再垫')
  assert.strictEqual(nightShelterDecision({ pads: 11, hostileDist: 20, drops: [1,1,1,1] }).act, 'pillar', '夜里地面需垫高')
  assert.strictEqual(nightShelterDecision({ pads: 11, hostileDist: 20, drops: [8,8,8,8], inWater: true }).act, 'move_shore', '水里hide先上岸不垫高被氧气打断空转')
  assert.strictEqual(nightShelterDecision({ pads: 11, hostileDist: 20, headInWater: true }).act, 'move_shore', '头没水先上岸')
  assert.strictEqual(nightShelterDecision({ pads: 11, hostileDist: 4, inWater: true }).act, 'flee', '怪贴脸仍先逃')
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('await moveToShore(gen)'), '氧气换气成功后先上岸再恢复, 不回水里循环')
  assert.ok(src.includes("rejectResult(name, 'oxygen-lock:' + name, `任务锁定: 氧气保命没做完"), '上岸途中普通技能锁定不打断goto')
  assert.ok(src.includes("impl.collect({ block: 'dirt'"), 'night-hide挖土垫高接线')
  // 2026-12-20 13:08真机回归: collect_pads不带purpose被collect无目的门禁全拦, 垫块0就地躲藏死亡84
  assert.ok(src.includes("block: 'grass_block', count: shelterDec.need + 2, purpose: 'pillar'"), 'night-hide先挖地表草方块凑垫块且带purpose过门禁')
  assert.ok(src.includes("purpose: 'pillar' }, gen) } catch {}"), 'night-hide补挖dirt带purpose过门禁')
  assert.ok(src.includes("grass_block|rooted_dirt)$/.test(a.block || '') && !a.purpose"), 'grass_block带垫块用途放行, 无目的仍拦')
  assert.ok(src.includes('nightNow && dist > 8'), '夜里远掉落不回捡')
  const { huntWaterSegmentDecision } = _test
  assert.strictEqual(huntWaterSegmentDecision({ waterAheadDist: 8, hp: 4, food: 8 }).act, 'stop_segment', '残血段前有水停段换向不下水')
  assert.strictEqual(huntWaterSegmentDecision({ waterAheadDist: null, hp: 4, food: 8 }).act, 'walk', '段前无水正常走')
  assert.strictEqual(huntWaterSegmentDecision({ inWater: true, hp: 20, food: 20 }).act, 'move_shore', '已在水里先上岸')
  assert.strictEqual(huntWaterSegmentDecision({ waterAheadDist: 8, hp: 18, food: 5 }).act, 'walk', '饥饿紧急血够允许趟水找食')
  assert.strictEqual(huntWaterSegmentDecision({ waterAheadDist: 8, hp: 10, food: 5 }).act, 'stop_segment', '饥饿紧急残血也不下水')
  assert.ok(src.includes('huntWaterSegmentDecision({ waterAheadDist'), 'hunt步行段前避水采样接线')
  // 2026-12-20 19:28真机回归: 回营水面停段interrupted不计数紧循环11915行堵保活断线
  const { huntReturnCampDecision } = _test
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 0, bestCampDist: 120, campDist: 120 }).act, 'detour', '回营水面停段第1次无进展换方向绕行')
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 1, bestCampDist: 120, campDist: 119 }).act, 'detour', '绕行横移离营未变近第2次仍无进展')
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 2, bestCampDist: 119, campDist: 119 }).act, 'circuit_break', '连续3次无进展熔断交develop取食不紧循环')
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 2, bestCampDist: 119, campDist: 90 }).act, 'continue', '离营真变近清零继续回营')
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 2, bestCampDist: 40, campDist: 20 }).act, 'arrived', '到营24格内交develop取箱')
  // 2026-12-21 04:18真机回归: 首步best未记拿走完距离自比必判无进展+纯横移绕行离营40->46
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 0, bestCampDist: null, startCampDist: 70, campDist: 40 }).act, 'continue', '回营首步真走近按出发距离验收不误判无进展')
  assert.strictEqual(huntReturnCampDecision({ stuckStreak: 0, bestCampDist: null, startCampDist: 70, campDist: 69 }).act, 'detour', '回营首步没走近仍换方向绕行')
  const { huntReturnDetourTarget, combatWeaponReady, armedHeldItem } = _test
  assert.strictEqual(armedHeldItem('iron_shovel'), true, '铁铲算持械怪武器拉20格不按普通怪12格')
  assert.strictEqual(armedHeldItem('iron_pickaxe'), true, '铁镐算持械')
  assert.strictEqual(armedHeldItem('dirt'), false, '泥土不算持械')
  const dt = huntReturnDetourTarget({ x: 0, z: 0 }, { x: 100, z: 0 }, 1)
  assert.ok(Math.hypot(100 - dt.x, dt.z) < 100, '斜绕目标离营比出发点近, 不纯横移越绕越远')
  assert.strictEqual(combatWeaponReady(['wooden_sword']), true, '木剑算战斗武器与hunt门禁同口径不乒乓flee')
  assert.strictEqual(combatWeaponReady(['wooden_pickaxe', 'stick']), false, '木镐木棍不算战斗武器')
  assert.ok(src.includes('combatWeaponReady(bot.inventory.items()'), 'fight武器口径接线')
  assert.ok(src.includes('startCampDist, campDist'), '回营判定传出发距离接线')
  assert.ok(src.includes('async function returnCampStep'), '回营熔断步进接线')
  assert.ok(src.includes('回营无进展换方向斜绕'), '回营换方向绕行避水接线')
  assert.ok(src.includes('interrupted水面停段也计数'), '水面停段interrupted也计数不永远到不了熔断线')
  assert.ok(src.includes('本轮循环60次熔断'), 'hunt循环上限熔断接线')
  assert.ok(!src.includes('if (!go.ok && !go.interrupted) campFails++'), '旧campFails不计interrupted死循环已删')
  assert.ok(src.includes('搜索途中进水停段'), 'hunt途中进水停段接线')
  assert.ok(src.includes('水里四侧无实心不误判柱顶descend回水里'), 'hunt水里先真上岸不descend循环')
  assert.ok(src.includes("wd.act === 'move_shore'"), 'walkSearch已在水里真游上岸不只停段')
  assert.ok(src.includes('inWaterDev'), 'develop水里先上岸不误判柱顶')
  assert.ok(src.includes('岸选贴水面低岸'), '上岸选贴水面低岸不选高崖')
  assert.ok(src.includes('belowBlkDev'), '半身在水脚下水+氧气不满也判水里上岸')
  assert.ok(src.includes('精确踩上岸块中心失败换岸'), '上岸精确踩岸块中心不距岸0.8停水里溺水')
  assert.ok(src.includes('shores.slice(0, 6)'), '上岸失败换候选岸不同一岸死重试')
  // 2026-12-21隔离业主亲眼: 上岸dry=true记sleep成功, 下一轮隔水118格回床又跳下水卡住乱动
  const { waterReentryDecision, gotoWaterStuckDecision, mojibakeChatDecision, cleanChatText } = _test
  assert.strictEqual(waterReentryDecision({ sinceShoreMs: 1000, targetDist: 118, waterOnRoute: true }).act, 'local_shelter', '刚上岸隔水远床不立刻回头下水')
  assert.strictEqual(waterReentryDecision({ sinceShoreMs: 1000, targetDist: 20, waterOnRoute: true }).act, 'go', '近目标正常走不误禁')
  assert.strictEqual(waterReentryDecision({ sinceShoreMs: 1000, targetDist: 118, waterOnRoute: false }).act, 'go', '路线无水正常回营')
  assert.strictEqual(waterReentryDecision({ sinceShoreMs: 400000, targetDist: 118, waterOnRoute: true }).act, 'go', '上岸冷却过后正常过河')
  assert.strictEqual(gotoWaterStuckDecision({ inWater: true, stuckMs: 4000 }).act, 'shore_abort', '水里卡住上岸熔断不乱跳脱困')
  assert.strictEqual(gotoWaterStuckDecision({ inWater: true, waterMs: 60000, progress: 2 }).act, 'shore_abort', '水里久游无进展上岸熔断')
  assert.strictEqual(gotoWaterStuckDecision({ inWater: true, stuckMs: 1000, waterMs: 5000, progress: 5 }).act, 'continue', '水里有进展继续游')
  assert.strictEqual(gotoWaterStuckDecision({ inWater: true, stuckMs: 9000, shoreGoto: true }).act, 'continue', '上岸寻路本身不递归熔断')
  assert.ok(src.includes('原计划${plan.action}未执行'), 'develop上岸不记原计划成功防回水乒乓')
  assert.ok(src.includes('waterReentryDecision({ sinceShoreMs'), 'sleep隔水远床上岸冷却接线')
  assert.ok(src.includes('shoreGoto: true'), 'moveToShore寻路防递归熔断接线')
  assert.strictEqual(mojibakeChatDecision('鏉ヤ簡灏辨梺瑙傝窡鎴戯紝鐪嬫垜鑷繁鍙戣偛').ok, false, 'UTF8/GBK乱码聊天拦下')
  assert.strictEqual(mojibakeChatDecision('来了就旁观跟我，看我自己发育').ok, true, '正常中文不误伤')
  assert.strictEqual(cleanChatText('鏉ヤ簡灏辨梺瑙傝窡鎴戯紝鐪嬫垜鑷繁鍙戣偛'), '', '乱码聊天不发出去')
  const { shoreShelterDecision } = _test
  assert.strictEqual(shoreShelterDecision({ belowWater: true }).act, 'move_shore', '脚下水不挖洞先上岸')
  assert.strictEqual(shoreShelterDecision({ adjacentWater: 2 }).act, 'move_inland', '邻格贴水不岸边挖Z字楼梯')
  assert.strictEqual(shoreShelterDecision({}).act, 'shelter', '干地不贴水可庇护')
  // 上岸认连通陆地: 悬空单块面积1排除, 真陆地连通>=12通过, 自己垫的块排除
  const landSet = new Set(); for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) landSet.add(`${x},64,${z}`)
  landSet.add('20,64,20')
  const standable = (x, y, z) => landSet.has(`${x},${y},${z}`)
  assert.strictEqual(_test.landComponentSize({ x: 20, y: 64, z: 20 }, standable), 1, '悬空单块连通面积1')
  assert.ok(_test.landComponentSize({ x: 2, y: 64, z: 2 }, standable) >= 12, '真陆地连通面积够')
  assert.strictEqual(_test.shoreLandDecision({ landSize: 1 }).ok, false, '悬空单块不算岸')
  assert.strictEqual(_test.shoreLandDecision({ landSize: 25 }).ok, true, '连通陆地算岸')
  assert.strictEqual(_test.shoreLandDecision({ landSize: 25, ownScaffold: true }).ok, false, '自己垫的块不算岸')
  assert.ok(src.includes('未到干地不垫高不挖洞'), 'night-hide上岸认脚下干不认goto容差')
  assert.ok(src.includes('仍在水里不垫高不挖洞'), '水里垫高门禁接线')
  const { hideShelteredDecision } = _test
  assert.strictEqual(hideShelteredDecision({ markAgeMs: 1000, markDist: 2, sealedAbove: true }).sheltered, true, '封顶头顶3格认已庇护不重复挖洞发呆')
  assert.strictEqual(hideShelteredDecision({ markAgeMs: 1000, markDist: 2 }).sheltered, false, '无封顶不误认庇护')
  assert.strictEqual(nightShelterDecision({ sheltered: true, burrowSheltered: true, hp: 20, food: 18, campDist: 118, hostileDist: null }).act, 'light_work', '封顶洞里轻活不发呆')
  console.log('night-shelter tests ok')
}
{
  const { dangerSpotRecord, dangerSpotNear, dangerArmedDecision, huntSearchPick, huntSearchCandidates, huntPreySpotPick, skillFallbackDecision } = _test
  const now = Date.now()
  let spots = dangerSpotRecord([], { x: 100, z: 100, kind: 'skeleton' }, now)
  spots = dangerSpotRecord(spots, { x: 110, z: 105, kind: 'creeper' }, now)
  assert.strictEqual(spots.length, 1, '32格内危险点合并')
  assert.strictEqual(spots[0].count, 2)
  assert.strictEqual(dangerSpotNear(spots, 120, 100, 48, now), true, '48格内危险')
  assert.strictEqual(dangerSpotNear(spots, 300, 100, 48, now), false)
  assert.strictEqual(dangerSpotNear(spots, 110, 105, 48, now + 5400001), false, '90分钟过期失效')
  assert.strictEqual(dangerArmedDecision({ name: 'player', heldItemName: 'stone_sword', dist: 0 }), false, '自己/玩家拿剑不记危险区(05:04连走8轮死亡135)')
  assert.strictEqual(dangerArmedDecision({ name: 'zombie', heldItemName: 'iron_sword', dist: 10 }), true, '持械僵尸仍记危险区')
  assert.strictEqual(dangerArmedDecision({ name: 'pig', heldItemName: 'stone_sword', dist: 2 }), false, '非敌对怪不记危险区')
  assert.deepStrictEqual(dangerSpotRecord([{ x: 0, z: 0, kind: 'player', at: now }], { x: 5, z: 5, kind: 'player' }, now), [], 'player危险点不记且旧污染点清掉')
  assert.strictEqual(dangerSpotNear([{ x: 0, z: 0, kind: 'player', at: now }], 0, 0, 24, now), false, '旧player危险点不触发leave_danger')
  const cands = huntSearchCandidates({ x: 0, z: 0 }, [24])
  const pick = huntSearchPick(cands, { x: 0, z: 0 }, [], now, { dangerSpots: [{ x: 24, z: 0, at: now }] })
  assert.ok(!pick || Math.hypot(pick.x - 24, pick.z) >= 48 || pick.x < 0, '搜索点排除危险区')
  assert.strictEqual(huntPreySpotPick([{ x: 100, z: 0, count: 5, at: now }], { x: 0, z: 0 }, null, [], now,
    { dangerSpots: [{ x: 100, z: 0, at: now }] }), null, '猎区在危险点旁不回')
  assert.strictEqual(huntPreySpotPick([{ x: 100, z: 0, count: 5, at: now }], { x: 0, z: 0 }, null, [{ x: 95, z: 0, at: now }], now), null, '远程怪守猎区标记已搜后不回同一目击点')
  assert.strictEqual(huntPreySpotPick([{ x: 100, z: 0, count: 5, at: now }], { x: 0, z: 0 }, null, [{ x: 65, z: 0, at: now }], now), null, '04:57标记距目击点35格也排除守猎区不回头')
  assert.strictEqual(skillFallbackDecision('collect_stone', 1), null, '连败1次不换法')
  assert.strictEqual(skillFallbackDecision('collect_stone', 2).action, 'hunt')
  assert.strictEqual(skillFallbackDecision('craft', 2).action, 'collect_log')
  assert.strictEqual(skillFallbackDecision('mine', 3).action, 'collect_stone')
  assert.strictEqual(skillFallbackDecision('smelt', 2).action, 'collect_log')
  assert.strictEqual(skillFallbackDecision('camp', 2).action, 'hide')
  assert.strictEqual(skillFallbackDecision('hunt', 5), null, '表外技能不乱换')
  console.log('danger-fallback tests ok')
}
// 乱搭清理: 记账/只拆账上/孤柱识别/不拆玩家建筑
{
  const T = require('./skills')._test
  assert.strictEqual(T.scaffoldRecordDecision({ name: 'dirt', kind: 'pillar' }).record, true)
  assert.strictEqual(T.scaffoldRecordDecision({ name: 'cobblestone', kind: 'camp' }).record, false, '营地永久不记账')
  assert.strictEqual(T.scaffoldRecordDecision({ name: 'chest', kind: 'temp' }).record, false)
  const now = Date.now()
  const entries = [{ x: 1, y: 64, z: 1, name: 'dirt', at: now - 20 * 60000 },
    { x: 100, y: 64, z: 100, name: 'dirt', at: now - 20 * 60000 },
    { x: 2, y: 65, z: 2, name: 'dirt', at: now }]
  const dec = T.scaffoldCleanupDecision(entries, { center: { x: 0, z: 0 }, radius: 24, now })
  assert.strictEqual(dec.list.length, 1, '只清半径内过期账上块')
  assert.strictEqual(T.scaffoldHeuristicDecision({ column: ['dirt', 'dirt', 'dirt'], adjacentStructure: 0 }).clean, true)
  assert.strictEqual(T.scaffoldHeuristicDecision({ column: ['oak_planks', 'glass'], adjacentStructure: 3 }).clean, false, '玩家建筑不拆')
  assert.strictEqual(T.scaffoldHeuristicDecision({ column: ['dirt', 'dirt'], inCampStructure: true }).clean, false)
  assert.strictEqual(T.scaffoldHeuristicDecision({ column: ['dark_oak_log', 'dark_oak_log'], adjacentStructure: 0 }).clean, false, '天然树干不当孤柱')
  assert.strictEqual(T.reflexCooldownDecision({ sinceMs: 3000, hpDrop: 0, hostileDist: 1.9 }).blocked, false, '贴脸无视冷却')
  assert.strictEqual(T.reflexCooldownDecision({ sinceMs: 3000, hpDrop: 4, hostileDist: 9 }).blocked, false, '掉血无视冷却')
  assert.strictEqual(T.reflexCooldownDecision({ sinceMs: 3000, hpDrop: 0, hostileDist: 9 }).blocked, true)
  assert.strictEqual(T.huntHostileGateDecision({ hp: 17, hostileDist: 5, hasWeapon: true, hostileCount: 1, rangedPresent: true }).action, 'flee', '有远程怪不打近战')
  assert.strictEqual(T.huntHostileGateDecision({ hp: 18, hostileName: 'creeper', hostileDist: 15.6, hasWeapon: true, hostileCount: 1 }).action, 'flee', '苦力怕15.6格满血有剑也不回头打猎贴身打')
  assert.strictEqual(T.huntHostileGateDecision({ hp: 18, hostileName: 'creeper', hostileDist: 8, hasWeapon: true, hostileCount: 1 }).action, 'flee', '苦力怕8格停猎撤退不派fight引爆')
  assert.strictEqual(T.huntHostileGateDecision({ hp: 18, hostileName: 'creeper', hostileDist: 17, hasWeapon: true, hostileCount: 1 }).abort, false, '苦力怕17格外可猎')
  assert.strictEqual(T.huntHostileGateDecision({ hp: 18, hostileName: 'zombie', hostileDist: 8, hasWeapon: true, hostileCount: 1 }).action, 'fight', '单个僵尸满血有剑照常打')
  assert.strictEqual(T.hideShelteredDecision({ belowSolid: false, headAboveSolid: true, markAgeMs: 60000, markDist: 2 }).sheltered, true, '封顶地洞标记新鲜算已庇护不报hide失败')
  assert.strictEqual(T.hideShelteredDecision({ belowSolid: true, headAboveSolid: false, markAgeMs: null, markDist: null }).sheltered, true, '柱顶算已庇护')
  assert.strictEqual(T.hideShelteredDecision({ belowSolid: false, headAboveSolid: false, markAgeMs: 60000, markDist: 2 }).sheltered, false, '掉下柱头顶敞开旧标记不假装庇护')
  assert.strictEqual(T.hideShelteredDecision({ belowSolid: false, headAboveSolid: true, markAgeMs: 700000, markDist: 2 }).sheltered, false, '标记过期不算庇护')
  assert.strictEqual(T.hideShelteredDecision({ belowSolid: false, headAboveSolid: true, markAgeMs: 60000, markDist: 30 }).sheltered, false, '标记远处不算庇护')
  assert.strictEqual(T.huntChaseAbortDecision({ hp: 7, preyDist: 3, hostileDist: 20 }).abort, false, '残血猎物贴身怪20格打完近猎')
  assert.strictEqual(T.huntChaseAbortDecision({ hp: 7, preyDist: 3, hostileDist: 10 }).abort, true, '怪进12放弃')
  assert.strictEqual(T.huntChaseAbortDecision({ hp: 7, preyDist: 20, hostileDist: 20 }).abort, true, '猎物还远残血放弃')
  assert.strictEqual(T.huntChaseAbortDecision({ hp: 7, preyDist: 3, hostileDist: 20, rangedPresent: true }).abort, true, '远程怪零容忍')
  assert.strictEqual(T.huntGateDecision({ isNight: true, food: 14, hp: 20, hasCoreKit: true, preyNear: false }).allow, false, '夜里血满有石套也禁扩圈猎')
  assert.strictEqual(T.nightShelterDecision({ pads: 0, drops: [8,0,0,0] }).act, 'collect_pads', '山坡单侧落差不判柱顶')
  assert.strictEqual(T.nightShelterDecision({ pads: 0, drops: [4,4,4,4] }).act, 'stay_high', '四侧悬空真柱顶')
  console.log('scaffold cleanup ok')
}
// 矿道规整+真下探+露头矿全挖回填
{
  const T = require('./skills')._test
  assert.strictEqual(T.mineDepthDecision({ y: 64, targetY: 16 }).act, 'staircase')
  assert.strictEqual(T.mineDepthDecision({ y: 16, targetY: 16 }).act, 'fishbone')
  assert.strictEqual(T.mineRegularDecision({ branchSpacing: 3, torchSpacing: 6, mainHeight: 2, mainWidth: 1, deadEndBackfilled: true, oreWallBackfilled: true }).ok, true)
  assert.strictEqual(T.mineRegularDecision({ branchSpacing: 5, torchSpacing: 7, mainHeight: 3, mainWidth: 2 }).ok, false)
  assert.strictEqual(T.veinDigDecision({ ore: 'iron_ore', pickTier: 2, exposed: true }).dig, true)
  assert.strictEqual(T.veinDigDecision({ ore: 'diamond_ore', pickTier: 2, exposed: true }).dig, false, '石镐不挖钻石')
  assert.strictEqual(T.veinDigDecision({ ore: 'iron_ore', pickTier: 2 }).dig, false, '隔墙不挖')
  console.log('mine regular/depth ok')
}
// 口语语料: 事件带一句/保命不玩梗/不辱骂玩家
{
  const T = require('./skills')._test
  for (const ev of ['surprise', 'death', 'hit', 'good_find', 'praise']) assert.ok(T.slangLine(ev, 1, { hp: 20 }), ev)
  assert.strictEqual(T.slangLine('death', 1, { hp: 4 }), null, '保命不玩梗')
  assert.strictEqual(T.slangLine('hit', 1, { serious: true }), null)
  const all = Object.values(T.SLANG_LINES).flat().join(' ')
  for (const w of ['我操', '我靠', '牛逼', '牛逼克拉斯', '神了', '他妈的', '666']) assert.ok(all.includes(w), '口语语料缺词: ' + w)
  assert.ok(!/你他妈|他妈的你/.test(all), '日常口语只自嘲吐槽怪, 不主动辱骂玩家')
  // 玩家先骂才回骂: 没骂/吐槽怪不回, 先骂才回, 保命不回, 20秒冷却防刷屏
  assert.strictEqual(T.playerInsultDecision('你好, 一起挖矿吗', { hp: 20 }).reply, null, '玩家没骂绝不主动骂')
  assert.strictEqual(T.playerInsultDecision('他妈的这怪真烦', { hp: 20 }).reply, null, '吐槽怪不算骂机器人')
  assert.ok(T.playerInsultDecision('你他妈傻逼', { hp: 20, seed: 1 }).reply, '玩家先骂允许回骂')
  assert.strictEqual(T.playerInsultDecision('傻逼', { hp: 4 }).reply, null, '保命不回骂')
  assert.strictEqual(T.playerInsultDecision('傻逼', { hp: 20, now: 100000, lastReplyAt: 95000 }).reply, null, '回骂冷却6秒防刷屏')
  assert.ok(T.playerInsultDecision('傻子', { hp: 20, now: 100000, lastReplyAt: 92000, seed: 1 }).reply, '冷却6秒后傻子能回骂')
  // 骂+问合并一句: 先答在干嘛再回骂, 不报坐标; 冷却内只答不骂; 骂+其他问题不抢答
  const merged = T.mergedInsultAnswerDecision('你他妈的在干嘛呢', { hp: 20, food: 20, action: 'hunt', seed: 0 })
  assert.ok(merged.reply.startsWith('我在打猎找吃的'), '先答问题: ' + merged.reply)
  assert.ok(/你他妈先骂的/.test(merged.reply) && merged.insultIncluded, '合并回骂一句')
  assert.ok(!/\d+\s*,\s*\d+\s*,\s*\d+|位置|听过玩家/.test(merged.reply), '不报坐标')
  const cooled = T.mergedInsultAnswerDecision('你他妈的在干嘛呢', { hp: 20, food: 20, action: 'hunt', now: 100000, lastReplyAt: 95000 })
  assert.strictEqual(cooled.reply, '我在打猎找吃的', '冷却内只答不回骂不连发')
  assert.strictEqual(cooled.insultIncluded, false)
  const stMerged = T.mergedInsultAnswerDecision('傻逼你状态怎么样', { hp: 18, food: 15, action: 'mine', seed: 1 })
  assert.ok(stMerged.reply.startsWith('我血量18饥饿15, 正在挖矿'), '状态语义对应: ' + stMerged.reply)
  assert.ok(!/\d+\s*,\s*\d+\s*,\s*\d+/.test(stMerged.reply), '状态不报坐标')
  assert.strictEqual(T.mergedInsultAnswerDecision('傻逼你为什么挖矿?', { hp: 20 }).suppress, true, '骂+其他问题不单独回骂')
  assert.strictEqual(T.mergedInsultAnswerDecision('在干嘛呢', { hp: 20, action: 'hunt' }).reply, null, '没骂不走回骂通道')
  // 词库扩充: 傻子/蠢货/废物/垃圾变体谐音都识别, 没骂/吐槽物/自嘲不误判
  for (const w of ['傻子', '你个傻子', '二傻子', '傻 子', '傻瓜', '傻叉', '沙比', '傻B', 'sb', 's b', '蠢货', '蠢猪', '笨蛋', '废柴', '饭桶', '你个垃圾', '你真垃圾', '垃圾玩意', '人渣', '没脑子', '智障', '王八蛋', '草泥马', '二瘤子', '瘤子', '超你妈', '二愣子', '憨批']) assert.ok(T.playerInsultDecision(w, { hp: 20, seed: 1 }).reply, '应识别骂人: ' + w)
  for (const w of ['沙子给我一点', '这装备真垃圾', '垃圾桶在哪', '废物利用一下', '我真是个傻子', '他妈的这怪真烦', '你好一起挖矿吗']) assert.strictEqual(T.playerInsultDecision(w, { hp: 20 }).reply, null, '不误判: ' + w)
  const shaziMerged = T.mergedInsultAnswerDecision('傻子你在干嘛', { hp: 20, food: 20, action: 'hunt', seed: 0 })
  assert.ok(shaziMerged.reply.startsWith('我在打猎找吃的') && shaziMerged.insultIncluded, '傻子+问合并一句: ' + shaziMerged.reply)
  // 语料真被调用不是摆设: 死亡/被打/好东西三处调用点在源码里
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  for (const ev of ['death', 'hit', 'good_find']) assert.ok(src.includes(`slangLine('${ev}'`), '语料调用点缺失: ' + ev)
  console.log('slang ok')
}
// 两格高差不搭桥
{
  const T = require('./skills')._test
  assert.strictEqual(T.bridgeDecision({ heightDiff: 2 }).act, 'walk_down')
  assert.strictEqual(T.bridgeDecision({ heightDiff: 1 }).act, 'walk_down')
  assert.strictEqual(T.bridgeDecision({ heightDiff: 5, landing: 'lava' }).act, 'bridge')
  assert.strictEqual(T.bridgeDecision({ heightDiff: 5, hasDetour: true }).act, 'detour')
  const mv = T.movementsConfig({ hp: 14, food: 18 })
  assert.strictEqual(mv.maxDropDown, 2); assert.strictEqual(mv.placeCost, 100); assert.strictEqual(mv.allow1by1towers, false)
  const mvEsc = T.movementsConfig({ hp: 8, food: 6, escapeDrop: true }); assert.strictEqual(mvEsc.placeCost, 2, '脱困放行垫块上陡坡'); assert.strictEqual(mvEsc.allow1by1towers, true)
  assert.strictEqual(T.developPlan({ hp: 8, food: 6, ranged24: true, huntZeroStreak: 9, hasCamp: true, campDist: 8, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } }).action, 'flee', '骷髅守猎场先换场不hunt-camp来回跳')
  // 04:44守猎区打转: 血14.5饥饿9零收获4白天远程怪守猎区 -> flee换区(旧门禁血<=12不触发)
  assert.strictEqual(T.developPlan({ hp: 14.5, food: 9, ranged24: true, huntZeroStreak: 4, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, furnace: 1 } }).action, 'flee', '守猎区打转白天血14.5也撤换区')
  // 2026-12-21 04:08真机: 血2.8饥饿10怪0零收获>=3, hp<=4误触发守猎场flee原地站稳死循环
  assert.notStrictEqual(T.developPlan({ hp: 2.8, food: 10, ranged24: false, hostileNear: false, huntZeroStreak: 5, inventory: { stick: 3, bone: 2, wooden_sword: 1, white_wool: 1 } }).action, 'flee', '残血无远程怪不派守猎场flee原地站稳')
  assert.strictEqual(T.developPlan({ hp: 2.8, food: 10, ranged24: true, huntZeroStreak: 5, inventory: { stick: 3, bone: 2, wooden_sword: 1, white_wool: 1 } }).action, 'flee', '残血真有远程怪守猎场仍flee换区')
  assert.notStrictEqual(T.developPlan({ hp: 14.5, food: 9, ranged24: true, huntZeroStreak: 4, isNight: true, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, furnace: 1 } }).action, 'flee', '夜里守猎区不放宽flee换区保命')
  const guarded = T.huntExploreDecision({ food: 9, hp: 14.5, hasCoreKit: true, huntZeroStreak: 4, ranged24: true, timeOfDay: 2000 })
  assert.strictEqual(guarded.explore, true, '守猎区零收获>=3饥饿9白天定向换区')
  assert.strictEqual(guarded.radius, 256, '守猎区换区只256不放512')
  assert.strictEqual(T.huntExploreDecision({ food: 9, hp: 14.5, hasCoreKit: true, huntZeroStreak: 4, ranged24: true, isNight: true }).explore, false, '夜里守猎区不扩圈')
  assert.strictEqual(T.huntExploreDecision({ food: 6, hp: 14.5, hasCoreKit: true, huntZeroStreak: 4, ranged24: true, timeOfDay: 2000 }).explore, false, '饥饿<7守猎区也不扩圈')
  // 05:04下一刀: 撤退记危险区后零收获>=2白天排除目击点+强制换方向
  assert.strictEqual(T.dangerActiveDecision({ timeOfDay: 2000, huntZeroStreak: 2 }), true, '零收获>=2白天危险区也拦截')
  assert.strictEqual(T.dangerActiveDecision({ timeOfDay: 2000, huntZeroStreak: 1 }), false, '零收获<2白天放行')
  assert.strictEqual(T.huntPreySpotPick([{ x: 100, z: 0, count: 5, at: Date.now() }], { x: 0, z: 0 }, null, [], Date.now(), { dangerSpots: [{ x: 140, z: 0, at: Date.now() }], dangerActive: false, huntZeroStreak: 2 }), null, '零收获>=2白天排除危险区48格内目击点')
  assert.ok(T.huntPreySpotPick([{ x: 100, z: 0, count: 5, at: Date.now() }], { x: 0, z: 0 }, null, [], Date.now(), { dangerSpots: [{ x: 140, z: 0, at: Date.now() }], dangerActive: false, huntZeroStreak: 1 }), '零收获<2白天仍可回猎区')
  const forced = T.huntExploreDecision({ food: 8, hp: 15, hasCoreKit: true, huntZeroStreak: 2, dangerGuarded: true, timeOfDay: 2000 })
  assert.strictEqual(forced.explore, true, '危险区守目击点零收获2强制换方向')
  assert.strictEqual(forced.radius, 256, '强制换方向只256')
  assert.strictEqual(T.huntExploreDecision({ food: 8, hp: 15, hasCoreKit: true, huntZeroStreak: 2, dangerGuarded: true, isNight: true }).explore, false, '夜里不强制扩圈')
  const src2 = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src2.includes('recordRangedDanger(rs[0])') && src2.includes('recordRangedDanger(rangedNow[0])'), 'hunt撤退三处记危险区接线')
  // 2026-12-21 01:27真机: 骷髅23格反复撤退streak永远第1轮, >=2排除/换方向从不触发
  assert.ok(src2.includes('__bbRangedRetreatStreakAt') && src2.includes('远程怪撤退记零收获第'), '远程怪撤退记持久零收获计数(60秒节流)')
  assert.ok(src2.includes('let huntZeroStreak = huntZeroStreakNow()'), 'develop本地计数接续持久计数不清零')
  assert.ok(src2.includes('远程怪撤退已在recordRangedDanger记持久计数'), 'develop不重复记远程怪撤退')
  console.log('bridge decision ok')
}
// 潜行白名单
{
  const T = require('./skills')._test
  assert.strictEqual(T.sneakDecision({ reason: 'bridge' }).sneak, true)
  assert.strictEqual(T.sneakDecision({ reason: 'cover' }).sneak, true)
  assert.strictEqual(T.sneakDecision({ reason: 'place_block' }).sneak, false)
  assert.strictEqual(T.sneakDecision({}).sneak, false)
  console.log('sneak whitelist ok')
}
// 夜里不站桩
{
  const T = require('./skills')._test
  assert.strictEqual(T.nightActivityDecision({ isNight: true, campBedKnown: true, campDist: 40 }).act, 'camp_sleep')
  assert.strictEqual(T.nightActivityDecision({ isNight: true, rawFood: 3 }).act, 'burrow')
  assert.strictEqual(T.nightActivityDecision({ isNight: true, stuckMs: 40000 }).act, 'unstuck')
  assert.notStrictEqual(T.nightActivityDecision({ isNight: true, hp: 4 }).act, 'idle')
  console.log('night activity ok')
}
// 地形卡换大方向(2026-12-20悬崖水边搜索连卡/猎物够不着)
{
  const T = require('./skills')._test
  const cands = T.huntSearchCandidates({ x: 0, z: 0 }, [24, 96])
  const avoid = [{ x: 24, z: 0 }]
  const p1 = T.huntSearchPick(cands, { x: 0, z: 0 }, [], Date.now(), { terrainFails: 1, avoid })
  assert.ok(Math.hypot(p1.x - 24, p1.z) < 64, '地形失败<2不强制避开')
  const p2 = T.huntSearchPick(cands, { x: 0, z: 0 }, [], Date.now(), { terrainFails: 2, avoid })
  assert.ok(Math.hypot(p2.x - 24, p2.z) >= 64, '地形失败>=2候选离失败点>=64换大方向')
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  assert.ok(src.includes('terrainFails++') && src.includes('avoid: terrainAvoid'), '地形失败计数接线')
  console.log('terrain avoid ok')
}
// 极残远程怪在场不近猎(2026-12-20血15被打到1仍派hunt)
{
  const T = require('./skills')._test
  const inv = { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, furnace: 1, cobblestone: 20 }
  assert.notStrictEqual(T.developPlan({ hp: 1, food: 13, preyNear: true, ranged24: true, inventory: inv }).action, 'hunt', '血1远程怪24格内不hunt')
  assert.notStrictEqual(T.developPlan({ hp: 1, food: 13, preyNear: false, inventory: inv }).action, 'hunt', '血1猎物不在手边不远猎')
  console.log('low hp hunt gate ok')
}
// 2026-12-21 00:28真机回归: 合炉连败/回营熔断反复/床口径不一致
{
  const T = require('./skills')._test
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  // 合炉前置: 缺圆石先挖石, 圆石够缺台木先砍原木, 齐了才smelt, 有炉直接烤
  assert.strictEqual(T.furnacePrereqDecision({ inventory: { stone_pickaxe: 1, cobblestone: 3, chicken: 1 } }).action, 'collect_stone', '圆石3/8先挖石不派smelt连败')
  assert.strictEqual(T.furnacePrereqDecision({ inventory: { stone_pickaxe: 1, cobblestone: 8, chicken: 1 } }).action, 'collect_log', '圆石够没台没木先砍原木做台')
  assert.strictEqual(T.furnacePrereqDecision({ inventory: { cobblestone: 8, oak_log: 1 } }).ready, true, '圆石8+原木做台前置齐')
  assert.strictEqual(T.furnacePrereqDecision({ inventory: { furnace: 1 } }).ready, true, '背包有熔炉直接烤')
  assert.strictEqual(T.furnacePrereqDecision({ inventory: {}, furnaceNear: true }).ready, true, '附近有炉直接烤')
  assert.ok(src.includes('熔炉前置补两轮仍缺, 冷却60秒不派smelt连败'), 'cookRaw前置补不齐冷却接线')
  // 回营熔断迁营: 白天远+熔断迁, 夜里/近/未熔断不迁
  assert.strictEqual(T.campUnreachableRelocateDecision({ campUnreachable: true, campDist: 180, isNight: false }).relocate, true, '回营熔断离营180白天迁营立新床')
  assert.strictEqual(T.campUnreachableRelocateDecision({ campUnreachable: true, campDist: 180, isNight: true }).relocate, false, '夜里不迁营先躲藏')
  assert.strictEqual(T.campUnreachableRelocateDecision({ campUnreachable: true, campDist: 40 }).relocate, false, '离营近只冷却不迁')
  assert.strictEqual(T.campUnreachableRelocateDecision({ campUnreachable: false, campDist: 180 }).relocate, false, '未熔断不强制迁')
  assert.ok(src.includes('回营熔断落campUnreachable10分钟'), 'returnCampStep熔断落campUnreachable接线')
  assert.ok(src.includes('const campPos = storeAnchorOf(memCamp)'), 'hunt回营锚点优先床不回旧营地中心')
  // 床口径: 已知床按床距走, 远了报床远不报没床, 无已知床才凑羊毛
  assert.strictEqual(T.knownBedSleepDecision({ campBedKnown: true, bedDist: 180 }).act, 'go_known_bed', '已知床180格直奔床边不报没床')
  assert.strictEqual(T.knownBedSleepDecision({ campBedKnown: true, bedDist: 400 }).act, 'known_bed_far', '已知床400格报床远不报没床')
  assert.strictEqual(T.knownBedSleepDecision({ campBedKnown: false }).act, 'no_known_bed', '无已知床凑羊毛')
  assert.ok(src.includes('到已知床边实查无床实块, 清过期campBed记忆'), '到床边实查无床才清记忆接线')
  console.log('furnace prereq + camp unreachable relocate + known bed ok')
}
// 2026-12-21 00:45死亡110回归: 极残夜取远箱+sleep走不到反复派
{
  const T = require('./skills')._test
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  assert.strictEqual(T.lowHpChestFoodDecision({ chestFoodDist: 80, isNight: true }).retrieve, false, '极残夜里箱食80格不取远箱')
  assert.strictEqual(T.lowHpChestFoodDecision({ chestFoodDist: 16, isNight: true }).retrieve, true, '极残夜里箱食16格取')
  assert.strictEqual(T.lowHpChestFoodDecision({ chestFoodDist: 50, isNight: false }).retrieve, true, '极残白天箱食50格取')
  assert.ok(src.includes('sleep失败冷却5分钟改躲藏'), 'sleep失败冷却接线')
  assert.ok(src.includes('不反复派sleep走不到空转'), 'sleep冷却改躲藏接线')
  console.log('low hp chest food + sleep fail cooldown ok')
}
// 2026-12-21 01:06真机回归: 饥饿12只有生羊肉, 吃食反射反复打断挖石合熔炉
{
  const T = require('./skills')._test
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  assert.strictEqual(T.eatReflexDecision({ hp: 20, food: 12, eatFood: 12, inventory: { mutton: 1, cobblestone: 3 } }).eat, false, '饥饿12只有生羊肉不反射打断挖石合炉')
  assert.strictEqual(T.eatReflexDecision({ hp: 15, food: 17, eatFood: 12, inventory: { mutton: 1 } }).eat, false, '残血只有生肉不反射eat空转')
  assert.strictEqual(T.eatReflexDecision({ hp: 20, food: 12, eatFood: 12, inventory: { cooked_mutton: 1 } }).eat, true, '饥饿12有熟食反射吃')
  assert.strictEqual(T.eatReflexDecision({ hp: 20, food: 12, eatFood: 12, inventory: { carrot: 1 } }).eat, true, '饥饿12有胡萝卜反射吃')
  assert.strictEqual(T.eatReflexDecision({ hp: 20, food: 6, eatFood: 12, inventory: { mutton: 1 } }).eat, true, '饥饿6饿极应急吃生肉')
  assert.strictEqual(T.eatReflexDecision({ hp: 20, food: 14, eatFood: 12, inventory: { cooked_beef: 2 } }).eat, false, '满血饥饿14不浪费常备熟食不打断')
  assert.ok(src.includes('只有生肉不触发: eat拒吃生肉'), '反射接线eatReflexDecision')
  console.log('eat reflex raw meat ok')
}
// 2026-12-21 02:25死亡116回归: 垫高1/3失败地面露天等60秒苦力怕摸近炸死; 02:27重生旧伤害打断respawn_safe
{
  const T = require('./skills')._test
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  assert.strictEqual(T.burrowShelterDecision({ pillarFailStreak: 1 }).act, 'burrow', '垫高失败1次立刻挖洞不露天等')
  assert.strictEqual(T.burrowShelterDecision({ pillarFailStreak: 0 }).act, 'pillar', '没失败先垫高')
  assert.strictEqual(T.burrowShelterDecision({ pillarFailStreak: 1, hostileDist: 4 }).act, 'flee', '怪贴脸先逃不挖洞')
  assert.strictEqual(T.burrowShelterDecision({ pillarFailStreak: 1, groundName: 'water' }).act, 'move', '脚下水不挖洞')
  assert.strictEqual(T.reflexHitFreshDecision({ hitAt: 1000, lastDeathAt: 2000, now: 2500 }).fresh, false, '重生前旧伤害不触发反射')
  assert.strictEqual(T.reflexHitFreshDecision({ hitAt: 3000, lastDeathAt: 2000, now: 3500 }).fresh, true, '重生后新伤害触发反射')
  assert.strictEqual(T.reflexHitFreshDecision({ hitAt: 3000, lastDeathAt: 0, now: 8000 }).fresh, false, '伤害过4秒窗不触发')
  assert.ok(src.includes("impl.burrow({ emergency: true }"), '垫高失败紧急挖洞带emergency过无肉门禁接线')
  assert.ok(src.includes('未垫高未挖洞露天等不报hide成功'), '未庇护hide不报成功接线')
  assert.ok(src.includes('reflexHitFreshDecision({ hitAt: lastAttacker.at, lastDeathAt'), '反射旧伤害接线')
  console.log('night hide pillar fail burrow + stale hit reflex ok')
}
// 2026-12-21 06:44-06:49真机回归: 扩圈离营258格段数到上限走回空箱旧营再外出乒乓耗粮
{
  const T = require('./skills')._test
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  const camp = { x: 0, z: 0 }
  assert.strictEqual(T.huntRelocateDecision({ chestFood: 0, campDist: 258, hp: 16, food: 9, isNight: false }).relocate, true, '白天远离空箱旧营就地迁搜')
  assert.strictEqual(T.huntRelocateDecision({ chestFood: 2, campDist: 258, hp: 16, food: 9 }).relocate, false, '箱里有粮照旧回营取食')
  assert.strictEqual(T.huntRelocateDecision({ chestFood: 0, campDist: 258, hp: 16, food: 9, isNight: true }).relocate, false, '夜里不就地迁搜照旧回营/躲藏')
  assert.strictEqual(T.huntRelocateDecision({ chestFood: 0, campDist: 258, hp: 10, food: 9 }).relocate, false, '残血不就地迁搜')
  assert.strictEqual(T.huntRelocateDecision({ chestFood: 0, campDist: 258, hp: 16, food: 6 }).relocate, false, '饥饿<7不就地迁搜')
  assert.strictEqual(T.huntRelocateDecision({ chestFood: 0, campDist: 80, hp: 16, food: 9 }).relocate, false, '离营<=96不迁搜按拴绳')
  assert.strictEqual(T.huntRelocateDecision({ campDist: 258, hp: 16, food: 9 }).relocate, false, '箱粮未知不假设空箱')
  // 段数到上限: 空箱远营 stop_search 就地交主线, 有粮 return_camp
  assert.strictEqual(T.huntEmergencyPlan({ food: 9, hp: 16, chestFood: 0, pos: { x: 258, z: 0 }, camp, anchor: { x: 258, z: 0 }, searchIdx: 12, hasCoreKit: true, huntZeroStreak: 5, dangerGuarded: true, timeOfDay: 6000 }).action, 'stop_search', '段数到上限不走回空箱旧营')
  assert.strictEqual(T.huntEmergencyPlan({ food: 9, hp: 16, chestFood: 3, pos: { x: 258, z: 0 }, camp, anchor: { x: 258, z: 0 }, searchIdx: 12, hasCoreKit: true, huntZeroStreak: 5, dangerGuarded: true, timeOfDay: 6000 }).action, 'return_camp', '箱里有粮段数到上限回营取食')
  // 离营超拴绳但就地迁搜: 锚点内仍可搜, 不被旧营拴绳拉回
  const far = T.huntEmergencyPlan({ food: 9, hp: 16, chestFood: 0, pos: { x: 258, z: 0 }, camp, anchor: { x: 258, z: 0 }, searchIdx: 0 })
  assert.strictEqual(far.action, 'search', '远离空箱旧营锚点内继续搜')
  assert.strictEqual(far.relocate, true, 'plan带relocate供选点/猎物门禁')
  assert.ok(src.includes('chestFood: campChestFoodOf(loadMemory(), pos()).chestFood'), 'hunt plan接线箱粮口径')
  assert.ok(src.includes('就地迁搜时猎物不因离旧营远被拴绳挡掉'), '猎物门禁接线relocateNow')
  assert.ok(src.includes('旧营空箱就地交主线换新锚'), '选点搜完不回空箱接线')
  console.log('hunt relocate empty camp ok')
}
// DeepSeek 2026-12-21五条: 双证/单一箱/仲裁/主锚/拴绳256/flying日志
{
  const T = require('./skills')._test
  assert.strictEqual(T.retrieveFoodProofDecision({ beforeInv:{}, afterInv:{cooked_beef:2}, foodBefore:10, foodAfter:18 }).ok, true, '双证齐')
  assert.strictEqual(T.retrieveFoodProofDecision({ beforeInv:{}, afterInv:{cooked_beef:2}, foodBefore:10, foodAfter:10 }).ok, false, '饥饿未涨不算')
  const mem={campBed:{x:0,y:64,z:0,at:'x'},chests:[{x:10,y:64,z:0,owner:'bot',items:{cooked_beef:3}},{x:200,y:64,z:0,owner:'bot',items:{cooked_mutton:9}}]}
  assert.strictEqual(T.bedsideChestList(mem).cooked,3,'单一清单只床边64')
  assert.strictEqual(T.safetyArbiterDecision({hp:10,food:15,meleeDist:2,rangedDist:18,rangedNear:true}).act,'flee','仲裁近战贴脸不躲掩体')
  assert.strictEqual(T.safetyArbiterDecision({hp:20,food:20}).act,null,'无威胁不派保命')
  assert.strictEqual(T.mainAnchorDecision(mem,{chestFood64:0,distFromMain:200,preyEvidence:true}).migrate,true,'迁锚三齐')
  assert.strictEqual(T.mainAnchorDecision(mem,{chestFood64:0,distFromMain:200,preyEvidence:false}).migrate,false,'无猎物证据不迁')
  assert.strictEqual(T.huntLeashDecision({hp:20,food:15}).leash,256,'拴绳256')
  assert.strictEqual(T.huntLeashDecision({hp:20,food:15,isNight:true}).leash,96,'夜里收紧')
  assert.ok(T.flyingKickLogDecision({reason:'flying',lastSkill:'hunt',syncScan:'crop:wheat'}).line.includes('lastSkill=hunt'),'flying记最后技能扫描')
  console.log('deepseek five 20261221 ok')
}

// 2026-12-21 10:23-10:45真机回归: hunt自然猎零收获后砍树耗粮 + flee/camp卡>=4分钟血20饥饿9->8
{
  const T = require('./skills')._test
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  // 换区: 零收获2轮+远程怪守营+饥饿9白天血20 -> 定向换区256(原需3轮不换区)
  const ex = T.huntExploreDecision({ food: 9, hp: 20, hasWeapon: true, hasCoreKit: true, huntZeroStreak: 2, ranged24: true, timeOfDay: 6000 })
  assert.strictEqual(ex.explore, true, '零收获2轮远程守营饥饿9白天换区256')
  assert.strictEqual(ex.radius, 256, '守营换区只256不放512')
  assert.strictEqual(T.huntExploreDecision({ food: 9, hp: 20, hasCoreKit: true, huntZeroStreak: 2, ranged24: true, isNight: true }).explore, false, '夜里守营不换区保命')
  assert.strictEqual(T.huntExploreDecision({ food: 6, hp: 20, hasCoreKit: true, huntZeroStreak: 2, ranged24: true, timeOfDay: 6000 }).explore, false, '饥饿<7不换区')
  assert.strictEqual(T.huntExploreDecision({ food: 9, hp: 20, hasCoreKit: true, huntZeroStreak: 1, ranged24: true, timeOfDay: 6000 }).explore, false, '零收获1轮不换区')
  assert.strictEqual(T.huntExploreDecision({ food: 9, hp: 20, hasCoreKit: true, huntZeroStreak: 2, timeOfDay: 6000 }).explore, true, '自然零收获2轮无远程怪饥饿9白天也换区(不越饿越不换)')
  assert.strictEqual(T.huntExploreDecision({ food: 9, hp: 10, hasCoreKit: true, huntZeroStreak: 2, timeOfDay: 6000 }).explore, false, '血<=12不换区保命')
  // hunt熔断: 原木<16饥饿9有武器也换方向打猎不砍树耗粮; 夜里仍砍树
  assert.strictEqual(T.zeroCooldownReplacement({ action: 'hunt' }, { oak_log: 5, stone_sword: 1 }, false, { food: 9, hp: 20 }).action, 'hunt', 'hunt熔断原木5饥饿9改打猎换方向不砍树')
  assert.strictEqual(T.zeroCooldownReplacement({ action: 'hunt' }, { oak_log: 5, stone_sword: 1 }, true, { food: 9, hp: 20 }).action, 'collect_log', '夜里hunt熔断仍砍树不夜猎')
  // flee无进展熔断: 连败2血20近战不贴脸 -> relocate64+营地冷却; 残血/贴脸保命继续逃
  const rel = T.fleeNoProgressDecision({ streak: 2, hp: 20, meleeDist: 999 })
  assert.strictEqual(rel.act, 'relocate', 'flee连败2血20熔断脱离判定')
  assert.strictEqual(rel.legDist, 64, '熔断加长撤离段64')
  assert.strictEqual(rel.suppressCamp, true, '熔断营地冷却换区不回营乒乓')
  assert.strictEqual(T.fleeNoProgressDecision({ streak: 1, hp: 20, meleeDist: 999 }).act, 'continue', '连败1不熔断')
  assert.strictEqual(T.fleeNoProgressDecision({ streak: 3, hp: 10, meleeDist: 999 }).act, 'continue', '残血连败保命继续逃不熔断放行')
  assert.strictEqual(T.fleeNoProgressDecision({ streak: 3, hp: 20, meleeDist: 3 }).act, 'continue', '近战贴脸保命继续逃')
  assert.strictEqual(T.fleeNoProgressDecision({ streak: 3, hp: 20, meleeDist: 999, creeperClose: true }).act, 'continue', '苦力怕贴脸保命继续逃')
  // 接线: 掩体阶段门控/朝家偏置远程禁用/熔断脱离判定/回营不清零收获/存量熟食不清零
  assert.ok(src.includes('coverHideDecision({ hp: bot.health, food: bot.food, nearestMeleeDist: nearestMeleeDist() }).hide) { // 2026-12-21 10:40'), '血够不进掩体阶段白等接线')
  assert.ok(src.includes('!rangedEnts.length && homeF.hasHome'), '远程怪在场flee不朝被守营地跑接线')
  assert.ok(src.includes('flee无进展熔断脱离判定') && src.includes('__bbCampFailUntil = Date.now() + 600000'), 'flee熔断脱离+营地冷却接线')
  assert.ok(src.includes('回营不是食物证据只清营地冷却'), '回营成功不清hunt零收获接线')
  assert.ok(src.includes('cooked > cookedStart'), '存量熟食不清零收获接线')
  console.log('hunt zero relocate + flee no-progress circuit 20261221-1045 ok')
}
