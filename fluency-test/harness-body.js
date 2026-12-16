'use strict'
/* BlockBuddy 身法/交通/标记/路线隔离验证: 隔离服 25599, 不碰正式服。
 * 潜行边缘不掉 / 搭路过沟 / 垫脚上高 / 坐船过水 / mark+places / route_record+route */
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const net = require('net')
const fs = require('fs')
const HOST = '127.0.0.1', PORT = 25599
const sleep = ms => new Promise(r => setTimeout(r, ms))
function rcon (cmd) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(25598, HOST)
    let buf = Buffer.alloc(0), authed = false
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
const results = []
function check (name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`)
  results.push({ name, ok, detail })
}
async function main () {
  const bot = mineflayer.createBot({ host: HOST, port: PORT, username: 'BlockBuddy', version: '1.21.4', auth: 'offline' })
  bot.loadPlugin(pathfinder)
  await new Promise(r => bot.once('spawn', r)); await sleep(2000)
  const memory = { places: [], routes: [], lessons: [] }
  const skills = require('./skills').attach(bot, {
    log: m => console.log('  ' + m),
    getMemory: () => memory,
    saveMemory: () => {}
  })
  await rcon('difficulty peaceful'); await rcon('gamerule doMobSpawning false')
  await rcon('gamerule keepInventory true'); await rcon('time set day')
  await rcon('gamemode survival BlockBuddy'); await rcon('clear BlockBuddy')
  await rcon('effect give BlockBuddy saturation 2 10'); await rcon('effect give BlockBuddy regeneration 3 10')
  const sp = bot.entity.position.floored()
  const bx = sp.x + 500, bz = sp.z + 500
  await rcon(`tp BlockBuddy ${bx} ${sp.y + 2} ${bz}`); await sleep(1500)
  const bp = bot.entity.position.floored(); const y = bp.y
  const F = (x1, y1, z1, x2, y2, z2, b) => rcon(`fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} ${b}`)
  await F(bx - 10, y, bz - 20, bx + 90, y + 20, bz + 20, 'air'); await sleep(500)

  // 1 潜行边缘: 高台边缘潜行前移不掉
  await F(bx, y + 9, bz - 2, bx + 6, y + 9, bz + 2, 'stone')
  await rcon(`tp BlockBuddy ${bx + 3} ${y + 11} ${bz}`); await sleep(1200)
  await bot.lookAt(bot.entity.position.offset(10, 0, 0), true)
  const yBefore = bot.entity.position.y
  const rSneak = await skills.run('sneak', { seconds: 4, forward: true })
  check('sneak-edge', bot.entity.position.y >= yBefore - 1,
    `${rSneak.detail} y ${yBefore.toFixed(1)}->${bot.entity.position.y.toFixed(1)}`)

  // 2 搭路过沟: 平台后 8 格沟, bridge 向 +x 搭 6 格
  await rcon('give BlockBuddy dirt 64')
  await F(bx + 10, y + 9, bz - 2, bx + 14, y + 9, bz + 2, 'stone')
  await rcon(`tp BlockBuddy ${bx + 13} ${y + 11} ${bz}`); await sleep(1200)
  const xBefore = bot.entity.position.x
  const rBridge = await skills.run('bridge', { distance: 6, dx: 1, dz: 0 })
  check('bridge-gap', rBridge.ok && bot.entity.position.x >= xBefore + 4 &&
    bot.entity.position.y >= y + 9,
    `${rBridge.detail} x ${xBefore.toFixed(1)}->${bot.entity.position.x.toFixed(1)}`)

  // 3 垫脚上高 3 格
  const yPillar = Math.floor(bot.entity.position.y)
  const rPillar = await skills.run('pillar', { height: 3 })
  check('pillar-up', rPillar.ok && Math.floor(bot.entity.position.y) >= yPillar + 2,
    `${rPillar.detail} y ${yPillar}->${Math.floor(bot.entity.position.y)}`)

  // 4 mark/places 多基地
  const rMark = await skills.run('mark', { name: '生电基地', note: '隔离测试' })
  const rPlaces = await skills.run('places', { query: '生电' })
  check('mark-places', rMark.ok && rPlaces.ok && rPlaces.detail.includes('tech_base') === false &&
    rPlaces.detail.includes('生电基地'), `${rMark.detail} | ${rPlaces.detail}`)

  // 5 route_record + route 复走(主世界短路线)
  await rcon(`tp BlockBuddy ${bx} ${y + 11} ${bz}`); await sleep(1000)
  await skills.run('route_record', { name: '隔离测试路线', action: 'start' })
  await skills.run('goto', { x: bx + 5, y: y + 10, z: bz })
  await skills.run('route_record', { name: '隔离测试路线', action: 'point' })
  await skills.run('goto', { x: bx + 5, y: y + 10, z: bz + 5 })
  const rRec = await skills.run('route_record', { name: '隔离测试路线', action: 'stop' })
  await rcon(`tp BlockBuddy ${bx} ${y + 11} ${bz}`); await sleep(1000)
  const rRoute = await skills.run('route', { name: '隔离测试路线' })
  check('route-record-replay', rRec.ok && rRoute.ok, `${rRec.detail} | ${rRoute.detail}`)

  // 6 坐船: 水池横贯, 储备达标 travel 过水
  await F(bx + 30, y - 1, bz - 8, bx + 55, y, bz + 8, 'water')
  await F(bx + 24, y - 1, bz - 2, bx + 29, y - 1, bz + 2, 'grass_block')
  await F(bx + 56, y - 1, bz - 2, bx + 70, y - 1, bz + 2, 'grass_block')
  await rcon(`tp BlockBuddy ${bx + 27} ${y + 1} ${bz}`); await sleep(1200)
  await rcon('give BlockBuddy cooked_beef 16'); await rcon('give BlockBuddy oak_planks 16')
  await sleep(500)
  const rTravel = await skills.run('travel', { x: bx + 65, z: bz, minutes: 2 })
  check('boat-travel', bot.entity.position.x > bx + 45,
    `${rTravel.detail} x=${bot.entity.position.x.toFixed(1)} target=${bx + 65}`)

  // 7 储备门槛: 清空熟食后 travel 应拦截
  await rcon('clear BlockBuddy cooked_beef'); await sleep(500)
  const xGate = bot.entity.position.x
  const rGate = await skills.run('travel', { x: bx + 200, z: bz, minutes: 0.2 })
  check('travel-reserve-gate', !rGate.ok && rGate.detail.includes('储备不足禁止远行'),
    `${rGate.detail} x ${xGate.toFixed(1)}->${bot.entity.position.x.toFixed(1)}`)

  const done = results.filter(r => r.ok).length
  console.log(`=== 汇总: ${done}/${results.length} 成功 ===`)
  fs.writeFileSync('body-harness-report.json', JSON.stringify({ at: new Date().toISOString(), results }, null, 2))
  bot.quit(); await sleep(1000); process.exit(done === results.length ? 0 : 2)
}
main().catch(e => { console.error('HARNESS ERROR', e); process.exit(1) })
