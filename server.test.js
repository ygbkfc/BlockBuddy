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
      const u = await req(panel.port, 'GET', '/api/usage', { headers: auth })
      assert.strictEqual(u.status, 200)
      assert.strictEqual(typeof u.json.usage.requests, 'number')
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
