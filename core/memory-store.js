'use strict'
/* BlockBuddy 统一 JSON 写入通道 (memory.json / knowledge.json / settings.json 共用)
 * 背景: 面板(server.js)、技能库(skills.js 无回调时)、WPF 记忆页、机器人核心(bot.js)
 * 都写同一份 memory.json。以前各写各的: skills.js 是裸 writeFileSync(非原子、无备份),
 * 面板是整文档覆盖(基于旧快照, 会把机器人刚写的字段冲掉)。
 * 统一口径:
 *  1. 原子写: 同目录临时文件 + fsync + rename; 覆盖前当前可解析版本复制为 .bak。
 *  2. 读: 主文件损坏自动退 .bak / .bak-memorypage 并写回恢复。
 *  3. 字段合并防覆盖: save 时做三方合并(base=加载时快照, incoming=本次要存的文档,
 *     current=磁盘最新版)。只把相对 base 改动/删除的顶层字段应用到 current 上,
 *     没动过的字段保留磁盘最新版 —— 别人(面板/WPF/机器人)期间写的新字段不被冲掉。
 *     数组按整字段比较(改了的数组整体生效), 这是已知取舍: 同一字段两边同时改,
 *     后写者胜, 但不同字段互不覆盖。
 *  4. updateJsonDoc: 读最新 -> 改 -> 写, 一步完成, 适合面板侧小改动。
 * WPF 侧(Program.cs WriteJsonDoc)实现同一口径的原子写+.bak; 跨进程仍靠
 * "写前重读 + 字段合并" 收敛, 不引入锁文件(崩溃残留锁的风险比收益大)。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

function atomicWriteFile (file, text) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  try { // 当前版本能解析才进 .bak, 坏文件不覆盖好备份
    JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    fs.copyFileSync(file, file + '.bak')
  } catch {}
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.renameSync(tmp, file) } catch (e) { try { fs.unlinkSync(tmp) } catch {}; throw e }
}
function atomicWriteJson (file, doc) { atomicWriteFile(file, JSON.stringify(doc, null, 2)) }

// 读 JSON: 主文件损坏自动退 .bak(及旧 .bak-memorypage); 都坏才返回 null。onError(msg) 可选。
function readJsonWithBak (file, label, onError) {
  const note = m => { if (typeof onError === 'function') onError(m) }
  let mainErr = null
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch (e) { mainErr = e }
  if (mainErr && mainErr.code === 'ENOENT') return null
  for (const bak of [file + '.bak', file + '.bak-memorypage']) {
    try {
      const doc = JSON.parse(fs.readFileSync(bak, 'utf8').replace(/^\uFEFF/, ''))
      note(`${label || file} 主文件损坏(${mainErr.message}), 已从备份 ${path.basename(bak)} 恢复`)
      try { atomicWriteJson(file, doc) } catch (e) { note(`${label || file} 恢复写回失败: ${e.message}`) }
      return doc
    } catch {}
  }
  if (mainErr) note(`${label || file} 损坏且无可用备份(${mainErr.message}), 用默认值/空数据`)
  return null
}
function readJsonDoc (file, onError) {
  const doc = readJsonWithBak(file, path.basename(file), onError)
  return (doc && typeof doc === 'object' && !Array.isArray(doc)) ? doc : {}
}

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// 三方字段合并: 只把 incoming 相对 base 的改动应用到 current(磁盘最新版)
function mergeChangedKeys (base, incoming, current, opts) {
  if (!base || typeof base !== 'object') return clone(incoming) || {}
  const out = clone(current) || {}
  const inc = incoming || {}
  for (const k of Object.keys(inc)) {
    if (!sameValue(base[k], inc[k])) out[k] = clone(inc[k])
  }
  if (!(opts && opts.keepMissing)) { // keepMissing: 基准是磁盘快照时, 缺字段不算删除
    for (const k of Object.keys(base)) {
      if (!(k in inc)) delete out[k] // 本次明确删掉的字段
    }
  }
  return out
}

// 写前重读磁盘最新版再合并, 原子落盘; 返回实际落盘的文档
function saveJsonDocMerged (file, base, incoming, onError, opts) {
  const current = readJsonDoc(file, onError)
  const merged = mergeChangedKeys(base, incoming, current, opts)
  atomicWriteJson(file, merged)
  return merged
}

// 读最新 -> mutator(doc) 原地改(返回 false 表示不写) -> 原子写; 返回文档
function updateJsonDoc (file, mutator, onError) {
  const doc = readJsonDoc(file, onError)
  const r = mutator(doc)
  if (r !== false) atomicWriteJson(file, doc)
  return doc
}

// 带快照的存储: load 记 base, save 走字段合并。humanize/skills 文件模式共用。
function createMemoryFileStore (file, onError) {
  const bases = new WeakMap() // 基准绑文档对象: 交错 load 多次也不会串基准
  return {
    load () {
      const doc = readJsonDoc(file, onError)
      bases.set(doc, clone(doc))
      return doc
    },
    save (doc) {
      const merged = saveJsonDocMerged(file, bases.get(doc) || null, doc, onError)
      if (doc && typeof doc === 'object') bases.set(doc, clone(merged))
      return merged
    },
    update (mutator) {
      return updateJsonDoc(file, mutator, onError)
    }
  }
}

module.exports = {
  atomicWriteFile, atomicWriteJson, readJsonWithBak, readJsonDoc,
  mergeChangedKeys, saveJsonDocMerged, updateJsonDoc, createMemoryFileStore
}
