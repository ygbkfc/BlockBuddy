const fs = require('fs')
const f = 'D:\\ygb13\\Documents\\work\\muse-bot\\bot.js'
let t = fs.readFileSync(f, 'utf8')
if (!t.includes('[escape-first]')) {
  fs.copyFileSync(f, f + '.bak-escapefix')
  const anchor = '      await eatIfNeeded()\n      const hostile = nearestHostile'
  const insert = `      await eatIfNeeded()
      // [escape-first] 地下储备不够先 develop 回地面(合成木镐/垫柱), 不在洞里 hunt 空转饿死
      if (bot.entity.position.y < 55 && skills && !skillRunning) {
        const cooked = invCount(/^(cooked_|bread|baked_potato)/)
        if (cooked < 16) {
          slog('[escape-first] underground y=' + Math.round(bot.entity.position.y) + ' cooked=' + cooked + '/16 develop escape_up')
          skillRunning = true
          try {
            const r = await skills.run('develop', { target: 'diamond', minutes: 5 })
            slog('[escape-first] develop', JSON.stringify(r))
          } finally { skillRunning = false }
          continue
        }
      }
      const hostile = nearestHostile`
  if (!t.includes(anchor)) { console.log('MISS anchor'); process.exit(1) }
  t = t.replace(anchor, insert)
  fs.writeFileSync(f, t)
  console.log('patched survival escape-first')
} else console.log('already patched')
// 防杀兜底: 未捕获异常/拒绝只记日志不崩进程(EBUSY类错误曾直接杀死node)
let t3 = fs.readFileSync(f, 'utf8')
if (!t3.includes('[anti-kill]')) {
  const anchor3 = "bot.on('end'"
  const guard = `// [anti-kill] 异常兜底不退出, 面板负责断线后自动拉起
process.on('uncaughtException', e => { try { console.log('[anti-kill] uncaughtException 已兜底:', e && e.message) } catch {} })
process.on('unhandledRejection', e => { try { console.log('[anti-kill] unhandledRejection 已兜底:', e && e.message || e) } catch {} })
`
  if (t3.includes(anchor3)) {
    t3 = t3.replace(anchor3, guard + anchor3)
    fs.writeFileSync(f, t3)
    console.log('patched anti-kill guard')
  } else console.log('MISS anti-kill anchor')
}
// [default-role-survival] 默认角色自理: 旧生存循环不空手迎战/不抢石套前打猎(2026-12-16 监测: 空背包夜里迎战僵尸血19->1饿死循环)
let t4 = fs.readFileSync(f, 'utf8')
if (!t4.includes('[default-role-survival]')) {
  fs.copyFileSync(f, f + '.bak-defaultrole')
  const oldFight = "      const hostile = nearestHostile(isNight() ? 20 : 16)\n      if (hostile && bot.health >= 12 && bot.food > 6) { await fightHostile(hostile); continue }\n      if (hostile && (bot.health < 12 || bot.food <= 6)) { slog(\"[保命] 血量/饥饿低，避险不打怪 hp=\" + bot.health + \" food=\" + bot.food); await fleeHome(); await sleep(3000); continue }"
  const newFight = `      const hostile = nearestHostile(isNight() ? 20 : 16)
      // [default-role-survival] 打前判定: 石剑以上+血>=16+单个怪+非苦力怕才打, 否则技能 flee 拉开(空手迎战教训)
      if (hostile && hostile.dist < 12) {
        const hostileCount = Object.values(bot.entities).filter(en => en && en.position && en !== bot.entity && /^(zombie|skeleton|creeper|spider|phantom|witch|enderman|drowned|husk|stray)$/.test(en.name || '') && en.position.distanceTo(bot.entity.position) < 16).length
        const hasStoneSword = invCount(/^(stone|iron|diamond|netherite)_sword$/) > 0
        if (hasStoneSword && bot.health >= 16 && hostileCount <= 1 && hostile.entity.name !== 'creeper') { await fightHostile(hostile); continue }
        slog('[保命] 怪' + hostile.entity.name + 'x' + hostileCount + ' 血' + Math.round(bot.health) + ' 石剑' + (hasStoneSword ? '有' : '无') + ', 不硬打先逃')
        if (skills && !skillRunning) {
          skillRunning = true
          try { const r = await skills.run('flee', {}); slog('[保命] flee结果', JSON.stringify(r)) } finally { skillRunning = false }
        } else { await fleeHome(); await sleep(3000) }
        continue
      }`
  if (!t4.includes(oldFight)) { console.log('MISS fight gate anchor'); process.exit(1) }
  t4 = t4.replace(oldFight, newFight)
  // 没食物不抢在石套发育前打猎: develop 计划内含食物/石套顺序, 紧急饥饿<=12 上面已处理
  const oldHunt = "      if (!foodItems && bot.food < 18 && skills && !skillRunning) {"
  const newHunt = "      if (!foodItems && bot.food <= 12 && skills && !skillRunning) { // [default-role-survival] 饥饿>12先 develop 做石套, 不空手打猎送死"
  if (!t4.includes(oldHunt)) { console.log('MISS hunt gate anchor'); process.exit(1) }
  t4 = t4.replace(oldHunt, newHunt)
  // fightHostile 撤退线 8->12, 扣血先撤安全再吃
  t4 = t4.replace("if (bot.health < 8) { slog(`血量低 ${bot.health}，撤退回房子`); await fleeHome(); break }",
    "if (bot.health < 12) { slog(`血量低 ${bot.health}，撤退安全处吃东西回血`); await fleeHome(); await eatIfNeeded(); break } // [default-role-survival]")
  fs.writeFileSync(f, t4)
  console.log('patched default-role survival gates')
} else console.log('already patched default-role')
// 日志单写者: 面板捕获 stdout 写 bot.log, 机器人不再自己开流写同一文件(重复行+EBUSY崩溃)
let t2 = fs.readFileSync(f, 'utf8')
if (t2.includes("const logStream = fs.createWriteStream(process.env.MC_LOG_FILE")) {
  t2 = t2.replace("  const logStream = fs.createWriteStream(process.env.MC_LOG_FILE, { flags: 'a' })\n", '  const logStream = { write: () => {} } // panel captures stdout, single writer\n')
  fs.writeFileSync(f, t2)
  console.log('patched log single-writer')
}
