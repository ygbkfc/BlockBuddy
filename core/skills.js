'use strict'
/* BlockBuddy 技能库 —— 学豆包直播/Mindcraft/Voyager 的分层做法:
 * 云端大模型只做高层决策(几秒一次, 输出技能调用+聊天),
 * 本地技能连续执行动作原语(寻路/收集/合成/战斗...), 身体不等 AI。
 * 每个技能自带超时、卡住脱困、结构化失败反馈 [skill-result] {...},
 * 状态用结构化数据 [state] {...} 喂 AI, 不看像素。
 *
 * 接入机器人核心(bot.js)只需三行:
 *   const skills = require('./skills').attach(bot)
 *   // 命令通道收到 "skill <名字> <JSON参数>" 时:
 *   skills.run(name, args)
 *   // 每 5 秒: console.log('[state] ' + JSON.stringify(skills.state()))
 */
const { Vec3 } = require('vec3')

const HOSTILES = new Set(['zombie', 'skeleton', 'creeper', 'spider', 'cave_spider', 'enderman',
  'witch', 'slime', 'drowned', 'husk', 'stray', 'pillager', 'vindicator', 'phantom', 'warden',
  'blaze', 'ghast', 'magma_cube', 'zombified_piglin', 'piglin_brute', 'ravager', 'evoker'])
const FOODS = ['cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_cod',
  'cooked_salmon', 'bread', 'baked_potato', 'carrot', 'apple', 'melon_slice', 'sweet_berries',
  'beef', 'porkchop', 'chicken', 'mutton', 'cod', 'salmon', 'potato', 'cookie', 'pumpkin_pie']
const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); if (t.unref) t.unref() })

const CATALOG = [
  { name: 'follow', args: '{player}', desc: '持续跟随玩家(直到新技能/停下)' },
  { name: 'come', args: '{player}', desc: '走到玩家身边' },
  { name: 'goto', args: '{x,y,z}', desc: '寻路到坐标' },
  { name: 'collect', args: '{block,count}', desc: '收集方块如 oak_log/stone/dirt, 自动找最近的挖' },
  { name: 'mine', args: '{ore,count}', desc: '挖矿如 coal_ore/iron_ore, 找不到会下探找' },
  { name: 'craft', args: '{item,count}', desc: '合成物品如 oak_planks/stick/crafting_table' },
  { name: 'fight', args: '{}', desc: '打最近的敌对怪, 血低自动逃' },
  { name: 'flee', args: '{}', desc: '逃离最近的威胁' },
  { name: 'eat', args: '{}', desc: '吃背包里的食物' },
  { name: 'sleep', args: '{}', desc: '找附近的床睡觉(夜晚)' },
  { name: 'build', args: '{blueprint:"shelter"}', desc: '用背包方块搭临时小屋' },
  { name: 'wander', args: '{}', desc: '附近随便逛逛探索' },
  { name: 'idle', args: '{}', desc: '原地待机' },
  { name: 'stop', args: '{}', desc: '停下当前技能' }
]

function attach (bot, opts = {}) {
  const log = opts.log || console.log
  let current = null // {name, args, startedAt, aborted}
  let generation = 0 // 新技能顶掉旧技能, 旧的自动退出

  const pos = () => bot.entity ? bot.entity.position : new Vec3(0, 0, 0)
  const goals = () => require('mineflayer-pathfinder').goals

  function result (name, ok, detail) {
    const r = { skill: name, ok, detail: String(detail || ''), at: Date.now() }
    log('[skill-result] ' + JSON.stringify(r))
    return r
  }

  // ---------- 结构化状态: 喂云端 AI 的全部信息, 不看画面 ----------
  function state () {
    const p = pos()
    const inv = {}
    for (const i of bot.inventory.items()) inv[i.name] = (inv[i.name] || 0) + i.count
    const players = [], hostiles = [], animals = []
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === bot.entity || !e.position) continue
      const d = Math.round(e.position.distanceTo(p))
      if (d > 32) continue
      if (e.type === 'player') players.push({ name: e.username, dist: d, pos: xyz(e.position) })
      else if (HOSTILES.has(e.name)) hostiles.push({ name: e.name, dist: d })
      else if (e.type === 'mob' || e.type === 'animal') animals.push({ name: e.name, dist: d })
    }
    const nearbyBlocks = {}
    try {
      for (const b of bot.findBlocks({ matching: b2 => b2 && b2.name !== 'air', maxDistance: 8, count: 200 })) {
        const blk = bot.blockAt(b); if (blk) nearbyBlocks[blk.name] = (nearbyBlocks[blk.name] || 0) + 1
      }
    } catch {}
    const topBlocks = Object.entries(nearbyBlocks).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([name, count]) => ({ name, count }))
    return {
      pos: xyz(p), hp: bot.health, food: bot.food,
      timeOfDay: bot.time ? bot.time.timeOfDay : null,
      isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : null,
      dimension: bot.game ? bot.game.dimension : null,
      inventory: inv, players, hostiles, animals: animals.slice(0, 6),
      nearbyBlocks: topBlocks,
      currentSkill: current ? { name: current.name, args: current.args, seconds: Math.round((Date.now() - current.startedAt) / 1000) } : null
    }
  }
  const xyz = v => ({ x: Math.round(v.x), y: Math.round(v.y), z: Math.round(v.z) })

  // ---------- 卡住检测与脱困: 20 秒没移动自动换路/跳跃/挖开, 3 次失败放弃报告 ----------
  async function gotoNear (x, y, z, range, gen, timeoutMs = 120000) {
    const { GoalNear } = goals()
    bot.pathfinder.setGoal(new GoalNear(x, y, z, range))
    const t0 = Date.now(); let lastPos = pos().clone(); let lastMoveAt = Date.now(); let escapes = 0
    while (gen === generation) {
      if (pos().distanceTo(new Vec3(x, y, z)) <= range + 0.5) return { ok: true }
      if (Date.now() - t0 > timeoutMs) { bot.pathfinder.setGoal(null); return { ok: false, detail: '寻路超时' } }
      if (pos().distanceTo(lastPos) > 0.5) { lastPos = pos().clone(); lastMoveAt = Date.now() }
      if (Date.now() - lastMoveAt > 20000) { // 卡住 20 秒
        escapes++
        log(`[stuck] 20秒没移动, 第${escapes}次脱困`)
        if (escapes > 3) { bot.pathfinder.setGoal(null); return { ok: false, detail: '卡住了, 脱困3次失败' } }
        await escapeOnce()
        bot.pathfinder.setGoal(new GoalNear(x, y, z, range)) // 换路重算
        lastPos = pos().clone(); lastMoveAt = Date.now()
      }
      await sleep(500)
    }
    return { ok: false, detail: '被新技能打断' }
  }
  async function escapeOnce () {
    // 跳+随机侧移; 面前有软方块挡路就挖开(不挖玩家建筑类硬方块)
    try {
      const yaw = bot.entity.yaw
      const front = pos().offset(-Math.sin(yaw), 0, -Math.cos(yaw)).floored()
      const blk = bot.blockAt(front)
      const soft = ['dirt', 'grass_block', 'sand', 'gravel', 'leaves', 'oak_leaves', 'snow']
      if (blk && soft.some(s => blk.name.includes(s.replace('_block', ''))) && bot.canDigBlock(blk)) await bot.dig(blk)
    } catch {}
    const dir = ['left', 'right', 'back'][Math.floor(Math.random() * 3)]
    bot.setControlState('jump', true); bot.setControlState(dir, true)
    await sleep(600)
    bot.clearControlStates()
  }

  // ---------- 技能实现: 每个都返回 {ok, detail}, 绝不抛到外面 ----------
  const impl = {
    async follow (a, gen) {
      const e = bot.players[a.player] && bot.players[a.player].entity
      if (!e) return { ok: false, detail: `看不到玩家 ${a.player}, 太远了` }
      bot.pathfinder.setGoal(new (goals().GoalFollow)(e, a.distance || 2), true)
      while (gen === generation) await sleep(1000) // 持续跟随直到新技能
      return { ok: true, detail: '跟随结束' }
    },
    async come (a, gen) {
      const e = bot.players[a.player] && bot.players[a.player].entity
      if (!e) return { ok: false, detail: `看不到玩家 ${a.player}, 请他发坐标` }
      const p = e.position
      return gotoNear(p.x, p.y, p.z, 1, gen)
    },
    async goto (a, gen) { return gotoNear(+a.x, +a.y, +a.z, 1, gen, 300000) },
    async collect (a, gen) {
      const want = Math.min(a.count || 8, 64); let got = 0
      const id = bot.registry.blocksByName[a.block] && bot.registry.blocksByName[a.block].id
      if (id == null) return { ok: false, detail: `不认识方块 ${a.block}` }
      const blacklist = new Set()
      while (got < want && gen === generation) {
        const found = bot.findBlocks({ matching: id, maxDistance: 48, count: 16 })
          .filter(p => !blacklist.has(p.toString()))
        if (!found.length) return { ok: got > 0, detail: `附近找不到 ${a.block}, 已收集 ${got}` }
        found.sort((p1, p2) => p1.distanceTo(pos()) - p2.distanceTo(pos()))
        const target = found[0]
        const go = await gotoNear(target.x, target.y, target.z, 2, gen, 60000)
        const blk = bot.blockAt(target)
        if (!go.ok || !blk || blk.type !== id || !bot.canDigBlock(blk)) { blacklist.add(target.toString()); continue }
        try { await bot.lookAt(target.offset(0.5, 0.5, 0.5), true); await bot.dig(blk); got++ }
        catch { blacklist.add(target.toString()) }
      }
      return { ok: got >= want, detail: `收集 ${a.block} x${got}` }
    },
    async mine (a, gen) {
      const r = await impl.collect({ block: a.ore, count: a.count || 4 }, gen)
      if (r.ok || gen !== generation) return r
      // 地表找不到: 向下挖台阶探矿(带火把意识留给上层, 这里只下探 12 格)
      log('[skill] 地表没矿, 下探寻找 ' + a.ore)
      const p = pos().floored()
      const go = await gotoNear(p.x, p.y - 12, p.z, 1, gen, 90000)
      if (!go.ok) return { ok: false, detail: '下探失败: ' + go.detail }
      return impl.collect({ block: a.ore, count: a.count || 4 }, gen)
    },
    async craft (a, gen) {
      const item = bot.registry.itemsByName[a.item]
      if (!item) return { ok: false, detail: `不认识物品 ${a.item}` }
      const count = Math.min(a.count || 1, 64)
      let recipes = bot.recipesFor(item.id, null, 1, null)
      let table = null
      if (!recipes.length) { // 需要工作台
        const tableId = bot.registry.blocksByName.crafting_table.id
        const found = bot.findBlock({ matching: tableId, maxDistance: 16 })
        if (found) { table = found; await gotoNear(found.position.x, found.position.y, found.position.z, 2, gen, 30000) }
        recipes = bot.recipesFor(item.id, null, 1, table)
      }
      if (!recipes.length) return { ok: false, detail: `材料不够或没工作台, 合成不了 ${a.item}` }
      try { await bot.craft(recipes[0], count, table); return { ok: true, detail: `合成 ${a.item} x${count}` } }
      catch (e) { return { ok: false, detail: '合成失败: ' + e.message } }
    },
    async fight (a, gen) {
      const t0 = Date.now()
      while (gen === generation && Date.now() - t0 < 60000) {
        if (bot.health <= 6) return impl.flee(a, gen) // 保命第一
        const target = nearestHostile(16)
        if (!target) return { ok: true, detail: '附近没怪了' }
        await equipWeapon()
        try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
        if (target.position.distanceTo(pos()) > 3) {
          bot.pathfinder.setGoal(new (goals().GoalFollow)(target, 2), true)
        } else { bot.pathfinder.setGoal(null); bot.attack(target) }
        await sleep(600)
      }
      return { ok: true, detail: '战斗结束' }
    },
    async flee (a, gen) {
      const threat = nearestHostile(24)
      const p = pos()
      const away = threat
        ? p.plus(p.minus(threat.position).normalize().scaled(24))
        : p.offset(16, 0, 16)
      bot.setControlState('sprint', true)
      const r = await gotoNear(away.x, away.y, away.z, 2, gen, 45000)
      bot.setControlState('sprint', false)
      return { ok: r.ok, detail: r.ok ? '已逃到安全距离' : '逃跑受阻: ' + r.detail }
    },
    async eat () {
      const food = bot.inventory.items().find(i => FOODS.includes(i.name))
      if (!food) return { ok: false, detail: '背包里没吃的' }
      try { await bot.equip(food, 'hand'); await bot.consume(); return { ok: true, detail: `吃了 ${food.name}, 饥饿 ${bot.food}` } }
      catch (e) { return { ok: false, detail: '吃东西失败: ' + e.message } }
    },
    async sleep (a, gen) {
      const bed = bot.findBlock({ matching: b => b && b.name.endsWith('_bed'), maxDistance: 32 })
      if (!bed) return { ok: false, detail: '附近没床' }
      const go = await gotoNear(bed.position.x, bed.position.y, bed.position.z, 2, gen, 60000)
      if (!go.ok) return { ok: false, detail: '走不到床边: ' + go.detail }
      try { await bot.sleep(bed); return { ok: true, detail: '睡下了, 重生点已保存' } }
      catch (e) { return { ok: false, detail: '睡不了: ' + e.message + '(白天/附近有怪)' } }
    },
    async build (a, gen) {
      // 临时小屋蓝图: 5x3x5 空心盒+屋顶, 用背包里最多的方块; 没定固定家只搭临时遮挡
      const blocks = bot.inventory.items().filter(i => bot.registry.blocksByName[i.name] && !i.name.includes('bed'))
      if (!blocks.length) return { ok: false, detail: '背包里没方块, 先 collect 收集' }
      blocks.sort((x, y) => y.count - x.count)
      const material = blocks[0]
      const base = pos().floored()
      let placed = 0
      for (let dy = 0; dy <= 3 && gen === generation; dy++) {
        for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
          const wall = Math.abs(dx) === 2 || Math.abs(dz) === 2 || dy === 3
          const door = dy < 2 && dx === 0 && dz === 2
          if (!wall || door) continue
          const target = base.offset(dx, dy, dz)
          const existing = bot.blockAt(target)
          if (existing && existing.name !== 'air') continue
          const ref = bot.blockAt(target.offset(0, -1, 0))
          if (!ref || ref.name === 'air') continue
          try {
            await bot.equip(material, 'hand')
            await bot.placeBlock(ref, new Vec3(0, 1, 0)); placed++
          } catch { /* 放不上跳过这一格 */ }
        }
      }
      return { ok: placed > 10, detail: `临时小屋放了 ${placed} 块 ${material.name}` }
    },
    async wander (a, gen) {
      const p = pos()
      const x = p.x + (Math.random() * 48 - 24), z = p.z + (Math.random() * 48 - 24)
      return gotoNear(x, p.y, z, 2, gen, 90000)
    },
    async idle (a, gen) { while (gen === generation) await sleep(1000); return { ok: true, detail: '待机结束' } },
    async stop () { return { ok: true, detail: '已停下' } }
  }
  function nearestHostile (maxDist) {
    let best = null, bd = maxDist
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !HOSTILES.has(e.name) || !e.position) continue
      const d = e.position.distanceTo(pos())
      if (d < bd) { bd = d; best = e }
    }
    return best
  }
  async function equipWeapon () {
    const w = bot.inventory.items().find(i => /sword|axe/.test(i.name))
    if (w) try { await bot.equip(w, 'hand') } catch {}
  }

  // ---------- 运行器: 新技能顶掉旧技能, 超时兜底, 结果结构化反馈 ----------
  async function run (name, args = {}) {
    if (!impl[name]) return result(name, false, '未知技能, 可用: ' + CATALOG.map(c => c.name).join(','))
    const gen = ++generation
    try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {}
    current = { name, args, startedAt: Date.now() }
    log(`[skill] 开始 ${name} ${JSON.stringify(args)}`)
    const timeoutMs = name === 'follow' || name === 'idle' ? 0 : 360000
    try {
      const r = timeoutMs
        ? await Promise.race([impl[name](args, gen),
            sleep(timeoutMs).then(() => ({ ok: false, detail: '技能超时6分钟' }))])
        : await impl[name](args, gen)
      if (gen === generation) current = null
      return result(name, r.ok, r.detail)
    } catch (e) {
      if (gen === generation) current = null
      return result(name, false, '出错: ' + e.message)
    }
  }
  function stop () { generation++; current = null; try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {} }

  return { run, stop, state, catalog: CATALOG, current: () => current }
}

module.exports = { attach, CATALOG }
