'use strict'
/* BlockBuddy 核心技能自动化验收 (隔离服 1.21.4, 25599, 不碰正式服)
 * 场景: 砍树 collect / 合成 craft / 石套(挖石+石镐石剑) / 打猎 hunt / 烤肉 smelt /
 *       营地 camp / 睡觉 sleep。每项独立 PASS/FAIL + 证据, 单项超时不拖死全场。 */
const mineflayer = require('mineflayer')
const { pathfinder, Movements } = require('mineflayer-pathfinder')
const net = require('net')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function rcon (cmd) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(25598, '127.0.0.1'); let buf = Buffer.alloc(0); let authed = false
    const pkt = (id, type, body) => {
      const b = Buffer.from(body + '\0\0')
      const p = Buffer.alloc(12 + b.length)
      p.writeInt32LE(8 + b.length, 0); p.writeInt32LE(id, 4); p.writeInt32LE(type, 8); b.copy(p, 12)
      return p
    }
    sock.on('connect', () => sock.write(pkt(1, 3, 'bbtest')))
    sock.on('data', d => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0)
        if (buf.length < 4 + len) break
        const id = buf.readInt32LE(4); const body = buf.slice(12, 4 + len - 2).toString()
        buf = buf.slice(4 + len)
        if (!authed) { authed = true; sock.write(pkt(2, 2, cmd)) } else { sock.end(); resolve(body) }
      }
    })
    sock.on('error', reject); setTimeout(() => { sock.destroy(); reject(new Error('rcon timeout')) }, 10000)
  })
}
const inv = bot => { const m = {}; for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count; return m }
const results = []
function report (name, pass, evidence) {
  results.push({ name, pass: !!pass, evidence })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${evidence}`)
}
async function withTimeout (p, ms, label) {
  return Promise.race([p, sleep(ms).then(() => ({ ok: false, detail: label + ' timeout ' + ms / 1000 + 's' }))])
}
async function main () {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25599, username: 'BlockBuddy', version: '1.21.4', auth: 'offline' })
  bot.loadPlugin(pathfinder)
  await new Promise(r => bot.once('spawn', r)); await sleep(2000)
  bot.pathfinder.setMovements(new Movements(bot))
  let mem = { places: [] }
  const skills = require('./skills').attach(bot, { log: m => console.log('  ' + m), getMemory: () => mem, saveMemory: m => { mem = m } })
  await rcon('difficulty peaceful'); await rcon('time set day'); await rcon('gamemode survival BlockBuddy'); await rcon('clear BlockBuddy')
  await rcon('kill @e[type=!minecraft:player,distance=..200]')
  const sp = bot.entity.position.floored()
  const bx = sp.x + 8000, bz = sp.z + 8000, y = 80
  const F = (x1, y1, z1, x2, y2, z2, b) => rcon(`fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} ${b}`)
  await rcon(`forceload add ${bx - 32} ${bz - 32} ${bx + 32} ${bz + 32}`)
  await F(bx - 16, y - 1, bz - 16, bx + 16, y - 1, bz + 16, 'grass_block')
  await F(bx - 16, y, bz - 16, bx + 16, y + 14, bz + 16, 'air')
  await rcon(`tp BlockBuddy ${bx} ${y} ${bz}`); await sleep(1500)

  if (process.env.ACCEPT_SHORT) { await rcon('give BlockBuddy minecraft:wooden_pickaxe 1'); await rcon('give BlockBuddy minecraft:stick 8'); await rcon('give BlockBuddy minecraft:oak_planks 16') }
  // 1 砍树: 两棵橡树(原木柱+树叶), collect oak_log 8
  for (const [tx, tz] of [[bx + 4, bz], [bx - 4, bz + 3]]) {
    await F(tx, y, tz, tx, y + 4, tz, 'oak_log')
    await F(tx - 1, y + 4, tz - 1, tx + 1, y + 5, tz + 1, 'oak_leaves')
  }
  await sleep(500)
  const rCollect = await withTimeout(skills.run('collect', { block: 'oak_log', count: 8 }), 90000, 'collect')
  report('collect-砍树', (inv(bot).oak_log || 0) >= 6, `oak_log=${inv(bot).oak_log || 0} detail=${rCollect.detail}`)

  // 2 合成: 木板/木棍/工作台/木镐
  const crafts = []
  for (const item of ['oak_planks', 'stick', 'crafting_table', 'wooden_pickaxe']) {
    const r = await withTimeout(skills.run('craft', { item, count: item === 'oak_planks' ? 16 : item === 'stick' ? 8 : 1 }), 90000, 'craft')
    crafts.push(item + '=' + (r.ok ? 'ok' : r.detail))
  }
  const m2 = inv(bot)
  // 工作台可能放地上共用, 不要求在背包里
  report('craft-合成', !!(m2.wooden_pickaxe && m2.stick >= 2 && crafts.every(c => c.endsWith('=ok'))),
    crafts.join(' ') + ' inv=' + JSON.stringify(m2))

  // 3 石套: 石墙挖圆石 -> 石镐+石剑
  await F(bx + 3, y, bz - 6, bx + 5, y + 2, bz + 6, 'stone')
  await sleep(500)
  const rStone = await withTimeout(skills.run('collect', { block: 'stone', count: 12 }), 90000, 'collect-stone')
  await withTimeout(skills.run('craft', { item: 'stick', count: 4 }), 90000, 'craft-stick2') // 石镐吃掉2木棍, 石剑前补
  for (const item of ['stone_pickaxe', 'stone_sword']) {
    await withTimeout(skills.run('craft', { item, count: 1 }), 90000, 'craft-stone')
  }
  const m3 = inv(bot)
  report('stone-kit-石套工具', !!(m3.stone_pickaxe && m3.stone_sword), `cobble=${m3.cobblestone || 0} detail=${rStone.detail} inv=${JSON.stringify(m3)}`)

  // 4 打猎: 先给石剑过石套门槛(没石套 hunt 按设计转 develop, 上轮已验), 召唤猪 hunt
  if (!inv(bot).stone_sword) await rcon('give BlockBuddy minecraft:stone_sword 1')
  if (!inv(bot).stone_pickaxe) await rcon('give BlockBuddy minecraft:stone_pickaxe 1')
  await sleep(500)
  await rcon(`summon minecraft:pig ${bx + 6} ${y} ${bz + 6}`)
  await rcon(`summon minecraft:pig ${bx - 6} ${y} ${bz - 6}`)
  await rcon(`summon minecraft:cow ${bx + 8} ${y} ${bz - 4}`)
  await sleep(1000)
  const rHunt = await withTimeout(skills.run('hunt', { count: 2 }), 120000, 'hunt')
  const m4 = inv(bot)
  const rawMeat = (m4.porkchop || 0) + (m4.beef || 0)
  report('hunt-打猎', rawMeat >= 1, `rawMeat=${rawMeat} detail=${rHunt.detail}`)

  // 5 烤肉: 熔炉+煤, smelt 生肉(打猎没收获就给生猪排单独验熔炉链路, 报告注明)
  let smeltNote = ''
  if (!m4.porkchop && !m4.beef) { await rcon('give BlockBuddy minecraft:porkchop 2'); smeltNote = '(打猎无收获, 给生猪排单独验) '; await sleep(500) }
  await rcon('give BlockBuddy minecraft:coal 4')
  if (!inv(bot).furnace) {
    if ((inv(bot).cobblestone || 0) < 8) await rcon('give BlockBuddy minecraft:cobblestone 16')
    await withTimeout(skills.run('craft', { item: 'furnace', count: 1 }), 90000, 'craft-furnace')
  }
  const rawItem = inv(bot).porkchop ? 'porkchop' : 'beef'
  const rSmelt = await withTimeout(skills.run('smelt', { item: rawItem, count: 2 }), 90000, 'smelt')
  const m5 = inv(bot)
  report('smelt-烤肉', !!((m5.cooked_porkchop || 0) + (m5.cooked_beef || 0) >= 1),
    smeltNote + `cooked=${(m5.cooked_porkchop || 0) + (m5.cooked_beef || 0)} detail=${rSmelt.detail}`)

  // 6 营地: 给材料跑 camp, 查墙/标记
  await F(bx - 8, y, bz - 8, bx + 8, y + 6, bz + 8, 'air')
  await rcon(`tp BlockBuddy ${bx} ${y} ${bz}`); await sleep(800)
  for (const g of ['cobblestone 64', 'birch_planks 64', 'white_wool 3', 'stick 8', 'cooked_beef 16', 'crafting_table 1', 'torch 16']) {
    await rcon('give BlockBuddy minecraft:' + g)
  }
  await sleep(800)
  const rCamp = await withTimeout(skills.run('camp', {}), 120000, 'camp')
  await sleep(1000)
  let walls = 0, torches = 0, chests = 0
  const p0 = bot.entity.position.floored()
  for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) for (let dy = 0; dy < 3; dy++) {
    const b = bot.blockAt(p0.offset(dx, dy, dz))
    if (!b) continue
    if (/cobblestone|dirt|planks/.test(b.name) && dy < 2) walls++
    if (b.name === 'torch' || b.name === 'wall_torch') torches++
    if (b.name === 'chest') chests++
  }
  const campMarked = (mem.places || []).some(p => p.category === 'survival_base')
  report('camp-营地', walls >= 10 && campMarked, `walls=${walls} torches=${torches} chests=${chests} marked=${campMarked} detail=${rCamp.detail}`)

  // 7 睡觉: 夜里给床 sleep 跳夜
  await rcon('clear BlockBuddy'); await sleep(400)
  const sx = bx + 48, sz = bz + 48 // 换空地睡, 不在营地墙里放床
  await F(sx - 4, y - 1, sz - 4, sx + 4, y - 1, sz + 4, 'grass_block')
  await F(sx - 4, y, sz - 4, sx + 4, y + 4, sz + 4, 'air')
  await rcon(`forceload add ${sx - 16} ${sz - 16} ${sx + 16} ${sz + 16}`)
  await rcon(`tp BlockBuddy ${sx} ${y} ${sz}`); await sleep(1200)
  await rcon('give BlockBuddy minecraft:white_bed 1')
  await rcon('time set night'); await sleep(1500)
  const tod0 = bot.time.timeOfDay
  const rSleep = await withTimeout(skills.run('sleep', {}), 60000, 'sleep')
  await sleep(1000)
  const tod1 = bot.time.timeOfDay
  report('sleep-睡觉跳夜', rSleep.ok && (tod1 < 12500 || tod1 >= 23500), `tod=${tod0}->${tod1} detail=${rSleep.detail}`)

  const pass = results.filter(r => r.pass).length
  console.log(`ACCEPT SUMMARY ${pass}/${results.length} PASS`)
  console.log('ACCEPT JSON ' + JSON.stringify(results))
  bot.quit(); setTimeout(() => process.exit(pass === results.length ? 0 : 2), 500)
}
main().catch(e => { console.log('FAIL harness ' + (e.stack || e.message)); process.exit(1) })
setTimeout(() => { console.log('FAIL harness 总超时'); process.exit(1) }, 900000)
