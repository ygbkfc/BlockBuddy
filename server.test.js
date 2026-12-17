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
    assert.strictEqual(settings.behavior.chatFrequency, 60)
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
      const u = await req(panel.port, 'GET', '/api/usage', { headers: auth })
      assert.strictEqual(u.status, 200)
      assert.strictEqual(typeof u.json.usage.requests, 'number')
      const st = await req(panel.port, 'GET', '/api/status', { headers: auth })
      assert.strictEqual(st.status, 200)
      assert.ok(st.json.aiTier && st.json.aiTier.label, '面板状态暴露档位')
      assert.strictEqual(typeof st.json.aiTier.decisionIntervalMs, 'number')
      assert.strictEqual(typeof st.json.aiTier.autonomyWeight, 'number')
      assert.ok('aiFallback' in st.json, '面板状态暴露本地兜底记录')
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

  console.log(`\nserver.test.js: ${passed} 组全过`)
})().catch(e => { console.error('FAIL', e); process.exit(1) })
