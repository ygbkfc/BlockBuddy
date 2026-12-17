'use strict'
/* memory-store + ai-url 单测: 统一写入防覆盖 / AI 地址绕过面
 * 零依赖直接跑: node core/memory-store.test.js (临时目录, 不碰真实 memory.json) */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const store = require('./memory-store')
const { validateAiBaseUrl } = require('./ai-url')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-memstore-'))
const file = path.join(dir, 'memory.json')
try {
  // 原子写 + .bak: 第二次写后 .bak 是上一版, 无 tmp 残留
  store.atomicWriteJson(file, { a: 1 })
  store.atomicWriteJson(file, { a: 2 })
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 })
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), { a: 1 })
  assert.strictEqual(fs.readdirSync(dir).filter(f => f.includes('.tmp-')).length, 0)
  console.log('ok 原子写+.bak, 无临时文件残留')

  // 主文件损坏退 .bak 并恢复写回
  fs.writeFileSync(file, '{坏了')
  assert.deepStrictEqual(store.readJsonDoc(file), { a: 1 })
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 })
  console.log('ok 主文件损坏自动退 .bak 恢复')

  // 三方合并: 面板先写 places, 机器人基于旧快照写 chests, 两边都不丢
  store.atomicWriteJson(file, { places: ['旧'], chests: [], lessons: ['x'] })
  const botBase = store.readJsonDoc(file) // 机器人加载快照
  store.updateJsonDoc(file, doc => { doc.places = ['面板新加的家']; doc.taught = ['主人教的'] })
  const botDoc = JSON.parse(JSON.stringify(botBase))
  botDoc.chests = [{ x: 1, y: 64, z: 2 }] // 机器人只改了 chests
  const merged = store.saveJsonDocMerged(file, botBase, botDoc)
  assert.deepStrictEqual(merged.places, ['面板新加的家'], '面板字段不被机器人旧快照冲掉')
  assert.deepStrictEqual(merged.taught, ['主人教的'], '面板新增字段保留')
  assert.deepStrictEqual(merged.chests, [{ x: 1, y: 64, z: 2 }], '机器人改动生效')
  assert.deepStrictEqual(merged.lessons, ['x'])
  console.log('ok 三方字段合并: 不同字段并发写互不覆盖')

  // 删除字段: 本次删掉的生效, 别人新增的不误删
  const base2 = store.readJsonDoc(file)
  store.updateJsonDoc(file, doc => { doc.newField = 1 })
  const doc2 = JSON.parse(JSON.stringify(base2)); delete doc2.lessons
  const merged2 = store.saveJsonDocMerged(file, base2, doc2)
  assert.strictEqual('lessons' in merged2, false)
  assert.strictEqual(merged2.newField, 1)
  console.log('ok 删字段生效且不误删他人新字段')

  // 同一字段两边都改: 后写者胜(已知取舍, 不假装能合并)
  const base3 = store.readJsonDoc(file)
  store.updateJsonDoc(file, doc => { doc.places = ['面板版'] })
  const doc3 = JSON.parse(JSON.stringify(base3)); doc3.places = ['机器人版']
  assert.deepStrictEqual(store.saveJsonDocMerged(file, base3, doc3).places, ['机器人版'])
  console.log('ok 同字段冲突后写者胜(已记录取舍)')

  // createMemoryFileStore: load/save 自动带快照合并
  const s = store.createMemoryFileStore(file)
  const loaded = s.load()
  store.updateJsonDoc(file, doc => { doc.panelOnly = true })
  loaded.botOnly = true
  const saved = s.save(loaded)
  assert.strictEqual(saved.panelOnly, true)
  assert.strictEqual(saved.botOnly, true)
  console.log('ok createMemoryFileStore 快照合并')

  // 交错 load: 先加载的文档后保存, 基准不能被中间的 load 刷新串掉
  const s2 = store.createMemoryFileStore(file)
  const early = s2.load()
  store.updateJsonDoc(file, doc => { doc.panelOnly = '面板改的' })
  s2.load() // 中间读一次(刷新文件指纹类操作), 不应影响 early 的合并基准
  early.botOnly = '机器人改的'
  const saved2 = s2.save(early)
  assert.strictEqual(saved2.panelOnly, '面板改的', '交错 load 后面板字段仍保留')
  assert.strictEqual(saved2.botOnly, '机器人改的')
  console.log('ok 交错 load 不串合并基准')

  // updateJsonDoc 返回 false 不写盘
  const before = fs.readFileSync(file, 'utf8')
  store.updateJsonDoc(file, () => false)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before)
  console.log('ok updateJsonDoc 可放弃写入')

  // ---- AI 地址绕过面 ----
  const okCases = [
    'https://api.openai.com/v1', 'https://api.deepseek.com/v1',
    'https://open.bigmodel.cn/api/paas/v4', 'https://api.openai.com./v1',
    'https://api.openai.com:443/v1'
  ]
  for (const u of okCases) assert.strictEqual(validateAiBaseUrl(u).ok, true, u)
  const needConfirm = [
    'https://evil.example.com/v1', 'https://api.openai.com.evil.com/v1',
    'https://xn--pi-6kc.openai.com/v1', // Unicode 同形域名 punycode, 不冒充白名单
    'https://8.8.8.8/v1'
  ]
  for (const u of needConfirm) {
    const r = validateAiBaseUrl(u)
    assert.strictEqual(r.ok, false, u); assert.strictEqual(r.needConfirm, true, u)
    assert.strictEqual(validateAiBaseUrl(u, true).ok, true, u + ' 确认后可过')
  }
  const hardReject = [ // 确认也不行: http/内网/凭据/非标端口/query
    'http://api.openai.com/v1', 'https://127.0.0.1/v1', 'https://127.1/v1',
    'https://2130706433/v1', 'https://0x7f000001/v1', 'https://0177.0.0.1/v1',
    'https://10.0.0.9/v1', 'https://192.168.1.5/v1', 'https://172.16.0.5/v1',
    'https://169.254.169.254/latest', 'https://100.64.0.5/v1', 'https://198.18.0.5/v1',
    'https://localhost/v1', 'https://localhost./v1', 'https://foo.localhost/v1',
    'https://nas.local/v1', 'https://intranet/v1', 'https://[::1]/v1',
    'https://[fe80::1]/v1', 'https://[fd00::1]/v1', 'https://[ff02::1]/v1',
    'https://[::ffff:127.0.0.1]/v1', 'https://[::ffff:192.168.1.1]/v1',
    'https://user:pass@api.openai.com/v1', 'https://api.openai.com:8443/v1',
    'https://api.openai.com/v1?next=http://evil', 'https://api.openai.com/v1#frag',
    'ftp://api.openai.com/v1', 'api.openai.com/v1', ''
  ]
  for (const u of hardReject) {
    assert.strictEqual(validateAiBaseUrl(u, true).ok, false, u + ' 应硬拒绝')
  }
  // 规范化: 尾点/默认端口/尾斜杠去掉, 拼 /chat/completions 不出岔
  assert.strictEqual(validateAiBaseUrl('https://api.openai.com.:443/v1/').url, 'https://api.openai.com/v1')
  console.log('ok AI 地址: 白名单/需确认/硬拒绝(内网IPv4+IPv6+映射+尾点+端口+凭据)全覆盖')

  console.log('memory-store.test.js 全部通过')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
