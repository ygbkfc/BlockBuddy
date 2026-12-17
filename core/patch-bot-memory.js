'use strict'
/* 机器人核心 bot.js 记忆统一写入补丁 (在机器人核心目录里跑: node patch-bot-memory.js [bot.js路径])
 * 背景: bot.js 的 saveMemory() 以前整文档覆盖 memory.json, 面板/WPF 记忆页期间
 * 改的新字段会被冲掉; 裸写崩溃还可能写坏文件。
 * 补丁后: 走同目录 memory-store.js 统一通道(原子写+.bak+字段合并), 外部改动
 * 合并回内存 memory 对象; memory-store.js 缺失/出错时退回原 saveMemory 逻辑不崩。
 * 找不到 saveMemory 定义或 memory.json 路径就报错退出、绝不盲改; 改前留 .bak-memstore。
 * 幂等: 已打过补丁直接跳过。同步时需把 core/memory-store.js 一并放到 bot.js 同目录。
 */
const fs = require('fs')
const path = require('path')

const f = process.argv[2] || path.join(__dirname, 'bot.js')
let t = fs.readFileSync(f, 'utf8')
if (t.includes('[memory-store]')) { console.log('already patched'); process.exit(0) }

// 找 function saveMemory(...) { ... } 的完整范围(括号配平)
const m = t.match(/function\s+saveMemory\s*\([^)]*\)\s*\{/)
if (!m) { console.log('MISS saveMemory 定义, 不盲改'); process.exit(1) }
const start = m.index
let i = start + m[0].length
let depth = 1
while (i < t.length && depth > 0) {
  if (t[i] === '{') depth++
  else if (t[i] === '}') depth--
  i++
}
if (depth !== 0) { console.log('MISS saveMemory 括号不配平, 不盲改'); process.exit(1) }
const original = t.slice(start, i)

// 找 memory.json 路径表达式: 优先原函数体里的字符串/变量, 其次全文的 memory.json 字面量
let fileExpr = null
const joinExpr = original.match(/path\.join\([^)]*['"]memory\.json['"][^)]*\)/)
const literal = original.match(/['"][^'"]*memory\.json['"]/)
if (joinExpr) fileExpr = joinExpr[0]
else if (literal) fileExpr = literal[0]
else if (/['"]memory\.json['"]/.test(t)) fileExpr = "path.join(__dirname, 'memory.json')"
if (!fileExpr) { console.log('MISS memory.json 路径, 不盲改'); process.exit(1) }
if (fileExpr.includes('path.') && !/require\(['"]path['"]\)/.test(t)) {
  fileExpr = "__dirname + '/memory.json'"
}

const replacement = `var __memBase // [memory-store] 上次落盘快照, 字段合并基准(var 提升, 加载处注入不被重置)
function saveMemory () {
  try {
    const ms = require('./memory-store')
    const file = ${fileExpr}
    if (!__memBase) {
      // 首次保存: 以磁盘现状为基准且缺字段不算删除(面板先写的新字段不误删),
      // 内存里相对磁盘改动的字段照常生效
      const disk = ms.readJsonDoc(file)
      const merged = ms.saveJsonDocMerged(file, disk, memory, null, { keepMissing: true })
      for (const k of Object.keys(memory)) if (!(k in merged)) delete memory[k]
      Object.assign(memory, merged)
      __memBase = JSON.parse(JSON.stringify(merged))
      return
    }
    const merged = ms.saveJsonDocMerged(file, __memBase, memory)
    for (const k of Object.keys(memory)) if (!(k in merged)) delete memory[k]
    Object.assign(memory, merged) // 面板/WPF 的外部改动合并回内存, 不再互相覆盖
    __memBase = JSON.parse(JSON.stringify(merged))
    return
  } catch (e) { /* memory-store 缺失/出错退回原逻辑, 不崩机器人 */ }
  return __saveMemoryOriginal()
}
${original.replace(/function\s+saveMemory/, 'function __saveMemoryOriginal')}`

fs.copyFileSync(f, f + '.bak-memstore')
t = t.slice(0, start) + replacement + t.slice(i)
// 尽量在 memory 首次赋值后注入合并基准快照: 这样面板在机器人启动后改的同名字段
// 也不会被机器人首次保存的旧值覆盖; 找不到赋值点就靠首次保存的 keepMissing 兜底
// (新字段不误删, 同名字段冲突机器人胜——已知取舍)。
const assign = t.match(/^.*\bmemory\s*=[^\n]*\n/m)
let baseNote = '未找到 memory 赋值点, 首次保存走 keepMissing 兜底'
if (assign && !assign[0].includes('__memBase')) {
  const at = assign.index + assign[0].length
  t = t.slice(0, at) +
    'try { __memBase = JSON.parse(JSON.stringify(memory)) } catch {} // [memory-store] 加载快照\n' +
    t.slice(at)
  baseNote = '已在 memory 赋值后注入加载快照基准'
}
fs.writeFileSync(f, t)
console.log('patched saveMemory -> memory-store 统一写入, 备份 ' + f + '.bak-memstore; ' + baseNote)
