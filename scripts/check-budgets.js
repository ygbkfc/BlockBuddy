'use strict'
// skills膨胀门禁: 行数与空catch只许降不许升(基线2026-12-23门禁P1), 降了请同步下调基线
const fs = require('fs'); const path = require('path')
const BASE = { lines: 12119, emptyCatch: 207 }
const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'skills.js'), 'utf8')
const lines = (src.match(/\n/g) || []).length
const emptyCatch = (src.match(/catch\s*\{\s*\}/g) || []).length
console.log(`skills.js lines=${lines}/${BASE.lines} emptyCatch=${emptyCatch}/${BASE.emptyCatch}`)
if (lines > BASE.lines || emptyCatch > BASE.emptyCatch) { console.error('FAIL skills膨胀超基线: 新规则进独立模块, 空catch须记日志/熔断'); process.exit(1) }
