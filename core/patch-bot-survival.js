const fs = require('fs')
const f = process.env.BLOCKBUDDY_BOT_JS || require('path').join(__dirname, 'bot.js')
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
// [night-hunt-gate] 夜里没石剑不绕过主线远猎(2026-12-17 13:56饥饿9夜猎被蜘蛛追死):
// 核心生存循环饥饿<=12曾直接派 hunt, 与 develop 夜躲规则打架; 改派 develop 统一决策
// (猎物在手边主线会近猎, 没猎物躲藏等天亮, 饥饿<=6紧急仍可打猎)。
let t5 = fs.readFileSync(f, 'utf8')
if (!t5.includes('[night-hunt-gate]')) {
  fs.copyFileSync(f, f + '.bak-nighthunt')
  const oldCoreHunt = "          try { const r = await skills.run('hunt', { count: 3 }); slog('[保命] 打猎结果', JSON.stringify(r)); if (!r.ok) await sleep(10000) } finally { skillRunning = false }"
  const newCoreHunt = "          try { const nightNoSword = isNight() && bot.food > 6 && invCount(/^(stone|iron|diamond|netherite)_sword$/) === 0; const r = nightNoSword ? await skills.run('develop', { target: 'diamond', minutes: 4 }) : await skills.run('hunt', { count: 3 }); slog('[保命] ' + (nightNoSword ? '夜里没石剑改主线躲藏/近猎' : '打猎') + '结果', JSON.stringify(r)); if (!r.ok) await sleep(10000) } finally { skillRunning = false } // [night-hunt-gate]"
  if (!t5.includes(oldCoreHunt)) { console.log('MISS night hunt core anchor'); process.exit(1) }
  t5 = t5.replace(oldCoreHunt, newCoreHunt)
  const oldFoodHunt = "        try { const r = await skills.run('hunt', { count: 3 }); slog('[食物] 打猎结果', JSON.stringify(r)); if (!r.ok) await sleep(10000) } finally { skillRunning = false }"
  const newFoodHunt = "        try { const nightNoSword = isNight() && bot.food > 6 && invCount(/^(stone|iron|diamond|netherite)_sword$/) === 0; const r = nightNoSword ? await skills.run('develop', { target: 'diamond', minutes: 4 }) : await skills.run('hunt', { count: 3 }); slog('[食物] ' + (nightNoSword ? '夜里没石剑改主线躲藏/近猎' : '打猎') + '结果', JSON.stringify(r)); if (!r.ok) await sleep(10000) } finally { skillRunning = false } // [night-hunt-gate]"
  if (!t5.includes(oldFoodHunt)) { console.log('MISS night hunt food anchor'); process.exit(1) }
  t5 = t5.replace(oldFoodHunt, newFoodHunt)
  // 没床日志25秒刷一次没用: 5分钟记一次, 主线天亮凑羊毛做床
  const oldNoBed = "  if (!bed) { slog('[床] 还没床，先收集羊毛做床'); return false }"
  const newNoBed = "  if (!bed) { if (!globalThis.__bbNoBedLogAt || Date.now() - globalThis.__bbNoBedLogAt > 300000) { globalThis.__bbNoBedLogAt = Date.now(); slog('[床] 还没实床, 夜里先躲藏天亮凑羊毛做床放营地') } return false } // [night-hunt-gate]"
  if (!t5.includes(oldNoBed)) { console.log('MISS no-bed log anchor'); process.exit(1) }
  t5 = t5.replace(oldNoBed, newNoBed)
  fs.writeFileSync(f, t5)
  console.log('patched night-hunt gate')
} else console.log('already patched night-hunt gate')
// 日志单写者: 面板捕获 stdout 写 bot.log, 机器人不再自己开流写同一文件(重复行+EBUSY崩溃)
let t2 = fs.readFileSync(f, 'utf8')
if (t2.includes("const logStream = fs.createWriteStream(process.env.MC_LOG_FILE")) {
  t2 = t2.replace("  const logStream = fs.createWriteStream(process.env.MC_LOG_FILE, { flags: 'a' })\n", '  const logStream = { write: () => {} } // panel captures stdout, single writer\n')
  fs.writeFileSync(f, t2)
  console.log('patched log single-writer')
}

// [camp-bed-gate] 床只放营地: 有营地标记时不在出生点/野外随地放床聊天, 回营地32格内才放并记坐标
let t6 = fs.readFileSync(f, 'utf8')
if (!t6.includes('[camp-bed-gate]')) {
  fs.copyFileSync(f, f + '.bak-campbed')
  const oldBase = "    const base = houseOrigin || homePos || bot.entity.position"
  const newBase = `    const campPlace = (memory.places || []).find(p => p && p.category === 'survival_base') // [camp-bed-gate]
    if (campPlace && Math.hypot(campPlace.x - bot.entity.position.x, campPlace.z - bot.entity.position.z) > 32) {
      if (!globalThis.__bbCampBedLogAt || Date.now() - globalThis.__bbCampBedLogAt > 300000) {
        globalThis.__bbCampBedLogAt = Date.now()
        slog('[床] 背包有床但离营地' + Math.round(Math.hypot(campPlace.x - bot.entity.position.x, campPlace.z - bot.entity.position.z)) + '格, 带回营地再放, 不随地放床')
      }
      return null
    }
    const base = campPlace ? { x: campPlace.x, y: campPlace.y || bot.entity.position.y, z: campPlace.z } : (houseOrigin || homePos || bot.entity.position)`
  if (!t6.includes(oldBase)) { console.log('MISS camp bed anchor'); process.exit(1) }
  t6 = t6.replace(oldBase, newBase)
  fs.writeFileSync(f, t6)
  console.log('patched camp-bed gate')
} else console.log('already patched camp-bed gate')

// [lowhp-hunt-gate] 残血不打猎: 核心循环饥饿派 hunt 时血<=8改 develop 躲藏回血
let t7 = fs.readFileSync(f, 'utf8')
if (!t7.includes('[lowhp-hunt-gate]')) {
  const oldGate = "const nightNoSword = isNight() && bot.food > 6 && invCount(/^(stone|iron|diamond|netherite)_sword$/) === 0"
  const newGate = "const nightNoSword = bot.health <= 8 || (isNight() && bot.food > 6 && invCount(/^(stone|iron|diamond|netherite)_sword$/) === 0); // [lowhp-hunt-gate]"
  if (!t7.includes(oldGate)) { console.log('lowhp hunt gate already applied variant, skip') }
  t7 = t7.split(oldGate).join(newGate)
  fs.writeFileSync(f, t7)
  console.log('patched lowhp hunt gate')
} else console.log('already patched lowhp hunt gate')

// [lowhp-syntax-repair] 修复注释吞掉同行后续代码
let t8 = fs.readFileSync(f, 'utf8')
if (t8.includes('// [lowhp-hunt-gate]; const r =')) {
  t8 = t8.split('// [lowhp-hunt-gate]; const r =').join('; const r = // [lowhp-syntax-repair]\n          ')
  fs.writeFileSync(f, t8)
  console.log('repaired lowhp syntax')
}

// [enderman-neutral-gate] 末影人中立: 6格外没惹它不逃(2026-12-17重生悬崖边8.7格反复flee卡住)
let t9 = fs.readFileSync(f, 'utf8')
if (!t9.includes('[enderman-neutral-gate]')) {
  const oldGate = "      if (hostile && hostile.dist < 12) {"
  const newGate = "      if (hostile && hostile.dist < 12 && !(hostile.entity.name === 'enderman' && hostile.dist >= 6 && bot.health > 12)) { // [enderman-neutral-gate] 末影人6格外中立不逃不看它"
  if (!t9.includes(oldGate)) { console.log('MISS enderman gate anchor'); process.exit(1) }
  t9 = t9.replace(oldGate, newGate)
  fs.writeFileSync(f, t9)
  console.log('patched enderman neutral gate')
} else console.log('already patched enderman neutral gate')

// [flee-stuck-suppress] 悬崖卡住冷却躲藏时保命循环等20秒再评估, 不2.5秒一轮反复派flee刷屏占主线
// (2026-12-17 21:50重生悬崖-115,78,24僵尸7.2格够不着, flee partial冷却被反复派发)
let t10 = fs.readFileSync(f, 'utf8')
if (!t10.includes('[flee-stuck-suppress]')) {
  const oldFlee = "try { const r = await skills.run('flee', {}); slog('[保命] flee结果', JSON.stringify(r)) } finally { skillRunning = false }"
  const newFlee = "try { const r = await skills.run('flee', {}); slog('[保命] flee结果', JSON.stringify(r)); if (r && r.verdict === 'partial' && /冷却躲藏/.test(r.detail || '')) { slog('[保命] 悬崖卡住怪够不着, 躲藏等20秒再评估不反复派flee'); await sleep(20000) } } finally { skillRunning = false } // [flee-stuck-suppress]"
  if (!t10.includes(oldFlee)) { console.log('MISS flee stuck suppress anchor'); process.exit(1) }
  t10 = t10.replace(oldFlee, newFlee)
  fs.writeFileSync(f, t10)
  console.log('patched flee stuck suppress')
} else console.log('already patched flee stuck suppress')

// [develop-backoff] develop失败/被任务锁拒绝退避5秒, 不紧循环每秒上千次派发刷日志(2026-12-18 00:17真机)
let t11 = fs.readFileSync(f, 'utf8')
if (!t11.includes('[develop-backoff]')) {
  const oldDev = "          slog('[发育] develop 结果', JSON.stringify(r))"
  const newDev = "          slog('[发育] develop 结果', JSON.stringify(r)); if (!r.ok) await sleep(5000) // [develop-backoff] 失败退避不紧循环"
  if (!t11.includes(oldDev)) { console.log('MISS develop backoff anchor'); process.exit(1) }
  t11 = t11.replace(oldDev, newDev)
  fs.writeFileSync(f, t11)
  console.log('patched develop backoff')
} else console.log('already patched develop backoff')
