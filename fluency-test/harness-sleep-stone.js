'use strict'
/* 短验收: 石套(挖石墙->石镐石剑) + 睡觉(双格放床跳夜)。隔离服 25599。 */
const mineflayer = require('mineflayer')
const { pathfinder, Movements } = require('mineflayer-pathfinder')
const net = require('net')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function rcon (cmd) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(25598, '127.0.0.1'); let buf = Buffer.alloc(0); let authed = false
    const pkt = (id, type, body) => {
      const b = Buffer.from(body + '\0\0'); const p = Buffer.alloc(12 + b.length)
      p.writeInt32LE(8 + b.length, 0); p.writeInt32LE(id, 4); p.writeInt32LE(type, 8); b.copy(p, 12); return p
    }
    sock.on('connect', () => sock.write(pkt(1, 3, 'bbtest')))
    sock.on('data', d => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0); if (buf.length < 4 + len) break
        const body = buf.slice(12, 4 + len - 2).toString(); buf = buf.slice(4 + len)
        if (!authed) { authed = true; sock.write(pkt(2, 2, cmd)) } else { sock.end(); resolve(body) }
      }
    })
    sock.on('error', reject); setTimeout(() => { sock.destroy(); reject(new Error('rcon timeout')) }, 10000)
  })
}
const inv = bot => { const m = {}; for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count; return m }
async function main () {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25599, username: 'BlockBuddy', version: '1.21.4', auth: 'offline' })
  bot.loadPlugin(pathfinder)
  await new Promise(r => bot.once('spawn', r)); await sleep(2000)
  bot.pathfinder.setMovements(new Movements(bot))
  let mem = { places: [] }
  const skills = require('./skills').attach(bot, { log: m => console.log('  ' + m), getMemory: () => mem, saveMemory: m => { mem = m } })
  await rcon('difficulty peaceful'); await rcon('time set day'); await rcon('gamemode survival BlockBuddy'); await rcon('clear BlockBuddy')
  const sp = bot.entity.position.floored()
  const bx = sp.x + 12000, bz = sp.z + 12000, y = 80
  const F = (x1, y1, z1, x2, y2, z2, b) => rcon(`fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} ${b}`)
  await rcon(`forceload add ${bx - 32} ${bz - 32} ${bx + 32} ${bz + 32}`)
  await F(bx - 16, y - 1, bz - 16, bx + 16, y - 1, bz + 16, 'grass_block')
  await F(bx - 16, y, bz - 16, bx + 16, y + 14, bz + 16, 'air')
  await F(bx + 3, y, bz - 6, bx + 5, y + 2, bz + 6, 'stone')
  await rcon(`tp BlockBuddy ${bx} ${y} ${bz}`); await sleep(1500)
  for (const g of ['wooden_pickaxe 1', 'stick 8', 'oak_planks 16', 'crafting_table 1']) await rcon('give BlockBuddy minecraft:' + g)
  await sleep(600)
  const rStone = await Promise.race([skills.run('collect', { block: 'stone', count: 12 }), sleep(120000).then(() => ({ ok: false, detail: 'timeout' }))])
  for (const item of ['stone_pickaxe', 'stone_sword']) {
    await Promise.race([skills.run('craft', { item, count: 1 }), sleep(90000).then(() => ({ ok: false, detail: 'timeout' }))])
  }
  const m = inv(bot)
  console.log(`${m.stone_pickaxe && m.stone_sword ? 'PASS' : 'FAIL'} stone-kit cobble=${m.cobblestone || 0} detail=${rStone.detail} inv=${JSON.stringify(m)}`)
  // 睡觉
  await rcon('clear BlockBuddy'); await sleep(400)
  await F(bx - 4, y, bz - 4, bx + 4, y + 4, bz + 4, 'air')
  await rcon(`tp BlockBuddy ${bx} ${y} ${bz}`); await sleep(800)
  await rcon('give BlockBuddy minecraft:white_bed 1')
  await rcon('time set night'); await sleep(1500)
  const tod0 = bot.time.timeOfDay
  const rSleep = await Promise.race([skills.run('sleep', {}), sleep(90000).then(() => ({ ok: false, detail: 'timeout' }))])
  await sleep(1000)
  const tod1 = bot.time.timeOfDay
  console.log(`${rSleep.ok && (tod1 < 12500 || tod1 >= 23500) ? 'PASS' : 'FAIL'} sleep tod=${tod0}->${tod1} detail=${rSleep.detail}`)
  bot.quit(); setTimeout(() => process.exit(0), 500)
}
main().catch(e => { console.log('FAIL harness ' + (e.stack || e.message)); process.exit(1) })
setTimeout(() => { console.log('FAIL 总超时'); process.exit(1) }, 600000)
