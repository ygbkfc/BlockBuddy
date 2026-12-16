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
  assert.deepStrictEqual(plan.map(p => [p.name, p.count]), [['oak_log', 16], ['torch', 4]])
  const mem0 = { lessons: ['别丢'] }
  _test.recordChestInMemory(mem0, { x: 1, y: 64, z: 2 }, { oak_log: 16 }, null)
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
    const memory = { places: [], lessons: ['保命第一'] }
    let saves = 0
    const skills = skillsLib.attach(bot, {
      log: () => {},
      getMemory: () => memory,
      saveMemory: m => { saves++; assert.strictEqual(m, memory) }
    })
    const r = await skills.run('store', { allMaterials: true })
    assert(r.ok, r.detail)
    assert.strictEqual(memory.chests.length, 2) // 分类: 木材建筑箱 + 杂物箱(火把)
    assert.strictEqual(memory.chests.find(c => c.category === 'wood').items.oak_log, 16)
    assert.strictEqual(memory.chests.find(c => c.category === 'misc').items.torch, 4)
    assert(memory.chests[0].updatedAt)
    assert(memory.places.some(p2 => p2.name === '木材建筑箱'))
    assert(memory.places.some(p2 => p2.note.includes('oak_logx16')))
    assert.strictEqual(memory.lessons[0], '保命第一')
    assert(saves >= 1)
    const inv = invMap(bot)
    assert.strictEqual(inv.wooden_axe, 1); assert.strictEqual(inv.bread, 3)
    assert(!inv.oak_planks); // 两只分类箱子+工作台用掉木板 assert.strictEqual(inv.oak_log, 4); assert.strictEqual(inv.torch, 16)
    assert.strictEqual(skills.state().chests.find(c => c.category === 'wood').items.oak_log, 16)
    console.log('ok store 合成放置存入写记忆:', r.detail)

    bot.entity.position = new Vec3(30, 64, 30) // 走远了再按记忆找回去取
    const r2 = await skills.run('retrieve', { item: 'oak_log', count: 10 })
    assert(r2.ok, r2.detail)
    assert.strictEqual(invMap(bot).oak_log, 14)
    assert.strictEqual(memory.chests[0].items.oak_log, 6)
    assert(memory.places[0].note.includes('oak_logx6'), memory.places[0].note)
    console.log('ok retrieve 查记忆取物更新记忆:', r2.detail)

    const r3 = await skills.run('retrieve', { item: 'diamond', count: 1 })
    assert(!r3.ok && r3.detail.includes('记忆里没有'), r3.detail)
    console.log('ok retrieve 记忆没有就报告:', r3.detail)
  }

  // store 缺材料明确报错, 不乱放箱子
  {
    const { bot } = makeBot([[9, 'iron_ingot', 5]])
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => ({}), saveMemory: () => {} })
    const r = await skills.run('store', { allMaterials: true })
    assert(!r.ok && r.detail.includes('材料不够') && r.detail.includes('12 木板'), r.detail)
    console.log('ok store 缺材料报错:', r.detail)
  }

  // organize 背包满自动触发 store 存材料
  {
    const spec = [[9, 'wooden_pickaxe', 1]]
    for (let s = 10; s < 45; s++) spec.push([s, 'material_' + s, 10])
    const { bot } = makeBot(spec, { '2,64,0': 'chest' })
    const memory = { chests: [{ x: 2, y: 64, z: 0, items: {}, updatedAt: null, note: '临时储物箱' }], places: [] }
    const skills = skillsLib.attach(bot, { log: () => {}, getMemory: () => memory, saveMemory: () => {} })
    const r = await skills.run('organize', {})
    assert(r.ok, r.detail)
    assert(r.detail.includes('背包满自动存材料'), r.detail)
    assert.deepStrictEqual(invMap(bot), { wooden_pickaxe: 1 })
    assert.strictEqual(Object.keys(memory.chests[0].items).length, 35)
    console.log('ok organize 满包自动 store')
  }

  // 无回调时读写 memory.json 并保留其他字段
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-chest-'))
    const file = path.join(dir, 'memory.json')
    fs.writeFileSync(file, JSON.stringify({ otherField: '保留', places: [],
      chests: [{ x: 2, y: 64, z: 0, items: {}, updatedAt: null, note: '临时储物箱' }] }))
    const { bot } = makeBot([[9, 'iron_ingot', 5]], { '2,64,0': 'chest' })
    const skills = skillsLib.attach(bot, { log: () => {}, memoryPath: file })
    const r = await skills.run('store', { item: 'iron_ingot', count: 5 })
    assert(r.ok, r.detail)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.strictEqual(saved.otherField, '保留')
    assert.strictEqual(saved.chests[0].items.iron_ingot, 5)
    assert.strictEqual(saved.places[0].name, '矿石材料箱')
    assert.strictEqual(skills.state().chests[0].items.iron_ingot, 5)
    console.log('ok memory.json 文件读写保留其他字段')
  }

  console.log('ALL PASS')
  clearInterval(keepAlive)
}
main().catch(e => { console.error(e); process.exit(1) })

// ---- developPlan: 保命+稳定食物第一 ----
{
  const { developPlan } = _test
  assert.strictEqual(developPlan({ hp: 4, food: 20, inventory: {} }).action, 'hide')
  assert.strictEqual(developPlan({ hp: 4, food: 20, inventory: { cooked_beef: 2 } }).action, 'eat')
  assert.strictEqual(developPlan({ hp: 20, food: 9, inventory: {} }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 15, inventory: {} }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: { cooked_beef: 1 } }).action, 'hide')
  const wood = developPlan({ hp: 20, food: 20, chestFood: 32, inventory: { cooked_beef: 16 } })
  assert.strictEqual(wood.action, 'collect_log')
  const stone = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, wooden_pickaxe: 1, wooden_sword: 1 } })
  assert.strictEqual(stone.action, 'collect_stone')
  const iron = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(iron.action, 'mine'); assert.strictEqual(iron.ore, 'iron_ore')
  const smelt = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20, raw_iron: 10 } })
  assert.strictEqual(smelt.action, 'smelt')
  const dia = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, iron_pickaxe: 1, stone_axe: 1, iron_sword: 1, stone_shovel: 1,
    iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(dia.action, 'mine_diamond')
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
  recordChestInMemory(mem, { x: 1, y: 64, z: 2 }, { cooked_beef: 32 }, null, 'food')
  recordChestInMemory(mem, { x: 3, y: 64, z: 2 }, { diamond: 5 }, null, 'ore')
  assert.strictEqual(mem.chests[0].category, 'food')
  assert.strictEqual(mem.places[0].name, '食物箱')
  assert.strictEqual(findChestsForItem(mem, 'diamond', { x: 0, y: 64, z: 0 })[0].category, 'ore')
  const reserve = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 0, inventory: {
    cooked_beef: 20, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(reserve.action, 'store_food')
  const smeltRaw = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 0, inventory: {
    cooked_beef: 4, beef: 8, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(smeltRaw.action, 'smelt')
  assert.strictEqual(developPlan({ hp: 20, food: 12, inventory: {} }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 6, inventory: {} }).action, 'hunt')
  console.log('chest category + reserve tests ok')
}

// ---- 食物储备硬规则 + 身法技能 ----
{
  const { travelGate, foodReserveStatus, cookedFoodCount, developPlan } = _test
  assert.strictEqual(cookedFoodCount({ cooked_beef: 10, bread: 6, sweet_berries: 64, beef: 8 }), 16)
  assert.strictEqual(travelGate({ cooked_beef: 15 }).ok, false)
  assert.strictEqual(travelGate({ cooked_beef: 16 }).ok, true)
  assert.strictEqual(travelGate({ sweet_berries: 64 }).ok, false) // 浆果不算熟食储备
  assert.deepStrictEqual(foodReserveStatus({ bread: 16 }, 32),
    { cooked: 16, chestFood: 32, carryOk: true, chestOk: true, ok: true })
  // 没剑没储备: 先少量砍树做剑, 不直接远行/下探
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: {} }).action, 'collect_log')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { birch_log: 8 } }).action, 'craft')
  // 有剑没储备: hunt 采食储备
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { stone_sword: 1 } }).action, 'hunt')
  const names = skillsLib.CATALOG.map(c => c.name)
  for (const n of ['sneak', 'bridge', 'pillar', 'travel', 'hunt']) assert(names.includes(n), n)
  console.log('reserve gate + body skills tests ok')
}

// ---- 家规则: 已有家不建第二个, 临时遮挡不算家 ----
{
  const { homeStatus, buildGate } = _test
  assert.strictEqual(homeStatus({ home: { x: 10, z: -20 }, homeConfirmed: true }).hasHome, true)
  assert.strictEqual(homeStatus({ places: [{ name: '家', x: 1, z: 2 }] }).hasHome, true)
  assert.strictEqual(homeStatus({ places: [{ name: '标记地点', x: 1337, z: -1577 }] }).hasHome, false)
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
  assert.strictEqual(routeGate(findRoute(mem, '生电'), { cooked_beef: 4 }, 20, 20).ok, false)
  assert.strictEqual(routeGate(findRoute(mem, '生电'),
    { cooked_beef: 16, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1 }, 20, 20).ok, true)
  const names = skillsLib.CATALOG.map(c => c.name)
  for (const n of ['mark', 'places', 'route_record', 'route']) assert(names.includes(n), n)
  console.log('places/routes tests ok')
}

// ---- 快速发育: 只做木镐 -> 完整石套件 ----
{
  const { developPlan } = _test
  const base = { hp: 20, food: 20, chestFood: 32 }
  assert.strictEqual(developPlan({ ...base, inventory: { cooked_beef: 16, birch_planks: 8, stick: 2, crafting_table: 1 } }).item, 'wooden_pickaxe')
  assert.strictEqual(developPlan({ ...base, inventory: { cooked_beef: 16, birch_log: 8, birch_planks: 1 } }).item, 'birch_planks')
  const stoneStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 16, wooden_pickaxe: 1, cobblestone: 24, stick: 8 } })
  assert.strictEqual(stoneStep.item, 'stone_pickaxe')
  const axeStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 16, stone_pickaxe: 1, cobblestone: 24, stick: 8 } })
  assert.strictEqual(axeStep.item, 'stone_axe')
  const shovelStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 16, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, cobblestone: 24, stick: 8 } })
  assert.strictEqual(shovelStep.item, 'stone_shovel')
  console.log('fast develop tests ok')
}

// ---- 快速发育 nuance: 木工具非必要不做, 有必要可做 ----
{
  const { developPlan } = _test
  const defend = developPlan({ hp: 20, food: 20, hostileNear: true, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, wooden_pickaxe: 1, birch_planks: 4, stick: 2 } })
  assert.strictEqual(defend.item, 'wooden_sword')
  const axe = developPlan({ hp: 20, food: 20, needWoodAxe: true, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, wooden_pickaxe: 1, birch_planks: 6, stick: 2 } })
  assert.strictEqual(axe.item, 'wooden_axe')
  console.log('fast develop nuance tests ok')
}

// ---- 床优先跳夜 ----
{
  const { developPlan } = _test
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: { white_bed: 1 } }).action, 'sleep')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, bedNear: true, inventory: {} }).action, 'sleep')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: {} }).action, 'hide')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { white_wool: 3, birch_planks: 3 } }).item, 'white_bed')
  assert.strictEqual(developPlan({ hp: 20, food: 20, sheepNear: true, inventory: { wooden_pickaxe: 1 } }).action, 'hunt')
  console.log('bed priority tests ok')
}
