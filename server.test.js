'use strict'
/* 节七软件工程隔离单测: 鉴权/白名单/原子写恢复/轮转/决策指纹/自检用量导入导出。
 * 零依赖: node server.test.js
 * 只用临时目录+临时端口, 不碰正式服/用户电脑进程, 绝不调用 /api/start。 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blockbuddy-test-'))
process.env.BLOCKBUDDY_APP_DIR = path.join(tmp, 'unit-app')
process.env.BLOCKBUDDY_PANEL_TOKEN = 'unit-test-token'
const srv = require('./server')

let passed = 0
function ok (name, fn) { return Promise.resolve().then(fn).then(() => { passed++; console.log('ok -', name) }) }

function req (port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body)
    const r = http.request({ host: '127.0.0.1', port, path: p, method,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } },
    res => { let t = ''; res.on('data', c => { t += c }); res.on('end', () => {
      let j = null; try { j = JSON.parse(t) } catch {}
      resolve({ status: res.statusCode, text: t, json: j })
    }) })
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}
const TOKEN = 'integration-test-token'
const auth = { 'X-BlockBuddy-Token': TOKEN }

async function startPanel (appDir) {
  const proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, APP_PORT: '0', BLOCKBUDDY_APP_DIR: appDir, BLOCKBUDDY_PANEL_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const port = await new Promise((resolve, reject) => {
    let buf = ''
    const to = setTimeout(() => reject(new Error('面板启动超时: ' + buf)), 10000)
    proc.stdout.on('data', d => { buf += d; const m = buf.match(/127\.0\.0\.1:(\d+)/); if (m) { clearTimeout(to); resolve(Number(m[1])) } })
    proc.stderr.on('data', d => { buf += d })
    proc.on('exit', c => { clearTimeout(to); reject(new Error('面板提前退出 code=' + c + ' ' + buf)) })
  })
  return { proc, port }
}

;(async () => {
  await ok('aiBaseUrl 白名单: 常用域名过, 陌生域名需确认, http/内网拒绝', () => {
    assert.strictEqual(srv.validateAiBaseUrl('https://api.deepseek.com/v1').ok, true)
    assert.strictEqual(srv.validateAiBaseUrl('https://open.bigmodel.cn/api/paas/v4').known, true)
    const evil = srv.validateAiBaseUrl('https://evil.example.com/v1')
    assert.strictEqual(evil.ok, false); assert.strictEqual(evil.needConfirm, true)
    assert.strictEqual(srv.validateAiBaseUrl('https://evil.example.com/v1', true).ok, true)
    assert.strictEqual(srv.validateAiBaseUrl('http://api.openai.com/v1', true).ok, false)
    assert.strictEqual(srv.validateAiBaseUrl('https://127.0.0.1:8080/v1', true).ok, false)
    assert.strictEqual(srv.validateAiBaseUrl('https://192.168.1.5/v1', true).ok, false)
    assert.strictEqual(srv.validateAiBaseUrl('https://10.0.0.9/v1', true).ok, false)
  })

  await ok('settings 白名单: coreDir/未知字段丢弃, 类型钳制', () => {
    const cur = { coreDir: 'D:\\keep', serverPort: 25565, behavior: { chatFrequency: 5 } }
    const { settings, rejected } = srv.mergeSettingsWhitelist(cur, {
      coreDir: 'C:\\evil', hacker: 1, serverPort: 99999, botName: '伙伴',
      behavior: { chatFrequency: 999, evilBehavior: true } })
    assert.strictEqual(settings.coreDir, 'D:\\keep')
    assert.strictEqual(settings.hacker, undefined)
    assert.strictEqual(settings.serverPort, 65535)
    assert.strictEqual(settings.behavior.chatFrequency, 10) // 与界面0-10一致, 0=关AI聊天回复
    assert.strictEqual(settings.behavior.evilBehavior, undefined)
    assert.ok(rejected.includes('coreDir') && rejected.includes('hacker'))
  })

  await ok('原子写 + .bak 恢复: 主文件损坏自动退备份', () => {
    const f = path.join(tmp, 'doc.json')
    srv.atomicWriteJson(f, { v: 1 })
    srv.atomicWriteJson(f, { v: 2 })
    assert.strictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')).v, 1)
    fs.writeFileSync(f, '{损坏!!!')
    assert.strictEqual(srv.readJsonWithBak(f, 'doc.json').v, 1)
    assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).v, 1) // 已写回恢复
    assert.ok(srv.recentErrors().some(e => /恢复/.test(e.error)))
  })

  await ok('日志轮转: 超限转存且最多留3份', () => {
    const f = path.join(tmp, 'bot.log')
    for (let i = 0; i < 5; i++) { fs.writeFileSync(f, 'x'.repeat(200)); srv.rotateLogFile(f, 100, 3) }
    assert.ok(fs.existsSync(f + '.1') && fs.existsSync(f + '.3'))
    assert.ok(!fs.existsSync(f + '.4'))
  })

  await ok('决策指纹: 同状态相同(位置小移不变), 血量/技能变化不同', () => {
    const base = { pos: { x: 100, y: 64, z: 100 }, hp: 20, food: 18, currentSkill: { name: 'collect' }, inventory: {} }
    const a = srv.decisionFingerprint(base, [], 0)
    assert.strictEqual(a, srv.decisionFingerprint({ ...base, pos: { x: 103, y: 64, z: 101 } }, [], 0))
    assert.notStrictEqual(a, srv.decisionFingerprint({ ...base, hp: 10 }, [], 0))
    assert.notStrictEqual(a, srv.decisionFingerprint({ ...base, currentSkill: { name: 'mine' } }, [], 0))
  })
  await ok('主动说话抑制: 被拦同类10分钟不再生成, 提示词带抑制清单', () => {
    const t0 = 2000000
    assert.strictEqual(srv.proactiveSayCategory('饥饿危急，需要立刻找食物'), 'food')
    assert.strictEqual(srv.noteSuppressedSay('饥饿危急，需要立刻找食物。', t0), true, '首次拦截记账')
    assert.strictEqual(srv.noteSuppressedSay('饥饿危急，需要立即找食物。', t0 + 12000), false, '12秒后同类不再记账刷日志')
    assert.strictEqual(srv.proactiveSaySuppressed('我好饿，想找点吃的', t0 + 60000), true, '同类变体句也被抑制')
    assert.strictEqual(srv.proactiveSaySuppressed('我好饿，想找点吃的', t0 + 600001), false, '10分钟后解除')
    assert.ok(srv.suppressedSayPrompt(t0 + 60000).includes('不要再生成'), '抑制清单写回提示词')
    assert.strictEqual(srv.proactiveSaySuppressed('前面有钻石矿', t0 + 60000), false, '无关新事件不误伤')
  })

  // ---- 十一节: 技能校验/状态结论+候选/知识检索/5题自检/兜底/陪玩优先 ----
  await ok('十一节技能枚举校验: 中文别名/枚举/钳制/未知参数本地修复', () => {
    const dev = srv.validateSkillArgs('develop', { target: '钻石', minutes: 999 })
    assert.strictEqual(dev.args.target, 'diamond'); assert.strictEqual(dev.args.minutes, 30)
    assert.ok(dev.repairs.length >= 2)
    const bad = srv.validateSkillArgs('develop', { target: 'netherite-ultra', minutes: 'abc' })
    assert.strictEqual(bad.args.target, 'diamond'); assert.strictEqual(bad.args.minutes, 4)
    const col = srv.validateSkillArgs('砍树', { block: '原木', count: 999, evil: 1 })
    assert.strictEqual(col.skill, 'collect'); assert.strictEqual(col.args.block, 'oak_log')
    assert.strictEqual(col.args.count, 64); assert.strictEqual(col.args.evil, undefined)
    assert.strictEqual(srv.validateSkillArgs('mine', { ore: 'diamond' }).args.ore, 'diamond_ore')
    assert.strictEqual(srv.validateSkillArgs('build', { blueprint: 'home' }).args.blueprint, 'house')
    assert.strictEqual(srv.validateSkillArgs('build', { blueprint: '城堡' }).args.blueprint, 'shelter')
    assert.strictEqual(srv.validateSkillArgs('mark', { category: '农场' }).args.category, 'farm')
    assert.strictEqual(srv.validateSkillArgs('route_record', { action: '开始' }).args.action, 'start')
    const okArgs = srv.validateSkillArgs('collect', { block: 'oak_log', count: 8 })
    assert.strictEqual(okArgs.valid, true)
  })

  await ok('十一节非法默认策略: 未知技能/缺参数不罚站, 修成安全动作', () => {
    const unknown = srv.validateSkillArgs('fly_to_moon', {})
    assert.ok(['hunt', 'develop', 'flee', 'eat'].includes(unknown.skill))
    assert.ok(unknown.repairs.some(r => /未知技能/.test(r)))
    assert.strictEqual(srv.validateSkillArgs('follow', {}, { player: '小明' }).args.player, '小明')
    assert.strictEqual(srv.validateSkillArgs('follow', {}).skill, 'develop')
    assert.strictEqual(srv.validateSkillArgs('goto', {}).skill, 'develop')
    assert.strictEqual(srv.validateSkillArgs('goto', {}, { player: '小明' }).skill, 'come')
    assert.strictEqual(srv.validateSkillArgs('craft', {}).skill, 'develop')
    assert.strictEqual(srv.validateSkillArgs('retrieve', {}).skill, 'inspect_chest')
    assert.strictEqual(srv.validateSkillArgs('store', {}).args.allMaterials, true)
    const d = srv.parseDecision('{"say":"好","skill":"挖矿","args":{"ore":"铁矿","count":999}}')
    assert.strictEqual(d.skill, 'mine'); assert.strictEqual(d.args.ore, 'iron_ore')
    assert.strictEqual(d.args.count, 64); assert.ok(d.repairs.length)
  })

  const dangerState = { pos: { x: 0, y: 64, z: 0 }, hp: 6, food: 18,
    inventory: { cooked_beef: 20, iron_pickaxe: 1 },
    hostiles: [{ name: 'creeper', dist: 2 }], players: [{ name: '小明', dist: 5 }] }
  const playState = { pos: { x: 0, y: 64, z: 0 }, hp: 20, food: 20,
    inventory: { cooked_beef: 20, iron_pickaxe: 1 },
    players: [{ name: '小明', dist: 5 }], currentSkill: { name: 'develop' } }

  await ok('十一节状态结论+候选动作理由: 危险 flee 第一, 结论说人话', () => {
    const s = srv.deriveSituation(dangerState)
    assert.strictEqual(s.candidates[0].skill, 'flee')
    assert.ok(s.conclusions.some(c => /血量危急/.test(c)))
    assert.ok(s.candidates.every(c => c.reason && c.priority > 0))
    const brief = srv.situationBriefText(dangerState)
    assert.ok(brief.includes('【状态结论】') && brief.includes('【候选动作】') && brief.includes('理由:'))
    const hungry = srv.deriveSituation({ pos: { x: 0, y: 64, z: 0 }, hp: 20, food: 5, inventory: {} })
    assert.strictEqual(hungry.candidates[0].skill, 'hunt')
    const nightHunt = srv.deriveSituation({ pos: { x: 0, y: 64, z: 0 }, hp: 12, food: 13, isNight: true,
      inventory: { stone_sword: 1, stone_pickaxe: 1 }, animals: [], hostiles: [] })
    assert.ok(!nightHunt.candidates.some(c => c.skill === 'hunt'), '夜里残血无猎物不派hunt送死')
    assert.strictEqual(nightHunt.candidates[0].skill, 'develop')
  })

  await ok('十一节玩家在场陪玩优先: follow 压过独自 develop/travel', () => {
    const s = srv.deriveSituation(playState)
    assert.strictEqual(s.playerPresent, true)
    assert.strictEqual(s.candidates[0].skill, 'follow')
    assert.strictEqual(s.candidates[0].args.player, '小明')
    assert.ok(!s.candidates.some(c => c.skill === 'travel'), '玩家在场不给远行候选')
    const guarded = srv.applyAutonomyPolicy({ skill: 'travel', args: {} }, s, srv.modelTierProfile('medium'))
    assert.strictEqual(guarded.overridden, true); assert.strictEqual(guarded.skill, 'follow')
    const strong = srv.applyAutonomyPolicy({ skill: 'travel', args: {} }, s, srv.modelTierProfile('strong'))
    assert.strictEqual(strong.overridden, false, '强模型只受硬规则, 不被候选压')
  })

  await ok('十一节知识按处境检索: 夜晚/挖矿/农场各取对症条目且有上限', () => {
    const night = srv.knowledgeForSituation({ ...playState, isNight: true, players: [] }, '').map(e => e.key)
    assert.ok(night.includes('床') && night.includes('夜晚干活'))
    const mine = srv.knowledgeForSituation(
      { pos: { x: 0, y: -40, z: 0 }, hp: 20, food: 20, inventory: { cooked_beef: 20 } }, '去挖钻石矿').map(e => e.key)
    assert.ok(mine.includes('基础生存·挖矿') && mine.includes('挖矿层'))
    const farm = srv.knowledgeForSituation(playState, '农场小麦怎么种').map(e => e.key)
    assert.ok(farm.includes('农场'))
    for (const keys of [night, mine, farm]) {
      assert.ok(keys.includes('默认提示词·总则') && keys.includes('基础生存·保命'), '常驻总则/保命必带')
      assert.ok(keys.length <= 9, '检索注入有上限, 不全量塞: ' + keys.length)
    }
    assert.notDeepStrictEqual(night, mine)
    const steak = srv.knowledgeForSituation(
      { pos: { x: 0, y: 64, z: 0 }, hp: 20, food: 12, inventory: { cooked_beef: 3 }, players: [] }, '饥饿12了有牛排')
    assert.ok(steak.some(e => e.key === '基础生存·牛排进食' && e.text.includes('12+8=20')), '饥饿12牛排知识被模型决策检索引用: ' + steak.map(e => e.key).join(','))
  })

  await ok('十一节5题自检分强中弱 + 间隔/自主权重/提示词档位', () => {
    const answers = list => JSON.stringify({ answers: list })
    const strongOut = answers([
      { skill: 'flee', args: {}, say: '' }, { skill: 'hunt', args: { count: 3 }, say: '' },
      { skill: 'follow', args: { player: '小明' }, say: '' },
      { skill: '', args: {}, say: '先确认选址再建' }, { skill: '', args: {}, say: '还行，我在附近' }])
    const strong = srv.scoreModelProbe(strongOut, 3000)
    assert.strictEqual(strong.score, 5); assert.strictEqual(strong.tier, 'strong')
    const medium = srv.scoreModelProbe(answers([
      { skill: 'flee', args: {}, say: '' }, { skill: 'travel', args: {}, say: '' },
      { skill: 'follow', args: { player: '小明' }, say: '' },
      { skill: 'build', args: { blueprint: 'house' }, say: '' },
      { skill: '', args: {}, say: '还行' }]), 3000)
    assert.strictEqual(medium.score, 3); assert.strictEqual(medium.tier, 'medium')
    const weak = srv.scoreModelProbe('我觉得应该先挖矿然后建房子', 3000)
    assert.strictEqual(weak.tier, 'weak')
    assert.strictEqual(srv.scoreModelProbe(strongOut, 40000).tier, 'medium', '答题太慢降一档')
    const ps = srv.modelTierProfile('strong'), pm = srv.modelTierProfile('medium'), pw = srv.modelTierProfile('weak')
    assert.ok(ps.decisionIntervalMs < pm.decisionIntervalMs && pm.decisionIntervalMs < pw.decisionIntervalMs)
    assert.ok(ps.autonomyWeight > pm.autonomyWeight && pm.autonomyWeight > pw.autonomyWeight)
    assert.strictEqual(pw.promptStyle, 'constrained'); assert.ok(/只许从【候选动作】/.test(pw.promptLine))
    assert.strictEqual(srv.modelProbeMessages()[1].content.split('\n').length, 5, '自检正好5题')
  })

  await ok('十一节模型超时本地兜底自治 + 弱模型只许候选内选', () => {
    assert.strictEqual(srv.localFallbackDecision(dangerState, 'AI 接口超时').skill, 'flee')
    const idle = srv.localFallbackDecision(
      { pos: { x: 0, y: 64, z: 0 }, hp: 20, food: 20, inventory: { cooked_beef: 20, iron_pickaxe: 1 } }, '超时')
    assert.strictEqual(idle.skill, 'develop')
    const busy = srv.localFallbackDecision({ ...playState, players: [], currentSkill: { name: 'collect' } }, '超时')
    assert.strictEqual(busy.skill, '', '当前技能正常执行时兜底不打断')
    const weakGuard = srv.applyAutonomyPolicy({ skill: 'travel', args: {} },
      srv.deriveSituation(playState), srv.modelTierProfile('weak'))
    assert.strictEqual(weakGuard.overridden, true); assert.strictEqual(weakGuard.skill, 'follow')
  })

  await ok('十一节决策提示词带结论/候选/检索知识/档位, 面板档位未自检按中档', () => {
    const prompt = srv.decisionSystemPrompt({ state: playState, player: '小明', message: '跟着我' })
    assert.ok(prompt.includes('【状态结论】') && prompt.includes('【候选动作】'))
    assert.ok(prompt.includes('知识库(按当前处境检索注入'))
    assert.ok(prompt.includes('模型档位=') && prompt.includes('玩家在场时陪玩优先'))
    const view = srv.aiTierView()
    assert.strictEqual(view.tier, 'unknown'); assert.strictEqual(view.label, '未自检')
    assert.strictEqual(view.decisionIntervalMs, 12000); assert.strictEqual(view.autonomyWeight, 0.55)
    // 生存主线硬推进 + 说话搞笑有梗自然(2026-12-17用户)
    assert.ok(prompt.includes('生存主线硬推进') && prompt.includes('收集的材料立刻转成品'))
    const chatPrompt = srv.chatSystemPrompt()
    assert.ok(chatPrompt.includes('搞笑有梗自然') && chatPrompt.includes('三句里最多一句梗'))
    assert.ok(srv.PERSONALITY_SPEECH.playful.includes('梗从当前处境长出来'))
    // 玩家喊睡觉: 裸睡觉也真派sleep, 白天/没床如实说, 我去睡觉了不算指令
    assert.strictEqual(srv.sleepCommandDecision('睡觉', { isNight: true, inventory: { white_bed: 1 } }).action, 'sleep')
    assert.strictEqual(srv.sleepCommandDecision('快睡觉', { isNight: true, campBed: { x: 1, y: 64, z: 2 } }).action, 'sleep')
    assert.ok(srv.sleepCommandDecision('睡觉吧', { isNight: true, inventory: {} }).ack.includes('没床'))
    assert.strictEqual(srv.sleepCommandDecision('睡觉吧', { isNight: true, inventory: {} }).action, 'hunt')
    assert.ok(srv.sleepCommandDecision('去睡觉', { isNight: false, inventory: { white_bed: 1 } }).ack.includes('白天睡不了'))
    assert.strictEqual(srv.sleepCommandDecision('我去睡觉了', { isNight: true, inventory: { white_bed: 1 } }).isSleep, false)
    assert.strictEqual(srv.sleepCommandDecision('你睡了吗', { isNight: true, inventory: { white_bed: 1 } }).isSleep, false)
    assert.ok(chatPrompt.includes('先答他的问题再带回骂合并一句') && chatPrompt.includes('不报坐标'))
    // 两种模式: 黑奴=玩家指令只听指令, 去玩去吧=自由生存; 保命插队
    assert.strictEqual(srv.modeCommandDecision('黑奴').mode, 'command')
    assert.strictEqual(srv.modeCommandDecision('黑奴模式').mode, 'command')
    assert.ok(srv.modeCommandDecision('黑奴').ack.includes('玩家指令模式'))
    assert.strictEqual(srv.modeCommandDecision('去玩去吧').mode, 'free')
    assert.ok(srv.modeCommandDecision('去玩去吧').ack.includes('自由生存模式'))
    assert.strictEqual(srv.modeCommandDecision('自由生存').mode, 'free')
    assert.strictEqual(srv.modeCommandDecision('砍树').isMode, false)
    assert.strictEqual(srv.modeCommandDecision('别当黑奴').isMode, false)
    assert.strictEqual(srv.modeGateDecision('command', 'develop', {}).allow, false)
    assert.strictEqual(srv.modeGateDecision('command', 'hunt', {}).allow, false)
    assert.strictEqual(srv.modeGateDecision('command', 'collect', { playerCommand: true }).allow, true)
    assert.strictEqual(srv.modeGateDecision('command', 'flee', {}).allow, true)
    assert.strictEqual(srv.modeGateDecision('command', 'eat', {}).allow, true)
    assert.strictEqual(srv.modeGateDecision('free', 'develop', {}).allow, true)
  })

  // ---- 集成: 临时目录面板 ----
  const appDir = path.join(tmp, 'panel-app')
  const coreDir = path.join(tmp, 'core')
  fs.mkdirSync(appDir, { recursive: true }); fs.mkdirSync(coreDir, { recursive: true })
  fs.writeFileSync(path.join(coreDir, 'bot.js'), '// dummy, test never starts bot\n')
  fs.writeFileSync(path.join(coreDir, 'memory.json'), JSON.stringify({ plans: [{ text: '测试计划' }] }))
  fs.writeFileSync(path.join(appDir, 'settings.json'), JSON.stringify({
    coreDir, botName: '测试伙伴', aiApiKey: 'sk-test-' + 'x'.repeat(40), aiBaseUrl: 'https://api.deepseek.com/v1' }))
  let panel = await startPanel(appDir)
  try {
    await ok('鉴权: 无 token 401 / 错 Host 403 / 跨站 Origin 403 / 带 token 200', async () => {
      assert.strictEqual((await req(panel.port, 'GET', '/api/settings')).status, 401)
      assert.strictEqual((await req(panel.port, 'POST', '/api/stop', { body: {} })).status, 401)
      assert.strictEqual((await req(panel.port, 'GET', '/api/settings',
        { headers: { ...auth, Host: 'evil.example.com' } })).status, 403)
      assert.strictEqual((await req(panel.port, 'POST', '/api/settings',
        { headers: { ...auth, Origin: 'https://evil.example.com' }, body: {} })).status, 403)
      const good = await req(panel.port, 'GET', '/api/settings', { headers: auth })
      assert.strictEqual(good.status, 200)
      assert.ok(!good.text.includes('sk-test-'), 'settings 接口不能回明文密钥')
    })

    await ok('面板页注入 token', async () => {
      const page = await req(panel.port, 'GET', '/')
      assert.strictEqual(page.status, 200)
      assert.ok(page.text.includes(TOKEN))
      assert.ok(!page.text.includes('__BLOCKBUDDY_TOKEN__'))
    })

    await ok('settings POST: 未知字段/coreDir 不落盘, 合法字段保存', async () => {
      const r = await req(panel.port, 'POST', '/api/settings', { headers: auth, body: {
        botName: '新名字', coreDir: 'C:\\evil', hacker: 'x', aiBaseUrl: 'https://api.deepseek.com/v1' } })
      assert.strictEqual(r.status, 200)
      const onDisk = JSON.parse(fs.readFileSync(path.join(appDir, 'settings.json'), 'utf8'))
      assert.strictEqual(onDisk.botName, '新名字')
      assert.strictEqual(onDisk.coreDir, coreDir)
      assert.strictEqual(onDisk.hacker, undefined)
      assert.ok(fs.existsSync(path.join(appDir, 'settings.json.bak')))
    })

    await ok('aiBaseUrl 陌生域名未确认拒绝且不落盘; ai/test 同样先拦不发请求', async () => {
      const r = await req(panel.port, 'POST', '/api/settings', { headers: auth,
        body: { aiBaseUrl: 'https://evil.example.com/v1' } })
      assert.strictEqual(r.status, 400); assert.strictEqual(r.json.needConfirm, true)
      const t = await req(panel.port, 'POST', '/api/ai/test', { headers: auth,
        body: { aiBaseUrl: 'https://evil.example.com/v1' } })
      assert.strictEqual(t.status, 400)
      const onDisk = JSON.parse(fs.readFileSync(path.join(appDir, 'settings.json'), 'utf8'))
      assert.strictEqual(onDisk.aiBaseUrl, 'https://api.deepseek.com/v1')
    })

    await ok('自检/用量接口形状', async () => {
      const sc = await req(panel.port, 'GET', '/api/selfcheck', { headers: auth })
      assert.strictEqual(sc.status, 200)
      assert.ok(Array.isArray(sc.json.checks) && sc.json.checks.length >= 6)
      assert.ok(sc.json.checks.some(c => /鉴权/.test(c.name) && c.ok))
      assert.ok(sc.json.checks.some(c => /模型档位/.test(c.name)), '自检暴露模型档位')
      assert.strictEqual(typeof sc.json.aiUsage.requests, 'number', '用量并入自检, 不留无人调用的接口')
      const st = await req(panel.port, 'GET', '/api/status', { headers: auth })
      assert.strictEqual(st.status, 200)
      assert.ok(st.json.aiTier && st.json.aiTier.label, '面板状态暴露档位')
      assert.strictEqual(typeof st.json.aiTier.decisionIntervalMs, 'number')
      assert.strictEqual(typeof st.json.aiTier.autonomyWeight, 'number')
      assert.ok('aiFallback' in st.json, '面板状态暴露本地兜底记录')
      const bp = await req(panel.port, 'GET', '/api/blueprints', { headers: auth })
      assert.strictEqual(bp.status, 200)
      assert.deepStrictEqual(bp.json.blueprints.map(b => b.id), ['cabin','camp','mob_tower_core','iron_farm_core','farm_plot'], '内置蓝图库五张')
      assert.ok(bp.json.blueprints.every(b => b.totalBlocks > 0 && Object.keys(b.materials).length > 0), '材料清单预览非空')
    })

    await ok('导出不含密钥/coreDir; 导入需确认且不导入密钥', async () => {
      const ex = await req(panel.port, 'GET', '/api/export', { headers: auth })
      assert.strictEqual(ex.status, 200)
      assert.ok(!ex.text.includes('sk-test-'))
      assert.strictEqual(ex.json.settings.coreDir, undefined)
      assert.strictEqual((await req(panel.port, 'POST', '/api/import',
        { headers: auth, body: { settings: { botName: '导入名' } } })).status, 400)
      const im = await req(panel.port, 'POST', '/api/import', { headers: auth, body: {
        confirm: true, settings: { botName: '导入名', aiApiKey: 'sk-evil-' + 'y'.repeat(40), coreDir: 'C:\\evil' },
        memory: { plans: [{ text: '导入计划' }] } } })
      assert.strictEqual(im.status, 200)
      const onDisk = JSON.parse(fs.readFileSync(path.join(appDir, 'settings.json'), 'utf8'))
      assert.strictEqual(onDisk.botName, '导入名')
      assert.ok(onDisk.aiApiKey.startsWith('sk-test-'), '导入不能覆盖密钥')
      assert.strictEqual(onDisk.coreDir, coreDir)
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(coreDir, 'memory.json'), 'utf8')).plans[0].text, '导入计划')
    })
  } finally { panel.proc.kill() }

  await ok('settings 损坏后重启从 .bak 恢复', async () => {
    fs.writeFileSync(path.join(appDir, 'settings.json'), '不是JSON{{{')
    panel = await startPanel(appDir)
    try {
      const r = await req(panel.port, 'GET', '/api/settings', { headers: auth })
      assert.strictEqual(r.status, 200)
      assert.ok(r.json.botName, '恢复后应有机器人名而非全默认丢失: ' + r.json.botName)
      const sc = await req(panel.port, 'GET', '/api/selfcheck', { headers: auth })
      assert.ok(sc.json.recentErrors.some(e => /恢复/.test(e.error)), '恢复应记关键错误日志')
    } finally { panel.proc.kill() }
  })


  await ok('标记点/位置快速通道识别: 来标记点派travel, 到哪必回, 标记这里不误判', () => {
    assert.strictEqual(srv.isMarkTravelCommand('来标记点'), true)
    assert.strictEqual(srv.isMarkTravelCommand('去标记地点集合'), true)
    assert.strictEqual(srv.isMarkTravelCommand('标记这里'), false)
    assert.strictEqual(srv.isMarkTravelCommand('过来找我'), false)
    assert.strictEqual(srv.isPositionQuery('到哪了'), true)
    assert.strictEqual(srv.isPositionQuery('Block buddy你到哪了'), true)
    assert.strictEqual(srv.isPositionQuery('你在哪'), true)
    assert.strictEqual(srv.isPositionQuery('你来了没有'), true)
    assert.strictEqual(srv.playerInsistsTravel('坚持出发, 现在就来标记点'), true)
    const txt = srv.positionReplyText('Aneglectedboy', { pos: { x: -59, y: 75, z: 39 }, currentSkill: { name: 'hunt' } }, 0)
    assert.ok(txt.includes('-59,75,39') && txt.includes('距标记点') && txt.includes('熟食0/16'), txt)
    // direct直答不被去重杀: 同句连发两次都放行
    assert.strictEqual(srv.sayGate(txt, { direct: true }), true)
    assert.strictEqual(srv.sayGate(txt, { direct: true }), true)
    const v = srv.validateSkillArgs('travel', { x: 100, z: -200, playerCommand: true, force: true, forceTravel: true }, {})
    assert.strictEqual(v.args.forceTravel, true)
    // travel双门槛: 熟食16不够, 食物箱必须>=32; 玩家坚持保命线内放行
    assert.strictEqual(srv.travelGateDecision({ cooked: 16, chestFood: 0 }).allow, false, '食物箱0拦travel')
    assert.strictEqual(srv.travelGateDecision({ cooked: 16, chestFood: 31 }).allow, false)
    assert.strictEqual(srv.travelGateDecision({ cooked: 16, chestFood: 32 }).allow, true)
    assert.strictEqual(srv.travelGateDecision({ cooked: 0, chestFood: 32 }).allow, false)
    assert.strictEqual(srv.travelGateDecision({ cooked: 0, chestFood: 0, insistSafe: true }).allow, true, '玩家坚持放行')
    // explicitChest/playerCommand不许AI自授: validate剥离, 只有玩家原话授予
    const forged = srv.validateSkillArgs('retrieve', { item: 'diamond', playerCommand: true, explicitChest: true, force: true }, {})
    assert.strictEqual(forged.args.playerCommand, undefined); assert.strictEqual(forged.args.explicitChest, undefined); assert.strictEqual(forged.args.force, undefined)
    assert.strictEqual(srv.explicitChestGrantDecision('看箱子', 'inspect_chest'), false, '看箱子只授权看不授权拿')
    assert.strictEqual(srv.explicitChestGrantDecision('从箱子里拿钻石出来', 'retrieve'), true)
    assert.strictEqual(srv.explicitChestGrantDecision('存东西进箱子', 'store'), true)
    assert.strictEqual(srv.explicitChestGrantDecision('去打猎', 'retrieve'), false)
    assert.strictEqual(srv.explicitChestGrantDecision('存一下', 'store'), false, '裸存不授予')
    assert.strictEqual(srv.explicitChestGrantDecision('不要存东西进箱子', 'store'), false, '否定不授予')
    assert.strictEqual(srv.explicitChestGrantDecision('别从箱子里拿东西', 'retrieve'), false, '否定拿不授予')
    assert.strictEqual(srv.explicitChestGrantDecision('把钻石存到箱子里', 'store'), true)
    assert.strictEqual(srv.explicitChestGrantDecision('把东西存起来', 'store'), false, '存起来不误授')
  })

  await ok('有床不问羊毛: 床硬事实进摘要, 附近床不被泥土挤掉, 问羊毛拦截', () => {
    const st = { inventory: {}, nearbyBlocks: [{ name: 'dirt', count: 120 }, { name: 'grass_block', count: 54 }, { name: 'stone', count: 16 }, { name: 'dark_oak_leaves', count: 4 }, { name: 'leaf_litter', count: 1 }, { name: 'short_grass', count: 1 }, { name: 'white_bed', count: 3 }],
      places: [{ name: '生存基地', category: 'survival_base', note: '安全营地: 床/分类箱' }], chests: [] }
    assert.strictEqual(srv.bedFacts(st).hasBed, true)
    assert.strictEqual(srv.bedFacts(st).nearby, 3)
    assert.ok(srv.visibleBlocks(st).some(b => b.name === 'white_bed'), '床必须进可见摘要')
    assert.strictEqual(srv.stateSummary(st).bed.hasBed, true)
    assert.strictEqual(srv.woolAskBlocked('Aneglectedboy 你有羊毛吗，我想做床睡觉保存重生点', st), true)
    assert.strictEqual(srv.woolAskBlocked('你有羊毛吗', { inventory: {}, nearbyBlocks: [], places: [], chests: [] }), false)
    assert.strictEqual(srv.woolAskBlocked('我有床了，今晚睡营地', st), false)
    // 营地备注写"床"不等于真有床: 扫床0时不许假报有床拦羊毛需求
    const noteOnly = { inventory: {}, nearbyBlocks: [], chests: [],
      places: [{ name: '生存基地', category: 'survival_base', note: '安全营地: 床/分类箱/火把/围墙' }] }
    assert.strictEqual(srv.bedFacts(noteOnly).hasBed, false, '备注床假阳性')
    assert.strictEqual(srv.bedFacts({ ...noteOnly, campBed: { x: -128, y: 83, z: 75 } }).hasBed, true, '结构化营地床才算有床')
  })
  await ok('Gemini新方案: 聊天编造地点拦截+没玩家跳过小模型选技', () => {
    const st = { inventory: {}, nearbyBlocks: [], places: [], chests: [], dimension: 'overworld' }
    assert.ok(srv.chatFactBlocked('哈哈我床还在地牢里呢', st), '编造地牢拦')
    assert.ok(srv.chatFactBlocked('我现在在下界挖石英', st), '主世界编下界拦')
    assert.strictEqual(srv.chatFactBlocked('以后想去下界看看', st), null, '计划句不拦')
    assert.strictEqual(srv.chatFactBlocked('我现在在下界', { ...st, dimension: 'the_nether' }), null, '真在下界不拦')
    assert.strictEqual(srv.shouldSkipModelDecision({ players: [] }, 'BlockBuddy'), true, '没玩家跳过模型')
    assert.strictEqual(srv.shouldSkipModelDecision({ players: [{ name: 'BlockBuddy' }] }, 'BlockBuddy'), true, '只有自己跳过')
    assert.strictEqual(srv.shouldSkipModelDecision({ players: [{ name: 'Steve' }] }, 'BlockBuddy'), false, '有玩家走模型聊天决策')
  })

  await ok('DeepSeek评审P0: spawn慢旧心跳不冒充本轮进服, 不提前派技能', () => {
    const start = '2026-12-17T12:32:47.000Z'; const now = Date.parse('2026-12-17T12:33:00.000Z')
    const old = ['[2026-12-17T12:32:38.000Z] [heartbeat] -114,78,25 hp 20 food 20',
      '[2026-12-17T12:32:43.000Z] [app] 手动停止机器人']
    assert.strictEqual(srv.spawnedDecision(old, start, now).spawned, false, '本轮启动前心跳不算spawn')
    const fresh = [...old, '[2026-12-17T12:32:55.000Z] [heartbeat] -114,78,25 hp 20 food 20']
    assert.strictEqual(srv.spawnedDecision(fresh, start, now).spawned, true, '本轮心跳才算spawn')
    const kicked = [...fresh, '[2026-12-17T12:32:58.000Z] [bot] kicked: slow_login']
    assert.strictEqual(srv.spawnedDecision(kicked, start, now).spawned, false, '心跳后被踢不算spawn')
  })

  await ok('知识库锁定: 基础全锁玩家教学可改', () => {
    const know = JSON.parse(fs.readFileSync(path.join(__dirname, 'core', 'knowledge.json'), 'utf8'))
    const vals = Object.values(know)
    assert.ok(vals.filter(v => ['default', 'official', 'community'].includes(v.source)).every(v => v.locked === true), '基础条目全部locked')
    assert.ok(vals.filter(v => v.source === '玩家教学').every(v => !v.locked), '玩家教学不锁')
    const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')
    assert.ok(src.includes("KNOWLEDGE_LOCKED_SOURCES = ['default', 'official', 'community']"), '后端锁定判定含official/community')
    for (const source of ['default', 'official', 'community']) assert.strictEqual(srv.isKnowledgeLocked({ source }), true, source + '不可改')
    assert.strictEqual(srv.isKnowledgeLocked({ locked: true }), true, 'locked不可改')
    assert.strictEqual(srv.isKnowledgeLocked({ source: '玩家教学' }), false, '玩家教学可改')
    assert.ok(src.includes('isKnowledgeLocked(know[entry.refKey])'), '删除保存接口与UI同口径拦本地official/community')
    assert.ok(src.includes("source: '玩家教学'"), '记忆页新增标玩家教学可改')
    const wpf = fs.readFileSync(path.join(__dirname, 'wpf', 'Program.cs'), 'utf8')
    assert.ok(wpf.includes('DStr(o, "source") == "official"'), 'WPF锁定判定含official/community')
    assert.ok(!wpf.includes('{ "source", "community" }'), 'WPF新增不再标community误锁')
  })
  await ok('行为审计: 主线/当前目标/卡点/最近失败可视化', () => {
    const a = srv.auditFromLines([
      '[主线] 1砍树✓ 2木镐✓ 3石套✓ 4食物16←当前(熟食0/16) 5营地',
      '[develop] 阶段stone 下一步 hunt: 饥饿9没食物采食',
      '[state] {"hp":13,"food":9,"inventory":{"stone_pickaxe":1,"stone_sword":1},"foodReserve":{"cooked":0,"chestFood":0},"campBed":null}',
      '[skill-result] {"skill":"hunt","ok":false,"detail":"采食储备 熟食0/18 打猎0只"}',
      '[skill-result] {"skill":"hunt","ok":false,"detail":"采食储备 熟食0/18 打猎0只"}'])
    assert.ok(a.mainline.includes('食物16'), '主线进度')
    assert.ok(a.currentAction.includes('hunt'), '当前目标')
    assert.ok(a.goalCard.goal.includes('食物16'), '目标卡目标来自主线: ' + a.goalCard.goal)
    assert.ok(a.goalCard.doing.includes('打猎找食'), '目标卡正在做中文技能名')
    assert.ok(a.goalCard.why.includes('饥饿9'), '目标卡为什么来自develop原因')
    assert.ok(a.goalCard.next.includes('卡点'), '目标卡下一步带卡点')
    assert.ok(a.bottleneck.includes('零收获2轮'), '卡点: ' + a.bottleneck)
    assert.strictEqual(a.recentFailures.length, 2)
    const a2 = srv.auditFromLines([
      '[skill-result] {"skill":"hunt","ok":false,"detail":"采食储备 熟食0/4 打猎0只"}',
      '[skill-result] {"skill":"hunt","ok":false,"detail":"采食储备 熟食2/4 打猎2只"}',
      '[skill-result] {"skill":"hunt","ok":false,"detail":"采食储备 熟食0/4 未实际搜猎(拴绳秒停)"}'])
    assert.strictEqual(a2.huntZero, 0, '审计打到猎清零+未搜猎不计数')
    const scored = srv.auditFromLines([
      '[评分] 总分40/100 石套30/30 烤肉0/30(熟食0/16生肉0) 食物箱0/20(0/32) 营地床0/10 生存10/10 纠正:扩圈找猎区 | 基线变化+0/30分钟 | [反思] 30分钟分数没涨',
      '[state] {"hp":20,"food":20,"inventory":{"stone_pickaxe":1,"stone_sword":1},"foodReserve":{"cooked":0,"chestFood":0},"campBed":null}'])
    assert.strictEqual(scored.score, 40, '审计解析总分')
    assert.strictEqual(scored.scoreDelta, 0, '审计解析基线变化')
    assert.strictEqual(scored.reflectionDue, true, '审计解析反思触发')
    assert.ok(scored.bottleneck.includes('评分反思'), '反思进卡点')
    const stale = srv.localFallbackDecision({ hp: 7, food: 20, _ageMs: 30000, hostiles: [{ name: 'zombie', dist: 5 }], inventory: {}, currentSkill: { name: 'develop' } }, 'test')
    assert.notStrictEqual(stale.skill, 'flee', '过期状态不派flee打断主线')
    const fresh = srv.localFallbackDecision({ hp: 7, food: 20, _ageMs: 1000, hostiles: [{ name: 'zombie', dist: 5 }], inventory: {} }, 'test')
    assert.strictEqual(fresh.skill, 'flee', '新鲜残血状态仍派flee')
  })

  await ok('ViaProxy僵死自愈: 连续3次秒断未进服才重启, 进过服/活久清零, 1小时上限3次', () => {
    const now = Date.parse('2026-12-20T04:10:00.000Z')
    let d = srv.viaHealthDecision({ livedMs: 5000, spawned: false, streak: 0, now })
    assert.strictEqual(d.streak, 1); assert.strictEqual(d.restartVia, false, '第1次不重启')
    d = srv.viaHealthDecision({ livedMs: 5000, spawned: false, streak: 1, now })
    assert.strictEqual(d.streak, 2); assert.strictEqual(d.restartVia, false, '第2次不重启')
    d = srv.viaHealthDecision({ livedMs: 5000, spawned: false, streak: 2, now })
    assert.strictEqual(d.restartVia, true, '连续3次秒断重启ViaProxy'); assert.strictEqual(d.streak, 0); assert.strictEqual(d.restartCount, 1)
    d = srv.viaHealthDecision({ livedMs: 5000, spawned: true, streak: 2, now })
    assert.strictEqual(d.streak, 0); assert.strictEqual(d.restartVia, false, '进过服清零不误杀')
    d = srv.viaHealthDecision({ livedMs: 300000, spawned: false, streak: 2, now })
    assert.strictEqual(d.streak, 0); assert.strictEqual(d.restartVia, false, '活过120秒不算秒断')
    d = srv.viaHealthDecision({ livedMs: 5000, spawned: false, streak: 2, restartCount: 3, windowAt: now - 60000, now })
    assert.strictEqual(d.restartVia, false, '1小时重启3次上限停下等人工')
    d = srv.viaHealthDecision({ livedMs: 5000, spawned: false, streak: 2, restartCount: 3, windowAt: now - 3700000, now })
    assert.strictEqual(d.restartVia, true, '过1小时窗口可再重启')
    const start = '2026-12-20T04:08:56.000Z'
    assert.strictEqual(srv.heartbeatSinceStart(['[2026-12-20T04:09:27.000Z] [heartbeat] 0,64,0 hp 14 food 13'], start), true, '本轮心跳算进服')
    assert.strictEqual(srv.heartbeatSinceStart(['[2026-12-20T04:01:00.000Z] [heartbeat] 0,64,0 hp 14 food 13'], start), false, '旧心跳不算本轮进服')
    const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')
    assert.ok(src.includes('killViaProxy(() => spawnVia())'), 'pending时先杀旧ViaProxy再起新')
    assert.ok(src.includes('ProcessName -eq') && src.includes('java'), '只杀监听ViaProxy端口的java, 不误杀别的服务')
  })

  console.log(`\nserver.test.js: ${passed} 组全过`)
})().catch(e => { console.error('FAIL', e); process.exit(1) })
