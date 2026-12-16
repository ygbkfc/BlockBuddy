// 隔离验证床跳夜: 夜里放床睡觉 -> 跳夜+重生点记录
const mineflayer = require('mineflayer')
const { pathfinder, Movements } = require('mineflayer-pathfinder')
const skillsLib = require('./skills.js')
const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25599, username: 'BlockBuddy', version: '1.21.4' })
bot.loadPlugin(pathfinder)
let skills
const cmd = c => new Promise(r => { bot.once('messagestr', () => r()); bot.chat(c); setTimeout(r, 800) })
bot.once('spawn', async () => {
  try {
    bot.pathfinder.setMovements(new Movements(bot))
    skills = skillsLib.createSkills(bot, console.log)
    await cmd('/gamemode survival BlockBuddy')
    await cmd('/tp BlockBuddy 0 80 0')
    await cmd('/fill -3 79 -3 3 79 3 stone')
    await cmd('/fill -3 80 -3 3 84 3 air')
    await cmd('/clear BlockBuddy')
    await cmd('/give BlockBuddy minecraft:white_bed 1')
    await cmd('/time set night')
    await new Promise(r => setTimeout(r, 2000))
    console.log('before tod', bot.time.timeOfDay, 'inv', bot.inventory.items().map(i => i.name).join(','))
    const r = await skills.run('sleep', {})
    console.log('sleep', JSON.stringify(r))
    console.log('after tod', bot.time.timeOfDay)
    console.log(r.ok && (bot.time.timeOfDay < 12500 || bot.time.timeOfDay >= 23500) ? 'BED PASS' : 'BED FAIL')
  } catch (e) { console.log('BED FAIL', e.message) }
  bot.quit(); setTimeout(() => process.exit(0), 500)
})
setTimeout(() => { console.log('BED FAIL timeout'); process.exit(1) }, 180000)
