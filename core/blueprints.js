// BlockBuddy 内置蓝图库: 自建可分享蓝图(JSON逐层字符图), 不抄不明授权作品
const fs = require('fs')
const path = require('path')
let cache = null
function loadBlueprints (file) {
  if (!file && cache) return cache
  const raw = fs.readFileSync(file || path.join(__dirname, 'blueprints.json'), 'utf8')
  const data = JSON.parse(raw)
  const list = (data.blueprints || []).map(validateBlueprint)
  if (!file) cache = list
  return list
}
function validateBlueprint (bp) {
  if (!bp || !bp.id || !Array.isArray(bp.layers) || !bp.layers.length) throw new Error('蓝图缺id/layers')
  const depth = bp.layers[0].length
  const width = bp.layers[0][0].length
  bp.layers.forEach((layer, y) => {
    if (layer.length !== depth) throw new Error(`${bp.id} 第${y}层行数不一致`)
    layer.forEach(row => {
      if (row.length !== width) throw new Error(`${bp.id} 第${y}层宽度不一致`)
      for (const ch of row) if (ch !== '.' && !(bp.legend || {})[ch]) throw new Error(`${bp.id} 未知字符 ${ch}`)
    })
  })
  return { ...bp, size: { width, depth, height: bp.layers.length } }
}
function blueprintMaterials (bp) {
  const out = {}
  for (const layer of bp.layers) for (const row of layer) for (const ch of row) {
    if (ch === '.') continue
    const name = bp.legend[ch]
    out[name] = (out[name] || 0) + 1
  }
  return out
}
// 材料替代: 木板/原木/床/门/栅栏/台阶/活板门同类可替, 其余精确
const SUBS = [
  [/_planks$/, /_planks$/], [/(_log|_wood)$/, /(_log|_wood|_stem|_hyphae)$/],
  [/_bed$/, /_bed$/], [/_door$/, /_door$/], [/_fence$/, /_fence$/],
  [/_slab$/, /_slab$/], [/_trapdoor$/, /_trapdoor$/], [/_stairs$/, /_stairs$/]
]
function countFor (inv, name) {
  const sub = SUBS.find(([re]) => re.test(name))
  return Object.entries(inv || {}).filter(([n]) => sub ? sub[1].test(n) : n === name)
    .reduce((s, [, c]) => s + c, 0)
}
function blueprintMissing (bp, inv) {
  const mats = blueprintMaterials(bp)
  return Object.entries(mats).map(([name, need]) => ({ name, need, have: countFor(inv, name), missing: Math.max(0, need - countFor(inv, name)) }))
    .filter(m => m.missing > 0)
}
// 逐层建造计划: y从低到高, 同层先边缘后内部(不把自己封死), origin为蓝图最小角地面
function blueprintPlan (bp, origin = { x: 0, y: 0, z: 0 }) {
  const steps = []
  bp.layers.forEach((layer, dy) => {
    const cells = []
    layer.forEach((row, dz) => [...row].forEach((ch, dx) => {
      if (ch !== '.') cells.push({ dx, dy, dz, name: bp.legend[ch],
        edge: dx === 0 || dz === 0 || dx === row.length - 1 || dz === layer.length - 1 })
    }))
    cells.sort((a, b) => (b.edge - a.edge) || (a.dz - b.dz) || (a.dx - b.dx))
    for (const c of cells) steps.push({ x: origin.x + c.dx, y: origin.y + c.dy, z: origin.z + c.dz, dx: c.dx, dy: c.dy, dz: c.dz, name: c.name })
  })
  return steps
}
function blueprintPreview (bp, inv) {
  const mats = blueprintMaterials(bp)
  const missing = inv ? blueprintMissing(bp, inv) : []
  return { id: bp.id, name: bp.name, category: bp.category, desc: bp.desc, stage: bp.stage,
    size: bp.size, author: bp.author, license: bp.license, requiresManual: bp.requiresManual || [],
    materials: mats, totalBlocks: Object.values(mats).reduce((s, c) => s + c, 0),
    missing, canBuild: inv ? missing.length === 0 : null }
}
// 选用规则(喂知识库/决策): 储备阶段门禁, 大工程玩家确认, 已有家不建小屋
function blueprintSelectDecision (st = {}) {
  const list = loadBlueprints()
  const byId = id => list.find(b => b.id === id)
  if (!st.hasCamp) return { id: 'camp', reason: '没营地先建安全营地, 不跳步建大工程', blueprint: byId('camp') }
  if ((st.cooked || 0) < 16) return { id: null, reason: '熟食储备<16先补食物, 不开蓝图工程饿着建造' }
  if (!st.hasHome && st.confirmedByUser) return { id: 'cabin', reason: '玩家已确认选址且没家, 建林间小屋作固定家', blueprint: byId('cabin') }
  if (st.wantMobTower && st.confirmedByUser && st.ironKit) return { id: 'mob_tower_core', reason: '铁套+玩家确认, 建刷怪塔核心后加高掉落井', blueprint: byId('mob_tower_core') }
  if (st.wantIronFarm && st.confirmedByUser && st.ironKit) return { id: 'iron_farm_core', reason: '铁套+玩家确认, 建刷铁机核心, 村民僵尸玩家配合', blueprint: byId('iron_farm_core') }
  if (st.wantFarm) return { id: 'farm_plot', reason: '营地后建农场小院保长期食物', blueprint: byId('farm_plot') }
  return { id: null, reason: '无蓝图需求/未确认选址, 不擅自建房建塔' }
}
module.exports = { loadBlueprints, validateBlueprint, blueprintMaterials, blueprintMissing, blueprintPlan, blueprintPreview, blueprintSelectDecision, countFor }
