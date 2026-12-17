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
  const { developPlan } = _test
  assert.strictEqual(developPlan({ hp: 4, food: 20, inventory: {} }).action, 'hide')
  assert.strictEqual(developPlan({ hp: 4, food: 20, inventory: { cooked_beef: 2 } }).action, 'eat')
  assert.strictEqual(developPlan({ hp: 20, food: 9, inventory: {} }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 15, inventory: {} }).action, 'collect_log') // 石套优先, 饥饿<=12才紧急采食
  assert.notStrictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: { cooked_beef: 1 } }).action, 'hide')
  assert.strictEqual(developPlan({ hp: 2, food: 12, isNight: true, inventory: {} }).action, 'hide') // 残血夜里没食物不打猎送死
  const wood = developPlan({ hp: 20, food: 20, chestFood: 32, inventory: { cooked_beef: 16 } })
  assert.strictEqual(wood.action, 'collect_log')
  const stone = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, wooden_pickaxe: 1, wooden_sword: 1 } })
  assert.strictEqual(stone.action, 'collect_stone')
  const iron = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(iron.action, 'mine'); assert.strictEqual(iron.ore, 'iron_ore')
  const smelt = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 32, inventory: {
    cooked_beef: 16, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20, raw_iron: 10 } })
  assert.strictEqual(smelt.action, 'smelt')
  const dia = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 32, inventory: {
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
  const reserve = developPlan({ hp: 20, food: 20, tableNear: true, hasCamp: true, chestFood: 0, inventory: {
    cooked_beef: 20, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(reserve.action, 'store_food')
  const smeltRaw = developPlan({ hp: 20, food: 20, tableNear: true, chestFood: 0, inventory: {
    cooked_beef: 4, beef: 8, birch_log: 8, birch_planks: 16, stick: 8, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1,
    furnace: 1, torch: 16, cobblestone: 20 } })
  assert.strictEqual(smeltRaw.action, 'smelt')
  assert.strictEqual(developPlan({ hp: 20, food: 12, inventory: {} }).action, 'collect_log') // 饥饿10-12空背包先做工具, 不空手远猎(监测教训)
  // 08:45实测: 石镐+石剑齐、缺石斧石锹熔炉、饥饿11没食物 -> 先hunt, 不卡collect_stone饿到9
  assert.strictEqual(developPlan({ hp: 13, food: 11, isNight: true, hasCamp: true, campDist: 300, inventory: {
    stone_pickaxe: 1, stone_sword: 1, dark_oak_log: 39, oak_log: 14, rotten_flesh: 2, white_wool: 1 } }).action, 'hunt')
  assert.strictEqual(developPlan({ hp: 20, food: 6, inventory: {} }).action, 'hunt')
  // 地下低血没储备: 先 escape_up 合成木镐/垫柱回地面, 不在洞里 hunt 空转
  assert.strictEqual(developPlan({ hp: 7, food: 13, y: 44, inventory: { birch_planks: 4, crafting_table: 6, stick: 10 } }).action, 'escape_up')
  assert.strictEqual(developPlan({ hp: 9, food: 13, y: 44, inventory: { birch_planks: 4, crafting_table: 6, stick: 10 } }).action, 'escape_up')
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
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { stone_sword: 1 } }).action, 'collect_log') // 只有石剑不算石套, 先补齐套件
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
  assert.strictEqual(stoneStep.action, 'craft'); assert.strictEqual(stoneStep.item, 'stone_pickaxe') // 圆石24够缺件17立刻合成, 储备后补不卡33
  const stoneCraft = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 16, wooden_pickaxe: 1, cobblestone: 33, stick: 8 } })
  assert.strictEqual(stoneCraft.item, 'stone_pickaxe')
  const axeStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 16, stone_pickaxe: 1, cobblestone: 30, stick: 8 } })
  assert.strictEqual(axeStep.item, 'stone_sword') // 核心件优先: 石剑自保打猎排石斧前
  // 13圆石够石镐+石剑+熔炉核心三件, 不等全套17在没露头石处死循环
  const core13 = developPlan({ hp: 20, food: 19, chestFood: 0, tableNear: true, inventory: {
    wooden_pickaxe: 1, cobblestone: 13, stick: 2, oak_log: 8 } })
  assert.strictEqual(core13.item, 'stone_pickaxe')
  const coreHunt = developPlan({ hp: 20, food: 19, chestFood: 0, tableNear: true, inventory: {
    stone_pickaxe: 1, stone_sword: 1, furnace: 1, stick: 2 } })
  assert.strictEqual(coreHunt.action, 'hunt') // 核心齐先补储备, 石斧石锹后补
  const shovelStep = developPlan({ ...base, tableNear: true, inventory: {
    cooked_beef: 16, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, cobblestone: 25, stick: 8 } })
  assert.strictEqual(shovelStep.item, 'furnace') // 熔炉烤肉排石锹前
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
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, inventory: {} }).action, 'collect_log')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, hostileNear: true, inventory: { stone_sword: 1 } }).action, 'fight')
  assert.strictEqual(developPlan({ hp: 15, food: 20, isNight: true, hostileNear: true, inventory: { stone_sword: 1 } }).action, 'flee')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, hostileNear: true, hostileCount: 2, inventory: { stone_sword: 1 } }).action, 'flee')
  assert.strictEqual(developPlan({ hp: 20, food: 20, isNight: true, hostileNear: true, inventory: {} }).action, 'flee')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { white_wool: 3, birch_planks: 3 } }).item, 'white_bed')
  assert.strictEqual(developPlan({ hp: 20, food: 20, sheepNear: true, inventory: { wooden_pickaxe: 1 } }).action, 'collect_stone') // 石套后再批量打羊毛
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
    wooden_pickaxe: 1, iron_ingot: 64, stick: 7, dark_oak_planks: 20, cobblestone: 16, crafting_table: 1 } })
  assert.strictEqual(ironPick.item, 'iron_pickaxe')
  const reserveStep = developPlan({ hp: 20, food: 20, chestFood: 32, hasCamp: true, inventory: {
    cooked_beef: 16, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1, furnace: 1, cobblestone: 3 } })
  assert.strictEqual(reserveStep.action, 'collect_stone'); assert.strictEqual(reserveStep.count, 13)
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
  assert.strictEqual(dispatchDecision(null, 'develop'), 'run')
  assert.strictEqual(dispatchDecision('develop', 'hunt'), 'queue')
  assert.strictEqual(dispatchDecision('develop', 'develop'), 'duplicate')
  assert.strictEqual(dispatchDecision('develop', 'flee'), 'preempt')
  assert.strictEqual(dispatchDecision('develop', 'eat'), 'preempt')
  assert.strictEqual(dispatchDecision('idle', 'develop'), 'preempt')
  assert.strictEqual(dispatchDecision('hunt', 'collect'), 'queue')
  assert.strictEqual(dispatchDecision('hunt', 'collect', { force: true }), 'preempt')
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
assert.strictEqual(_test.combatDecision({ hostiles: [], hp: 20 }).act, 'none')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'creeper', dist: 5 }], hp: 20, hasSword: true }).act, 'flee', '苦力怕没弓不贴身')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'creeper', dist: 10 }], hp: 20, hasSword: true, hasBow: true }).act, 'bow', '苦力怕有弓拉开射')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }, { name: 'spider', dist: 7 }], hp: 20, hasSword: true }).act, 'flee', '多怪撤退')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }], hp: 18, hasSword: true }).act, 'fight', '单怪血够打')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }], hp: 12, hasSword: true }).act, 'flee', '单怪血不够撤')
assert.strictEqual(_test.combatDecision({ hostiles: [{ name: 'zombie', dist: 5 }], hp: 20, hasSword: false }).act, 'flee', '没剑撤')
console.log('combatDecision OK')

// 发育计划驱动: 石套->营地->储备->铁->钻石, 无游荡
const stoneKit={stone_pickaxe:1,stone_axe:1,stone_sword:1,stone_shovel:1,furnace:1,cobblestone:16,cooked_mutton:16,white_wool:3,oak_planks:3}
assert.strictEqual(_test.developPlan({inventory:stoneKit,hp:20,food:20,hasCamp:false,chestFood:32,bedNear:true}).action,'camp','石套后营地')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:4},hp:20,food:20,hasCamp:true,chestFood:32,bedNear:true}).action,'retrieve_food','箱里有储备先取')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,cooked_mutton:4},hp:20,food:20,hasCamp:true,chestFood:0,bedNear:true}).action,'hunt','营地后储备')
assert.strictEqual(_test.developPlan({inventory:{...stoneKit,torch:16},hp:20,food:20,hasCamp:true,chestFood:32,bedNear:true}).action,'mine','储备达标挖铁')
console.log('develop order OK')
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
  assert.strictEqual(_test.furnaceDue(stale, 2000, { x: -106, z: 85 }), null, '1块肉83格外不专程取')
  assert.strictEqual(_test.furnaceDue(stale, 2000, { x: -20, z: 0 }).count, 7, '多台旧炉选最近批量炉')
  assert.strictEqual(_test.developPlan({ hp: 14, food: 11, inventory: {} }).action, 'collect_log', '饥饿11没石套先砍树做工具不空手远猎')
  assert.strictEqual(_test.cookBatchDecision({raw:3,cooked:2,target:18,msLeft:300000}).cook, false, '生肉少先攒批量')
  assert.strictEqual(_test.cookBatchDecision({raw:8,cooked:2,target:18}).cook, true, '攒够8批量烤')
  assert.strictEqual(_test.cookBatchDecision({raw:3,cooked:15,target:18}).cook, true, '烤完达标就烤')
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
  // 营地凑床: 混色羊毛不算够, 同色3才够
  assert.deepStrictEqual(_test.woolForBed({ gray_wool: 2, white_wool: 1 }), { name: 'gray_wool', count: 2, need: 1, ok: false })
  assert.strictEqual(_test.woolForBed({ gray_wool: 3 }).ok, true)
  assert.strictEqual(_test.woolForBed({}).need, 3)
  // 聊天不漏json: 完整/截断/双JSON只留人话
  assert.strictEqual(_test.cleanChatText('```json\n{"say":"哈哈洗澡放松一下, 我在这等你回来哦~", "skill":"follow","args":{}}```'), '哈哈洗澡放松一下, 我在这等你回来哦~')
  assert.strictEqual(_test.cleanChatText('哈哈, 我来得刚刚好, 你最近有什么新发现吗？", "skill'), '哈哈, 我来得刚刚好, 你最近有什么新发现吗？')
  assert.strictEqual(_test.cleanChatText('{"say":"哎呀不好意思啦"} {"skill":"follow","args":{}}'), '哎呀不好意思啦')
  assert.strictEqual(_test.cleanChatText('普通人话一句'), '普通人话一句')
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
  assert.strictEqual(_test.isNaturalDigBlock('stone'), true); assert.strictEqual(_test.isNaturalDigBlock('oak_planks'), false)
  assert.strictEqual(_test.isNaturalDigBlock('diamond_ore'), true)
  const gateBad = _test.mineSupplyGate({ cooked_beef: 4, torch: 8 }, { freeSlots: 4, pickDurabilityPct: 20 })
  assert.strictEqual(gateBad.ok, false); assert.strictEqual(gateBad.missing.length, 4, '补给四项全查')
  assert.strictEqual(_test.mineSupplyGate({ cooked_beef: 8, torch: 16 }, { freeSlots: 8, pickDurabilityPct: 31 }).ok, true)
  const plan = _test.mineEntrancePlan({ home: { x: 0, y: 64, z: 0 } }, { x: 0, y: 64, z: 0 })
  assert.strictEqual(plan.entrance.x, 20, '入口离家20格避开门口16')
  assert.strictEqual(_test.mineEntrancePlan(mem, {}).action, 'goto_entrance', '固定入口复用不新开')
  const m2 = {}; const reg = _test.ensureMineRegistry(m2, { x: 20, y: 64, z: 0, dimension: 'overworld' }, -54)
  assert.strictEqual(reg.targetY, -54); assert.deepStrictEqual(reg.branches, []); assert.strictEqual(reg.mainTunnel.dir.x, 1)
  assert.ok(_test.mineFinishReason({ valuable: true })); assert.ok(_test.mineFinishReason({ freeSlots: 1 }))
  assert.ok(_test.mineFinishReason({ hp: 8 })); assert.strictEqual(_test.mineFinishReason({ hp: 20, freeSlots: 10, cooked: 8, torch: 16 }), null)
  console.log('P0 mine_system/isProtected tests ok')

// ---- P1 回家闭环/建房/home结构化/超时/打断收尾 ----
{
  const { migrateHome, homeStatus, homeLoopDecision, houseMaterialGate, houseSiteCheck,
    houseCompleteness, shelterGate, skillTimeoutMs, interruptWrapDecision, developPlan, recordPlace,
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
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 10, cooked: 2, chestFood: 0 }).action, 'go_home', '贵重2件+补给吃紧回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 1, cooked: 16 }).action, 'go_home', '贵重2件+背包吃紧回家')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 16, diamond: 2 }, hasHome: true, homeDist: 60, emptySlots: 10, valuable: 2 }).action === 'go_home', false, 'develop贵重2件不回家')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 16, diamond: 4 }, hasHome: true, homeDist: 60, emptySlots: 10, valuable: 4 }).action, 'go_home', 'develop贵重4件回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, cooked: 2, chestFood: 32 }).action, 'go_home', '补给低回家')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 5, timeOfDay: 12000 }), null, '已在家不触发')
  assert.strictEqual(homeLoopDecision({ hasHome: true, homeDist: 50, packedForTravel: true, timeOfDay: 12000 }), null, '赶路打包不回头')
  assert.strictEqual(homeLoopDecision({ hasHome: false, homeDist: 50, timeOfDay: 12000 }), null, '没家不回家')
  assert.strictEqual(developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 16 }, hasHome: true, homeDist: 60, timeOfDay: 12000 }).action, 'go_home', 'develop夜临近回家')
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
  // 打断收尾: 同贵重阈值, 1~3件不吃紧不收尾直接切换
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 4, emptySlots: 10, cooked: 16 }, 'collect').action, 'go_home', '贵重>=4打断先回家')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 3, emptySlots: 10, cooked: 16 }, 'collect'), null, '贵重3件不吃紧不收尾')
  assert.strictEqual(interruptWrapDecision({ hasHome: true, homeDist: 50, valuable: 2, emptySlots: 10, cooked: 2 }, 'collect').action, 'go_home', '贵重2件+补给吃紧收尾回家')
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
  const { campClosureDecision, deathDropClearDecision, reflexInterruptDecision, developPlan } = _test
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 100, timeOfDay: 11000, hp: 20, food: 18, y: 70 }).action, 'camp', '黄昏回营地')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 100, timeOfDay: 6000, hp: 20, food: 18, y: 70 }), null, '白天不回营地')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 300, isNight: true, hp: 20, food: 18, y: 70 }), null, '太远不横穿')
  assert.strictEqual(deathDropClearDecision({ dist: 116, gotoOk: false }).clear, false, '没到不清死亡记录')
  assert.strictEqual(deathDropClearDecision({ dist: 2, gotoOk: false }).clear, true, '到点清记录')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'escape_up', y: 37, hp: 12 }).interrupt, false, '地下逃生不被flee打断')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'escape_up', y: 37, hp: 5 }).interrupt, true, '残血仍反射')
  assert.strictEqual(reflexInterruptDecision({ currentName: 'develop', currentPlanAction: 'hunt', y: 70, hp: 12 }).interrupt, true, '地面正常反射')
  const bedPlanks = developPlan({ hp: 20, food: 18, isNight: true, inventory: { white_wool: 7, oak_log: 11, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1 } })
  assert.strictEqual(bedPlanks.item, 'oak_planks', '羊毛够木板不够先合木板做床')
  assert.strictEqual(campClosureDecision({ hasCamp: true, campDist: 100, isNight: true, hp: 20, food: 20, y: 70, packedForTravel: true, cooked: 0 }).action, 'camp', '死亡掉光packed残留不拦回营地')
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
  assert.strictEqual(movementsConfig({ hp: 12 }).maxDropDown, 2, '血12仍2格')
  assert.strictEqual(movementsConfig({ hp: 11 }).maxDropDown, 1, '血低只掉1格')
  assert.strictEqual(movementsConfig({ hp: 20, safe: true }).maxDropDown, 1, '逃跑/追猎保命场景只掉1格')
  assert.strictEqual(movementsConfig({ hp: 20, allowDig: true }).canDig, true, '脱困才开挖')
  // 源码守卫: 全文件只许一个 Movements 创建处(统一工厂), 且配置走 movementsConfig
  const src = fs.readFileSync(path.join(__dirname, 'skills.js'), 'utf8')
  assert.strictEqual((src.match(/new Movements\(/g) || []).length, 1, '只许一个 movements 工厂, 技能不许自建宽松 movements')
  assert.ok(src.includes('infiniteLiquidDropdownDistance: false'), '源码必须关落水无限下坠')
  assert.ok(!/allowParkour\s*=\s*true/.test(src), '不许任何地方开跑酷')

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
