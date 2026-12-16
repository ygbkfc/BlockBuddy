'use strict'
/* BlockBuddy 复杂地形流畅度复测: 隔离服 25599, 不碰正式服。
 * 场景: 爬山台阶/绕墙缺口/围困挖出/游泳水道/穿隧道/连挖原木/矿脉挖煤。
 * 4Hz 采样位置测耗时/移动占比/停滞>=2s。 */
const mineflayer = require('mineflayer')
const { pathfinder, Movements } = require('mineflayer-pathfinder')
const net = require('net')
const fs = require('fs')
const HOST = '127.0.0.1', PORT = 25599
const sleep = ms => new Promise(r => setTimeout(r, ms))
const T0 = Date.now()
const ts = () => ((Date.now() - T0) / 1000).toFixed(1) + 's'
const lines = []
function log (m) { const s = `[${ts()}] ${m}`; console.log(s); lines.push(s) }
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
const samples = []; let curSkill = 'none'
function startSampler (bot) {
  let last = null
  setInterval(() => {
    if (!bot.entity) return
    const p = bot.entity.position; const now = Date.now()
    const speed = last ? p.distanceTo(last.p) / ((now - last.t) / 1000) : 0
    samples.push({ t: now, x: p.x, y: p.y, z: p.z, speed, skill: curSkill })
    last = { p: p.clone(), t: now }
  }, 250)
}
function analyze (skill, tStart, tEnd) {
  const s = samples.filter(x => x.t >= tStart && x.t <= tEnd && x.skill === skill)
  if (s.length < 2) return { samples: s.length }
  const speeds = s.map(x => x.speed)
  const moving = speeds.filter(v => v > 0.5).length
  let stalls = 0, run = 0
  for (const x of s.slice(4, -4)) { if (x.speed < 0.1) { run++; if (run === 8) stalls++ } else run = 0 }
  const dist = s.reduce((a, x, i) => i ? a + Math.hypot(x.x - s[i - 1].x, x.z - s[i - 1].z) : a, 0)
  return { seconds: ((tEnd - tStart) / 1000).toFixed(1), distBlocks: dist.toFixed(1),
    avgSpeed: (dist / ((tEnd - tStart) / 1000)).toFixed(2), movingPct: Math.round(moving / s.length * 100),
    stalls2s: stalls, maxSpeed: Math.max(...speeds).toFixed(2) }
}
const results = []
async function runSkill (skills, label, name, args) {
  curSkill = label; const t0 = Date.now()
  log(`▶ ${label} ${name} ${JSON.stringify(args)}`)
  const r = await skills.run(name, args)
  const a = analyze(label, t0, Date.now())
  log(`✔ ${label} ok=${r.ok} 「${r.detail}」 ${JSON.stringify(a)}`)
  results.push({ name: label, ok: r.ok, detail: r.detail, ...a }); curSkill = 'none'
  return r
}
async function main () {
  const bot = mineflayer.createBot({ host: HOST, port: PORT, username: 'BlockBuddy', version: '1.21.4', auth: 'offline' })
  bot.loadPlugin(pathfinder)
  await new Promise(r => bot.once('spawn', r)); await sleep(2000)
  const skills = require('./skills').attach(bot, { log: m => log('  ' + m) })
  startSampler(bot)
  await rcon('difficulty easy'); await rcon('gamerule doMobSpawning false')
  await rcon('gamerule keepInventory true'); await rcon('time set day')
  await rcon('gamemode survival BlockBuddy'); await rcon('clear BlockBuddy')
  await rcon('effect give BlockBuddy saturation 2 10'); await rcon('effect give BlockBuddy regeneration 3 10')
  const sp = bot.entity.position.floored()
  const bx = sp.x + 300, bz = sp.z + 300
  await rcon(`tp BlockBuddy ${bx} ${sp.y + 2} ${bz}`); await sleep(1500)
  const bp = bot.entity.position.floored(); const y = bp.y
  log(`起点 ${bp} 地面y=${y}`)
  await rcon('give BlockBuddy stone_pickaxe 1'); await rcon('give BlockBuddy stone_axe 1')
  await rcon('give BlockBuddy stone_sword 1'); await rcon('give BlockBuddy cooked_beef 4')
  const F = (x1, y1, z1, x2, y2, z2, b) => rcon(`fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} ${b}`)
  // 清场: 沿途走廊清掉旧结构
  await F(bx - 5, y, bz - 15, bx + 110, y + 15, bz + 15, 'air')
  await sleep(500)

  // 1. 爬山: 8级台阶上山顶平台, 再下来
  for (let i = 0; i < 8; i++) await F(bx + 6 + i, y, bz - 2, bx + 6 + i, y + i, bz + 2, 'dirt')
  await F(bx + 14, y, bz - 2, bx + 20, y + 7, bz + 2, 'dirt')
  await runSkill(skills, 'hill-up', 'goto', { x: bx + 17, y: y + 8, z: bz })
  await runSkill(skills, 'hill-down', 'goto', { x: bx + 2, y, z: bz })

  // 2. 绕墙: 3高墙横贯, 缺口在 z+8 偏置, 目标墙后正前方
  await F(bx + 30, y, bz - 12, bx + 30, y + 2, bz + 12, 'stone')
  await F(bx + 30, y, bz + 8, bx + 30, y + 2, bz + 9, 'air')
  await runSkill(skills, 'wall-gap', 'goto', { x: bx + 38, y, z: bz })

  // 3. 围困挖出: 当前位置四周3高石墙封死, goto 墙外12格 (旧版卡8秒项)
  const p2 = bot.entity.position.floored()
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if (!dx && !dz) continue
    await F(p2.x + dx, p2.y, p2.z + dz, p2.x + dx, p2.y + 2, p2.z + dz, 'stone')
  }
  await runSkill(skills, 'boxed-escape', 'goto', { x: p2.x + 12, y: p2.y, z: p2.z })

  // 4. 游泳: 6宽2深水道横贯
  await F(bx + 55, y - 1, bz - 6, bx + 60, y, bz + 6, 'water')
  await runSkill(skills, 'swim', 'goto', { x: bx + 66, y, z: bz })

  // 5. 隧道: 石山体中间1x2隧道
  await F(bx + 72, y, bz - 4, bx + 82, y + 4, bz + 4, 'stone')
  await F(bx + 72, y, bz, bx + 82, y + 1, bz, 'air')
  await runSkill(skills, 'tunnel', 'goto', { x: bx + 88, y, z: bz })

  // 6. 连挖原木簇 8个
  for (let i = 0; i < 4; i++) {
    await F(bx + 92, y, bz + i * 2, bx + 92, y + 1, bz + i * 2, 'oak_log')
    await F(bx + 94, y, bz + i * 2, bx + 94, y + 1, bz + i * 2, 'oak_log')
  }
  await rcon(`tp BlockBuddy ${bx + 86} ${y + 2} ${bz}`); await sleep(2000)
  for (let i = 0; i < 4; i++) {
    await F(bx + 92, y, bz + i * 2, bx + 92, y + 1, bz + i * 2, 'oak_log')
    await F(bx + 94, y, bz + i * 2, bx + 94, y + 1, bz + i * 2, 'oak_log')
  }
  await sleep(1000)
  log('调试 collect前 pos=' + bot.entity.position + ' blockAtLog=' + (bot.blockAt(new (require('vec3').Vec3)(bx + 92, y, bz)) || {}).name + ' find=' + bot.findBlocks({ matching: bot.registry.blocksByName.oak_log.id, maxDistance: 48, count: 32 }).length)
  await runSkill(skills, 'collect-logs', 'collect', { block: 'oak_log', count: 8 })

  // 7. 矿脉: 石墙正面嵌6煤矿
  await F(bx + 100, y, bz - 4, bx + 100, y + 3, bz + 4, 'stone')
  for (let i = 0; i < 6; i++) await rcon(`setblock ${bx + 100} ${y + (i % 2)} ${bz - 3 + i} coal_ore`)
  await rcon(`tp BlockBuddy ${bx + 96} ${y + 2} ${bz}`); await sleep(2000)
  await F(bx + 100, y, bz - 4, bx + 100, y + 3, bz + 4, 'stone')
  for (let i = 0; i < 6; i++) await rcon(`setblock ${bx + 100} ${y + (i % 2)} ${bz - 3 + i} coal_ore`)
  await sleep(1000)
  log('调试 mine前 pos=' + bot.entity.position + ' blockAtOre=' + (bot.blockAt(new (require('vec3').Vec3)(bx + 100, y, bz - 3)) || {}).name + ' find=' + bot.findBlocks({ matching: bot.registry.blocksByName.coal_ore.id, maxDistance: 48, count: 32 }).length)
  await runSkill(skills, 'mine-coal', 'mine', { ore: 'coal_ore', count: 6 })

  const done = results.filter(r => r.ok).length
  log(`=== 汇总: ${done}/${results.length} 成功 ===`)
  for (const r of results) log(`  ${r.name}: ok=${r.ok} ${r.seconds || '?'}s 移动${r.movingPct ?? '-'}% 停滞${r.stalls2s ?? '-'} 均速${r.avgSpeed ?? '-'} 「${r.detail}」`)
  fs.writeFileSync('fluency-complex-report.json', JSON.stringify({ at: new Date().toISOString(), results }, null, 2))
  fs.writeFileSync('fluency-complex-log.txt', lines.join('\n'))
  bot.quit(); await sleep(1000); process.exit(0)
}
main().catch(e => { console.error('HARNESS ERROR', e); process.exit(1) })
