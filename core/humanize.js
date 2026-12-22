'use strict'
const refMech = require('./reference-mechanisms')
/* BlockBuddy 拟人化批次 B: 经历流 + 反思 + 失败教训库 + 规划分层 + 技能积累
* 依据: Generative Agents(记忆流/检索/反思) + Reflexion(失败一句话教训)
* + Voyager/JARVIS-1(成功技能/路线存库复用) + GITM/DEPS(本地依赖树规划, 模型只选目标)
* 设计: 纯逻辑零依赖, 不碰 bot 本体; 数据全是 memory.json 的新增字段(向后兼容):
* experience[] 经历流 / reflections[] 反思 / skillLessons[] 技能失败教训
* learnedSkills[] 成功路线/蓝图/组合 / humanize{} 反思水位+已选目标+结果去重
* 接线: server.js 面板侧注入决策/聊天提示词 + 收集 [skill-result] + 玩家聊天入经历流。
* skills.js 不动(与批次 A 避冲突); 死亡经历等核心侧事件以后统一同步时再接。
* 反思默认本地规则合成(只依据真实事件, 不编造, 零额外 API 成本);
* buildReflectionPrompt/parseReflectionOutput 留给可选的模型反思, 校验后才入库。
*/

const CAPS = { experience: 500, reflections: 100, skillLessons: 60, learnedSkills: 80, seen: 200}
const REFLECT_IMPORTANCE_THRESHOLD = 30 // 重要性累积达此值触发反思
const REFLECT_DAILY_MIN_IMPORTANCE = 8 // 跨游戏日/自然日且累积达此值也反思

// ---------- 标签提取: 中英文关键词 -> 统一标签, 检索/教训同类注入靠它 ----------
const TAG_RULES = [
  ['mine', /挖矿|矿井|矿洞|矿道|下矿|mine|ore|矿石/], ['iron', /铁|iron/], ['diamond', /钻石|diamond/],
  ['coal', /煤|coal|火把|torch/], ['lava', /岩浆|lava/], ['night', /夜|night|睡觉|sleep|床|bed/],
  ['food', /食物|吃|饿|food|eat|熟食|储备/], ['hunt', /打猎|猎|羊|猪|牛|鸡|hunt|sheep/],
  ['build', /建|房子|屋顶|build|house|shelter|蓝图/], ['camp', /营地|camp|围墙|重生点/],
  ['travel', /赶路|路线|route|travel|船|boat|地狱|nether|传送门/], ['home', /家|home|基地|base/],
  ['water', /水|河|海|游泳|溺|water|drown/], ['mob', /怪|僵尸|骷髅|苦力怕|蜘蛛|creeper|zombie|skeleton|战斗|fight/],
  ['death', /死|death|掉落物/], ['stuck', /卡住|脱困|stuck|寻路|noPath|没路|到不了/],
  ['chest', /箱子|chest|存东西|取物|仓库/], ['farm', /农场|作物|种地|farm|小麦|胡萝卜/],
  ['wood', /砍树|原木|木板|wood|log|planks/], ['stone', /石头|圆石|stone|cobble/],
  ['tool', /镐|斧|剑|工具|pickaxe|sword|axe/], ['armor', /盔甲|胸甲|头盔|盾|armor|shield/],
  ['fall', /摔|掉下去|悬崖|fall|深坑/], ['player', /玩家|主人|player/]
]
function extractTags (text, extra) {
  const t = String(text || '')
  const tags = new Set(Array.isArray(extra)? extra: [])
  for (const [tag, re] of TAG_RULES) if (re.test(t)) tags.add(tag)
  return [...tags]
}
function tokens (text) {
  const t = String(text || '').toLowerCase()
  const out = new Set(t.match(/[a-z][a-z0-9_]{1,}/g) || [])
  const cjk = t.replace(/[^一-鿿]/g, '')
  for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2))
  return out
}
const clampImportance = v => Math.max(1, Math.min(10, Math.round(Number(v) || 3)))
function importanceFor (type, text) {
  const t = String(text || '')
  if (type === 'death') return 10
  if (/钻石|diamond|下界合金|netherite|远古残骸/.test(t)) return 9
  if (type === 'discovery') return 8
  if (type === 'player_preference' || type === 'player_plan') return 7
  if (type === 'skill_fail') return 6
  if (type === 'skill_success' && /营地|家|铁|床|路线|蓝图/.test(t)) return 6
  if (type === 'chat') return 3
  if (type === 'skill_success') return 4
  return 3
}
function ensure (mem) {
  if (!mem || typeof mem !== 'object') mem = {}
  for (const k of ['experience', 'reflections', 'skillLessons', 'learnedSkills']) {
    if (!Array.isArray(mem[k])) mem[k] = []
  }
  if (!mem.humanize || typeof mem.humanize!== 'object') mem.humanize = {}
  const h = mem.humanize
  if (!Array.isArray(h.seenSkillResults)) h.seenSkillResults = []
  if (typeof h.importanceSinceReflection!== 'number') h.importanceSinceReflection = 0
  return mem
}
let seq = 0
const newId = (prefix, now) => prefix + '-' + now.toString(36) + '-' + (++seq).toString(36)

// ---------- 经历流: 事件日志(去了哪/挖到什么/谁说了什么/死了几次都记) ----------
function recordEvent (mem, event = {}, opts = {}) {
  ensure(mem)
  const now = opts.now || Date.now()
  const text = String(event.text || '').trim().slice(0, 200)
  if (!text) return { entry: null, shouldReflect: false}
  const type = event.type || 'event'
  // 60 秒内同类型同文本合并计数, 防技能结果/聊天刷爆经历流
  const last = mem.experience[mem.experience.length - 1]
  if (last && last.type === type && last.text === text && now - last.at < 60000) {
    last.count = (last.count || 1) + 1
    last.at = now
    mem.humanize.importanceSinceReflection += last.importance // 重复栽跟头也要累积反思水位
    return { entry: last, merged: true, shouldReflect: shouldReflect(mem, { now, day: event.day})}
  }
  const entry = {
    id: newId('exp', now), at: now, day: event.day || null, type, text,
    tags: extractTags(text + ' ' + (event.skill || ''), event.tags),
    importance: clampImportance(event.importance!= null? event.importance: importanceFor(type, text)),
    skill: event.skill || null, ok: event.ok!= null?!!event.ok: null,
    pos: event.pos || null, count: 1, reflected: false
  }
  mem.experience.push(entry)
  if (mem.experience.length > CAPS.experience) {
    // 超限先丢最旧的低重要性事件, 高重要性(死亡/发现)尽量留
    const sorted = [...mem.experience].sort((a, b) =>
      (a.importance - b.importance) || (a.at - b.at))
    const drop = new Set(sorted.slice(0, mem.experience.length - CAPS.experience).map(e => e.id))
    mem.experience = mem.experience.filter(e =>!drop.has(e.id))
  }
  mem.humanize.importanceSinceReflection += entry.importance
  if (event.day) mem.humanize.lastDay = event.day
  return { entry, shouldReflect: shouldReflect(mem, { now, day: event.day})}
}
function shouldReflect (mem, opts = {}) {
  ensure(mem)
  const h = mem.humanize
  if (opts.force) return mem.experience.some(e =>!e.reflected)
  if (h.importanceSinceReflection >= REFLECT_IMPORTANCE_THRESHOLD) return true
  const day = opts.day || h.lastDay
  return!!(day && h.lastReflectionDay && day!== h.lastReflectionDay &&
    h.importanceSinceReflection >= REFLECT_DAILY_MIN_IMPORTANCE)
}

// ---------- 反思: 每日/阈值触发, 合成 2~3 条高层认识(只依据真实事件) ----------
function buildReflectionPrompt (events) {
  const lines = (events || []).map(e => `- [重要性${e.importance}] ${e.text}`).join('\n')
  return '下面是你最近的经历。把它们合成为 2~3 条高层认识(比如玩家喜好、危险地点、该改的做法), ' +
  '每条一句话, 只写经历里有依据的, 不要编造。每行一条, 不要编号不要解释。\n' + lines
}
function parseReflectionOutput (text) {
  return String(text || '').split('\n')
  .map(s => s.replace(/^[\s\-*·\d.、)）]+/, '').trim())
  .filter(s => s.length >= 6 && s.length <= 120 &&!/[{}\[\]`]|"skill"|"say"/.test(s))
  .slice(0, 3)
}
function localReflectionTexts (events, mem) {
  const out = [] // {text, score, sourceIds}
  const byTag = {}
  for (const e of events) for (const t of e.tags || []) (byTag[t] = byTag[t] || []).push(e)
  const fails = events.filter(e => e.type === 'skill_fail')
  const lessons = (mem.skillLessons || []).filter(l => (l.count || 1) >= 2)
  for (const l of lessons.slice(0, 2)) {
    out.push({ text: `同类失败已 ${l.count} 次(${l.skill}): ${l.text}`, score: 20 + l.count,
        sourceIds: fails.filter(e => e.skill === l.skill).map(e => e.id)})
  }
  const deaths = events.filter(e => e.type === 'death')
  if (deaths.length) {
    const d = deaths[deaths.length - 1]
    out.push({ text: `死过 ${deaths.length} 次, 最近一次: ${d.text.slice(0, 80)}。回那一带先补装备食物, 不硬冲。`,
        score: 25, sourceIds: deaths.map(e => e.id)})
  }
  const prefs = events.filter(e => e.type === 'player_preference' || e.type === 'player_plan')
  if (prefs.length) {
    const p = prefs[prefs.length - 1]
    out.push({ text: `玩家说过: ${p.text.slice(0, 90)}。做事照这个来。`, score: 18,
        sourceIds: prefs.map(e => e.id)})
  }
  const places = events.filter(e => e.ok && /营地|家|基地|箱子|矿井|村庄/.test(e.text))
  if (places.length) {
    const p = places[places.length - 1]
    out.push({ text: `安全点/据点记着: ${p.text.slice(0, 90)}`, score: 14, sourceIds: places.map(e => e.id)})
  }
  const finds = events.filter(e => e.importance >= 8 && e.type!== 'death')
  if (finds.length) {
    const f = finds[finds.length - 1]
    out.push({ text: `重要发现: ${f.text.slice(0, 90)}`, score: 16, sourceIds: finds.map(e => e.id)})
  }
  const foodEvents = (byTag.food || []).filter(e => /饿|储备|没食物|告急/.test(e.text))
  if (foodEvents.length >= 2) {
    out.push({ text: '食物储备多次告急: 身上熟食没到 16 就不远行不下深矿, 先采食烤熟再干别的。',
        score: 15, sourceIds: foodEvents.map(e => e.id)})
  }
  const learned = (mem.learnedSkills || []).slice(-3)
  if (learned.length) {
    out.push({ text: `可复用的成功经验: ${learned.map(s => s.name).join('、')}, 同类任务先照旧路线/蓝图来。`,
        score: 10, sourceIds: []})
  }
  if (!out.length && events.length) {
    const top = [...events].sort((a, b) => b.importance - a.importance)[0]
    out.push({ text: `记着这件事: ${top.text.slice(0, 90)}`, score: top.importance, sourceIds: [top.id]})
  }
  const existing = new Set((mem.reflections || []).map(r => r.text.slice(0, 40)))
  return out.filter(o =>!existing.has(o.text.slice(0, 40)))
  .sort((a, b) => b.score - a.score).slice(0, 3)
}
function reflect (mem, opts = {}) {
  ensure(mem)
  const now = opts.now || Date.now()
  if (!opts.force &&!shouldReflect(mem, opts)) return []
  const pending = mem.experience.filter(e =>!e.reflected)
  const pool = pending.length? pending: mem.experience.slice(-30)
  if (!pool.length) return []
  let items
  if (Array.isArray(opts.texts) && opts.texts.length) { // 可选模型反思, 已校验的文本
    items = parseReflectionOutput(opts.texts.join('\n'))
    .map(text => ({ text, sourceIds: pool.map(e => e.id)}))
  } else {
    items = localReflectionTexts(pool, mem)
  }
  if (!items.length) return []
  const trigger = opts.force? 'manual'
  : mem.humanize.importanceSinceReflection >= REFLECT_IMPORTANCE_THRESHOLD? 'threshold': 'daily'
  const made = items.map(it => ({
        id: newId('ref', now), at: now, day: opts.day || mem.humanize.lastDay || null,
        text: it.text.slice(0, 160), tags: extractTags(it.text), sourceIds: it.sourceIds || [], trigger
  }))
  mem.reflections.push(...made)
  mem.reflections = mem.reflections.slice(-CAPS.reflections)
  for (const e of pending) e.reflected = true
  mem.humanize.importanceSinceReflection = 0
  mem.humanize.lastReflectionAt = now
  mem.humanize.lastReflectionDay = opts.day || mem.humanize.lastDay || mem.humanize.lastReflectionDay || null
  return made
}

// ---------- 技能失败教训库(Reflexion): 一句话教训 + 标签, 同类任务前注入 ----------
const FAILURE_CAUSES = [
  ['stuck', /卡住|脱困|noPath|没路|到不了|寻路失败|stuck/, '先换个位置/绕路重规划, 还不行就放弃换目标, 不原地耗'],
  ['not_found', /没找到|找不到|附近没有|没有.*(方块|矿石|动物|羊|树)|not found/, '先换个区域找或问玩家位置, 不在原地反复找同一样东西'],
  ['tool_missing', /没镐|没工具|工具不对|空手|挖不动|需要.*镐/, '动手前先确认对应工具在身上, 没工具先合成再出发'],
  ['danger', /怪太多|打不过|血太低|残血|苦力怕|creeper|被.*打/, '先数怪的种类数量, 装备血量不够就逃到安全距离吃东西回血, 不硬打'],
  ['lava', /岩浆|lava/, '见岩浆绕开 8 格, 挖矿先探路带水桶, 不在岩浆边打架赶路'],
  ['fall', /摔|掉下去|深坑|悬崖|落点/, '跳前先判定落点高度和摔伤, 高处潜行, 不盲跳'],
  ['hunger', /饿|没食物|食物不够|储备不足/, '身上熟食没到 16 先采食烤熟, 不饿着肚子远行下矿'],
  ['night', /夜里|天黑|没床|睡觉失败/, '夜里带火把照明干活, 有床先睡, 怪靠近战斗或撤退, 血低才躲'],
  ['inventory_full', /背包满|装不下|没空间/, '先 organize 整理或 store 存箱子再继续收集'],
  ['timeout', /超时|timeout/, '把大任务拆小步做, 每步确认有进展再继续, 不一次派太远太久的活'],
  ['unreachable', /够不着|太远|超出范围|隔墙/, '先走到能看见目标的位置再动手, 隔墙不挖不打']
]
const NON_LESSON_FAILURE = /被.*替换.*未执行|死亡取消|已停下|未知技能|重复派发|排队.*取消|冷却中未执行/
function classifyFailure (detail) {
  const d = String(detail || '')
  for (const [cause, re, advice] of FAILURE_CAUSES) if (re.test(d)) return { cause, advice}
  return { cause: 'unknown', advice: '下次同类任务先缩小范围试一步, 确认能成再放大, 不重复同一种做法硬耗'}
}
function recordSkillFailure (mem, result = {}, opts = {}) {
  ensure(mem)
  const skill = String(result.skill || 'unknown')
  const detail = String(result.detail || '').slice(0, 160)
  if (NON_LESSON_FAILURE.test(detail)) return null // 不是真失败, 不写教训防污染
  const now = opts.now || result.at || Date.now()
  const { cause, advice} = classifyFailure(detail)
  const key = skill + ':' + cause
  const text = `${skill} 失败(${detail || cause}): ${advice}。`.slice(0, 180)
  const tags = [...new Set([skill, cause,...extractTags(detail + ' ' + skill, result.tags)])]
  const old = mem.skillLessons.find(l => l.key === key)
  if (old) {
    old.count = (old.count || 1) + 1; old.at = now; old.text = text
    old.lastDetail = detail; old.tags = tags
    return old
  }
  const entry = { key, skill, cause, tags, text, count: 1, at: now, lastDetail: detail}
  mem.skillLessons.push(entry)
  if (mem.skillLessons.length > CAPS.skillLessons) {
    mem.skillLessons.sort((a, b) => (b.count - a.count) || (b.at - a.at))
    mem.skillLessons = mem.skillLessons.slice(0, CAPS.skillLessons)
  }
  return entry
}
function lessonsFor (mem, skill, context = {}, limit = 3) {
  ensure(mem)
  const ctxTags = new Set(extractTags(context.text || '', context.tags))
  return refMech.lessonGovernance(mem.skillLessons).active
  .map(l => {
      let score = 0
      if (skill && l.skill === skill) score += 10
      for (const t of l.tags || []) if (ctxTags.has(t)) score += 3
      if (score > 0) score += Math.min(5, (l.count || 1) - 1) * 2 // 反复栽的只放大相关教训, 无关不注入
      return { lesson: l, score}
  })
  .filter(x => x.score > 0)
  .sort((a, b) => b.score - a.score || b.lesson.at - a.lesson.at)
  .slice(0, limit).map(x => x.lesson)
}

// ---------- 技能积累(Voyager/JARVIS-1): 成功路线/蓝图/组合存经验库复用 ----------
function saveLearnedSkill (mem, item = {}, opts = {}) {
  ensure(mem)
  const now = opts.now || Date.now()
  const kind = ['route', 'blueprint', 'combo'].includes(item.kind)? item.kind: 'combo'
  const name = String(item.name || '').trim().slice(0, 60)
  const steps = Array.isArray(item.steps)? item.steps.slice(0, 20): []
  if (!name ||!steps.length) return null // 没步骤的"经验"不可复用, 不存空壳
  const tags = extractTags(name + ' ' + (item.note || ''), item.tags)
  const old = mem.learnedSkills.find(s => s.kind === kind && s.name === name)
  if (old) {
    old.steps = steps; old.tags = tags; old.note = String(item.note || old.note || '').slice(0, 160)
    old.successes = (old.successes || 0) + 1; old.updatedAt = now
    return old
  }
  const entry = { id: newId('learned', now), kind, name, tags, steps,
    note: String(item.note || '').slice(0, 160), uses: 0, successes: 1, failures: 0,
    at: now, updatedAt: now}
  mem.learnedSkills.push(entry)
  mem.learnedSkills = mem.learnedSkills.slice(-CAPS.learnedSkills)
  return entry
}
function findLearnedSkills (mem, query = {}, limit = 3) {
  ensure(mem)
  const qTags = new Set(extractTags(query.text || '', query.tags))
  return mem.learnedSkills
  .filter(s =>!query.kind || s.kind === query.kind)
  .map(s => {
      let score = 0
      for (const t of s.tags || []) if (qTags.has(t)) score += 3
      if (query.text && s.name && query.text.includes(s.name)) score += 8
      const total = (s.successes || 0) + (s.failures || 0)
      score += total? (s.successes / total) * 4: 0 // 成功率高的优先复用
      score += Math.min(3, s.uses || 0)
      return { item: s, score}
  })
  .filter(x => x.score > 0)
  .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
  .slice(0, limit).map(x => x.item)
}
function recordLearnedUse (mem, id, ok, opts = {}) {
  ensure(mem)
  const s = mem.learnedSkills.find(x => x.id === id || x.name === id)
  if (!s) return null
  s.uses = (s.uses || 0) + 1
  if (ok) s.successes = (s.successes || 0) + 1; else s.failures = (s.failures || 0) + 1
  s.updatedAt = opts.now || Date.now()
  return s
}

// ---------- 技能结果统一入口: 经历流 + 失败教训 / 成功经验 + 触发反思 ----------
function recordSkillResult (mem, result = {}, opts = {}) {
  ensure(mem)
  const now = opts.now || result.at || Date.now()
  const skill = String(result.skill || '')
  if (!skill) return { recorded: false}
  // 去重: 面板会反复读日志尾部的同一批 [skill-result], 按 skill+at+detail 只记一次
  const key = skill + '|' + (result.at || '') + '|' + String(result.detail || '').slice(0, 80)
  const seen = mem.humanize.seenSkillResults
  if (result.at && seen.some(s => s.k === key)) return { recorded: false, duplicate: true}
  if (!result.at && seen.some(s => s.k === key && now - s.at < 600000)) {
    return { recorded: false, duplicate: true}
  }
  seen.push({ k: key, at: now})
  mem.humanize.seenSkillResults = seen.slice(-CAPS.seen)
  const ok = !!(result.ok || result.success)
  const detail = String(result.detail || '').slice(0, 140)
  const { entry} = recordEvent(mem, {
      type: ok? 'skill_success': 'skill_fail', skill, ok, day: opts.day,
      text: `${skill} ${ok? '成功': '失败'}${detail? ': ' + detail: ''}`,
      pos: result.pos || opts.pos || null, tags: result.tags
    }, { now})
  let lesson = null, learned = null
  if (!ok) lesson = recordSkillFailure(mem, result, { now})
  if (ok) {
    const args = result.args || {}
    // 成功路线/蓝图/赶路自动存经验库; 步骤只记可重派发的技能调用, 不编造路径点/方块表
    if (skill === 'route' && args.name) {
      learned = saveLearnedSkill(mem, { kind: 'route', name: '路线:' + args.name,
          steps: [{ skill: 'route', args: { name: args.name}}],
          note: '路径点在记忆 routes 里, route 技能复走'}, { now})
    } else if (skill === 'build' && args.blueprint) {
      learned = saveLearnedSkill(mem, { kind: 'blueprint', name: '蓝图:' + args.blueprint,
          steps: [{ skill: 'build', args: { blueprint: args.blueprint}}],
          note: detail}, { now})
    } else if (skill === 'travel' && args.x!= null && args.z!= null) {
      learned = saveLearnedSkill(mem, { kind: 'route', name: `赶路到 ${args.x},${args.z}`,
          steps: [{ skill: 'travel', args: { x: args.x, z: args.z}}], note: detail}, { now})
    } else if (Array.isArray(result.steps) && result.steps.length) {
      learned = saveLearnedSkill(mem, { kind: result.kind || 'combo',
          name: result.name || (skill + ' 成功组合'), steps: result.steps,
          tags: result.tags, note: detail}, { now})
    }
  }
  const reflections = reflect(mem, { now, day: opts.day})
  return { recorded: true, entry, lesson, learned, reflections}
}
function recordChatEvent (mem, player, text, opts = {}) {
  const t = String(text || '').trim()
  if (!t ||!player) return { recorded: false}
  const type = /喜欢|不喜欢|讨厌|别闹|不要|规矩|记住|别忘了/.test(t)? 'player_preference'
  : /计划|我们.*(去|建|做|挖)|先.*(去|建|做)/.test(t)? 'player_plan': 'chat'
  const r = recordEvent(mem, { type, day: opts.day,
      text: `${player} 说: ${t.slice(0, 120)}`, tags: ['player']}, opts)
  const reflections = reflect(mem, { now: opts.now, day: opts.day})
  return { recorded:!!r.entry, entry: r.entry, reflections}
}

// ---------- 检索: 相关性 + 时近性 + 重要性(Generative Agents 三因子) ----------
function retrieve (mem, query = {}, opts = {}) {
  ensure(mem)
  const now = opts.now || Date.now()
  const limit = opts.limit || 6
  const qTags = new Set(extractTags(query.text || '', query.tags))
  if (query.skill) qTags.add(query.skill)
  const qTokens = tokens(query.text || '')
  const pool = [
    ...mem.experience.map(e => ({ kind: 'experience', text: e.text, tags: e.tags, at: e.at, importance: e.importance})),
    ...mem.reflections.map(r => ({ kind: 'reflection', text: r.text, tags: r.tags, at: r.at, importance: 8})),
    ...mem.skillLessons.map(l => ({ kind: 'lesson', text: l.text, tags: l.tags, at: l.at, importance: 6 + Math.min(3, l.count || 1)})),
    ...mem.learnedSkills.map(s => ({ kind: 'learned', text: `${s.kind === 'route'? '成功路线': s.kind === 'blueprint'? '成功蓝图': '成功组合'} ${s.name}${s.note? ': ' + s.note: ''}`,
          tags: s.tags, at: s.updatedAt, importance: 6}))
  ]
  return pool.map(item => {
      let relevance = 0
      for (const t of item.tags || []) if (qTags.has(t)) relevance += 3
      const it = tokens(item.text)
      for (const tok of qTokens) if (it.has(tok)) relevance += 0.5
      const ageHours = Math.max(0, (now - (item.at || now)) / 3600000)
      const recency = Math.exp(-ageHours / (24 * 7)) * 3 // 一周半衰量级
      const score = relevance + recency + (item.importance || 3) / 10 * 2
      return {...item, score: Math.round(score * 100) / 100, relevance}
  }).filter(x => x.relevance > 0 ||!qTags.size)
  .sort((a, b) => b.score - a.score).slice(0, limit)
}

// ---------- 规划分层: 本地依赖树算步骤, 模型只从候选里选目标(GITM/DEPS) ----------
const COOKED_RE = /^(cooked_|bread|baked_potato)/
function normState (st = {}) {
  const inv = st.inventory || {}
  const count = re => Object.entries(inv).filter(([n]) => re.test(n)).reduce((s, [, c]) => s + c, 0)
  const tier = kind => ['diamond', 'iron', 'stone', 'wooden']
  .findIndex((m, i) => inv[m + '_' + kind] > 0) // 0钻1铁2石3木, -1无
  const tierVal = kind => { const i = tier(kind); return i < 0? 0: 4 - i}
  const places = Array.isArray(st.places)? st.places: []
  const chests = Array.isArray(st.chests)? st.chests: []
  const chestFood = st.chestFood!= null? st.chestFood: chests
  .filter(c => c.category === 'food')
  .reduce((s, c) => s + Object.entries(c.items || {})
    .filter(([n]) => COOKED_RE.test(n)).reduce((x, [, v]) => x + v, 0), 0)
  return {
    inv, hp: st.hp == null? 20: st.hp, food: st.food == null? 20: st.food,
    isNight:!!st.isNight, cooked: count(COOKED_RE),
    rawMeat: count(/^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/),
    chestFood, tierVal,
    hasCamp:!!(st.hasCamp || places.some(p => /survival_base|home/.test(p.category || '') || /营地|生存基地|^家$/.test(p.name || ''))),
    hasFarm:!!(st.hasFarm || places.some(p => p.category === 'farm' || /农场/.test(p.name || ''))),
    bedNear:!!st.bedNear, currentSkill: st.currentSkill || null
  }
}
const NODES = {
  wooden_pickaxe: { desc: '砍木做工作台/木棍/木镐', requires: [],
    done: s => s.tierVal('pickaxe') >= 1, step: () => ({ skill: 'develop', args: { target: 'stone', minutes: 4}})},
  stone_kit: { desc: '石套(镐斧剑)+圆石储备', requires: ['wooden_pickaxe'],
    done: s => s.tierVal('pickaxe') >= 2 && s.tierVal('axe') >= 2 && s.tierVal('sword') >= 2,
    step: () => ({ skill: 'develop', args: { target: 'stone', minutes: 4}})},
  furnace: { desc: '做熔炉(烤肉冶炼)', requires: ['stone_kit'],
    done: s => (s.inv.furnace || 0) > 0, step: () => ({ skill: 'develop', args: { target: 'stone', minutes: 4}})},
  torch_light: { desc: '挖煤做火把照明(>=8)', requires: ['stone_kit'],
    done: s => (s.inv.torch || 0) >= 8, step: () => ({ skill: 'mine', args: { ore: 'coal_ore', count: 8}})},
  bed: { desc: '打羊凑同色羊毛做床设重生点', requires: ['stone_kit'],
    done: s => Object.keys(s.inv).some(n => /_bed$/.test(n) && s.inv[n] > 0) || s.bedNear || s.hasCamp,
    step: () => ({ skill: 'hunt', args: { count: 3}})},
  camp: { desc: '安全营地(床+分类箱+火把+围墙)', requires: ['stone_kit', 'bed'],
    done: s => s.hasCamp, step: () => ({ skill: 'camp', args: {}})},
  food_reserve: { desc: '身上熟食储备>=16', requires: ['stone_kit'],
    done: s => s.cooked >= 16,
    step: s => s.rawMeat > 0 && (s.inv.furnace > 0)
    ? { skill: 'smelt', args: { item: Object.keys(s.inv).find(n => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(n)), count: s.rawMeat}}
    : { skill: 'hunt', args: { count: 4}}},
  chest_reserve: { desc: '食物箱储备>=32', requires: ['camp', 'food_reserve'],
    done: s => s.chestFood >= 32, step: () => ({ skill: 'develop', args: { target: 'diamond', minutes: 5}})},
  iron_kit: { desc: '挖铁冶炼做铁镐铁剑', requires: ['stone_kit', 'furnace', 'torch_light', 'food_reserve'],
    done: s => s.tierVal('pickaxe') >= 3 && s.tierVal('sword') >= 3,
    step: () => ({ skill: 'develop', args: { target: 'iron', minutes: 5}})},
  iron_armor: { desc: '铁甲(胸甲+护腿)+盾', requires: ['iron_kit'],
    done: s => ((s.inv.iron_chestplate || s.inv.diamond_chestplate) > 0) &&
    ((s.inv.iron_leggings || s.inv.diamond_leggings) > 0),
    step: () => ({ skill: 'develop', args: { target: 'iron', minutes: 5}})},
  diamond_kit: { desc: '下探钻石做钻石镐', requires: ['iron_kit', 'food_reserve', 'torch_light'],
    done: s => s.tierVal('pickaxe') >= 4,
    step: () => ({ skill: 'develop', args: { target: 'diamond', minutes: 6}})},
  farm_food: { desc: '农场长期食物(收作物补种)', requires: ['camp', 'food_reserve'],
    done: s => s.hasFarm, step: () => ({ skill: 'farm', args: {}})},
  travel_ready: { desc: '储备装备达标可赶路(熟食16+石剑+营地)', requires: ['food_reserve', 'camp'],
    done: s => s.cooked >= 16 && s.tierVal('sword') >= 2 && s.hasCamp,
    step: () => ({ skill: 'develop', args: { target: 'diamond', minutes: 5}})}
}
const GOALS = {
  stone_gear: { label: '石套发育', terminal: 'stone_kit', base: 60},
  safe_camp: { label: '建安全营地', terminal: 'camp', base: 70},
  food_reserve: { label: '食物储备16+32', terminal: 'chest_reserve', base: 80},
  iron_gear: { label: '铁套发育', terminal: 'iron_armor', base: 50},
  diamond_gear: { label: '钻石发育', terminal: 'diamond_kit', base: 40},
  farm: { label: '农场长期食物', terminal: 'farm_food', base: 30},
  travel_ready: { label: '备齐赶路', terminal: 'travel_ready', base: 45}
}
function expandNodes (terminal, seen = new Set(), out = []) {
  if (!NODES[terminal] || seen.has(terminal)) return out
  seen.add(terminal)
  for (const req of NODES[terminal].requires) expandNodes(req, seen, out)
  out.push(terminal) // 依赖在前, 拓扑序
  return out
}
function planForGoal (goalId, state = {}) {
  const goal = GOALS[goalId]
  if (!goal) return null
  const s = normState(state)
  const steps = expandNodes(goal.terminal).map(id => {
      const node = NODES[id]
      const done = !!node.done(s)
      return { id, desc: node.desc, done,
        blockedBy: node.requires.filter(r =>!NODES[r].done(s)),
        ...(done? {}: node.step(s))}
  })
  const nextStep = steps.find(x =>!x.done) || null
  return { goal: goalId, label: goal.label, done:!nextStep, steps, nextStep,
    progress: steps.length? steps.filter(x => x.done).length / steps.length: 1}
}
function goalCandidates (state = {}, opts = {}) {
  const s = normState(state)
  return Object.keys(GOALS)
  .filter(id => id!== 'travel_ready' || opts.hasMark)
  .map(id => {
      const plan = planForGoal(id, state)
      let score = GOALS[id].base + plan.progress * 20
      if (s.cooked < 16 && id === 'food_reserve') score += 40 // 保命食物第一
      if (s.food <= 10 && id === 'food_reserve') score += 30
      if (!s.hasCamp && s.tierVal('pickaxe') >= 2 && id === 'safe_camp') score += 25
      if (s.hp <= 12 && (id === 'diamond_gear' || id === 'iron_gear')) score -= 30 // 残血不下探
      return { id, label: plan.label, done: plan.done, progress: Math.round(plan.progress * 100),
        nextStep: plan.nextStep, score: Math.round(score)}
  })
  .filter(c =>!c.done)
  .sort((a, b) => b.score - a.score)
}
function validateGoalChoice (choice, candidates) {
  const list = candidates || []
  const hit = list.find(c => c.id === choice)
  return hit || list[0] || null // 模型选了不存在/已完成的目标, 回退本地最优先候选
}
// 日计划递归分解: 今天目标 -> 依赖阶段 -> 下一步动作
function dayPlan (state = {}, goalId, opts = {}) {
  const candidates = goalCandidates(state, opts)
  const chosen = validateGoalChoice(goalId, candidates)
  if (!chosen) return { today: '发育已达标, 陪玩家/维护营地农场', phases: [], nextStep: null, candidates}
  const plan = planForGoal(chosen.id, state)
  const phases = []
  for (const step of plan.steps) {
    const phase = step.done? '已完成': step.blockedBy.length? '等前置': '现在能做'
    let group = phases.find(p => p.name === phase)
    if (!group) { group = { name: phase, steps: []}; phases.push(group)}
    group.steps.push(step.desc)
  }
  return { today: chosen.label, goal: chosen.id, phases, nextStep: plan.nextStep, candidates}
}

// ---------- 记忆分层(Gemini方案): 固定档案 + 滚动近期事件 + 实时快照 ----------
// 固定档案不随事件刷掉(家/营地/床/箱子/玩家规矩), 近期只留最近15条关键事件,
// 快照是当前真实状态; 三层分开注入, 模型不拿旧事件冒充现在。
function layeredMemory (mem, state = {}) {
  ensure(mem)
  const profile = []
  if (mem.home && mem.home.x != null) profile.push(`家在${mem.home.x},${mem.home.z}`)
  if (mem.campBed && mem.campBed.x != null) profile.push(`营地床在${mem.campBed.x},${mem.campBed.y},${mem.campBed.z}`)
  for (const pl of (mem.places || []).slice(0, 8)) {
    if (pl && pl.x != null) profile.push(`地点${pl.name || pl.category || '标记'}(${pl.category || '地点'})在${pl.x},${pl.z}`)
  }
  for (const c of (mem.chests || []).slice(0, 5)) {
    const inside = Object.entries(c.items || {}).map(([n, n2]) => `${n}x${n2}`).join(',')
    profile.push(`分类箱(${c.category || '杂物'})在${c.x},${c.y},${c.z}有${inside || '空'}`)
  }
  for (const n of (mem.playerNotes || []).slice(0, 5)) {
    if (n && n.note) profile.push(`玩家${n.name}: ${String(n.note).slice(0, 60)}`)
  }
  if (mem.markedLocation) profile.push(`标记地点${mem.markedLocation.x},${mem.markedLocation.z}`)
  const recent = [...(mem.experience || [])]
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 15)
    .map(e => ({ type: e.type, text: String(e.text || '').slice(0, 100), importance: e.importance, at: e.at }))
  const pos = state.pos || null
  const snapshot = {
    pos: pos ? { x: pos.x ?? pos[0], y: pos.y ?? pos[1], z: pos.z ?? pos[2] } : null,
    hp: state.hp ?? null, food: state.food ?? null,
    isNight: state.isNight ?? null,
    currentSkill: (state.currentSkill && state.currentSkill.name) || null,
    taskState: state.taskState || null,
    inventory: state.inventory || {}
  }
  return { profile: profile.slice(0, 16), recent, snapshot }
}
function layeredMemoryText (mem, state = {}) {
  const L = layeredMemory(mem, state)
  const parts = []
  if (L.profile.length) parts.push('固定档案(长期不变): ' + L.profile.join('；'))
  if (L.recent.length) parts.push('近期事件(最近15条, 旧事别当现在): ' +
    L.recent.map(e => e.text).join('；'))
  const sn = L.snapshot
  parts.push(`实时快照: 位置${sn.pos ? `${sn.pos.x},${sn.pos.y},${sn.pos.z}` : '未知'} 血${sn.hp ?? '?'} 饥饿${sn.food ?? '?'} ${sn.isNight ? '夜里' : '白天'} 任务状态${sn.taskState || '未知'}${sn.currentSkill ? ' 正在' + sn.currentSkill : ''}`)
  return parts.join('\n').slice(0, 900)
}

// ---------- 注入接口: 决策用全量版 / 聊天用轻量版(不念规矩) ----------
function injectionText (mem, ctx = {}) {
  ensure(mem)
  const state = ctx.state || {}
  const queryText = [ctx.text || '', ctx.skill || '',
    state.currentSkill? state.currentSkill.name: ''].join(' ')
  const parts = [layeredMemoryText(mem, state)]
  const reflections = mem.reflections.slice(-3)
  if (reflections.length) parts.push('你的反思认识: ' + reflections.map(r => r.text).join('；'))
  const lessons = lessonsFor(mem, ctx.skill || (state.currentSkill && state.currentSkill.name),
    { text: queryText, tags: ctx.tags}, 3)
  // 同类教训不足时补最近的高频教训, 防重蹈覆辙
  const extraLessons = lessons.length < 2
  ? [...mem.skillLessons].sort((a, b) => (b.count - a.count) || (b.at - a.at))
  .filter(l =>!lessons.includes(l)).slice(0, 2 - lessons.length): []
  const allLessons = [...lessons,...extraLessons]
  if (allLessons.length) {
    parts.push('失败教训(同类任务必须避开): ' + allLessons.map(l =>
        l.text + ((l.count || 1) >= 2 ? '【已栽' + l.count + '次,硬规则】' : '')).join('；'))
  }
  const hits = retrieve(mem, { text: queryText, tags: ctx.tags, skill: ctx.skill}, { limit: 4})
  .filter(h => h.kind === 'experience' || h.kind === 'learned')
  if (hits.length) parts.push('相关经历/可复用经验: ' + hits.map(h => h.text).join('；'))
  const plan = dayPlan(state, ctx.goal || mem.humanize.chosenGoal, { hasMark: ctx.hasMark})
  if (plan.candidates.length) {
    parts.push('本地依赖树规划(步骤本地已算好, 你只选目标): 今天建议「' + plan.today + '」' +
      (plan.nextStep? `, 下一步 ${plan.nextStep.desc}(技能 ${plan.nextStep.skill} ${JSON.stringify(plan.nextStep.args || {})})`: '') +
      '。可选目标 id: ' + plan.candidates.slice(0, 4)
      .map(c => `${c.id}(${c.label},进度${c.progress}%)`).join('、') +
      '。在 JSON 里用 "goal" 选一个目标 id, skill 与下一步一致或留空由本地执行下一步, 不要自己编发育步骤。')
  }
  return parts.join('\n').slice(0, 2000)
}
function chatInjectionText (mem, ctx = {}) {
  ensure(mem)
  const hits = retrieve(mem, { text: ctx.text || '', tags: ctx.tags}, { limit: 3})
  .filter(h => h.kind === 'reflection' || h.kind === 'experience')
  if (!hits.length) return ''
  return '你记得的事(聊天时自然带一句就行, 不要汇报不要念清单): ' +
  hits.map(h => h.text).join('；').slice(0, 300)
}

// ---------- 存储包装: 面板侧 load/save memory.json, 每次变更改一次文件 ----------
function createStore (io = {}) {
  const load = io.load || (() => ({}))
  const save = io.save || (() => {})
  const nowFn = io.now || (() => Date.now())
  function mutate (fn) {
    const mem = ensure(load() || {})
    const result = fn(mem)
    if (result && result.recorded === false &&!result.changed) return result // 无变化不写文件
    save(mem)
    return result
  }
  return {
    recordEvent: (event, opts = {}) => mutate(mem => {
        const r = recordEvent(mem, event, { now: nowFn(),...opts})
        const reflections = reflect(mem, { now: nowFn(), day: event && event.day})
        return { recorded:!!r.entry, entry: r.entry, reflections}
    }),
    recordChat: (player, text, opts = {}) =>
    mutate(mem => recordChatEvent(mem, player, text, { now: nowFn(),...opts})),
    ingestSkillResults: (results, opts = {}) => mutate(mem => {
        let recorded = 0, lessons = [], reflections = []
        for (const r of results || []) {
          const out = recordSkillResult(mem, r, { now: nowFn(),...opts})
          if (out.recorded) { recorded++; if (out.lesson) lessons.push(out.lesson); reflections.push(...(out.reflections || []))}
        }
        return { recorded: recorded > 0, count: recorded, lessons, reflections}
    }),
    chooseGoal: (choice, state, opts = {}) => mutate(mem => {
        const candidates = goalCandidates(state, opts)
        const chosen = validateGoalChoice(choice, candidates)
        if (!chosen) return { recorded: false, chosen: null, nextStep: null}
        const changed = mem.humanize.chosenGoal!== chosen.id
        mem.humanize.chosenGoal = chosen.id
        mem.humanize.chosenGoalAt = nowFn()
        if (changed) {
          recordEvent(mem, { type: 'plan', importance: 4, day: opts.day,
              text: `选定发育目标: ${chosen.label}, 下一步 ${chosen.nextStep? chosen.nextStep.desc: '无'}`},
            { now: nowFn()})
        }
        return { recorded: true, changed, chosen, nextStep: chosen.nextStep}
    }),
    saveLearnedSkill: (item, opts = {}) => mutate(mem => {
        const entry = saveLearnedSkill(mem, item, { now: nowFn(),...opts})
        return { recorded:!!entry, entry}
    }),
    context: (ctx = {}) => injectionText(ensure(load() || {}), ctx),
    chatContext: (ctx = {}) => chatInjectionText(ensure(load() || {}), ctx),
    snapshot: () => ensure(load() || {})
  }
}

module.exports = {
  CAPS, REFLECT_IMPORTANCE_THRESHOLD, REFLECT_DAILY_MIN_IMPORTANCE,
  extractTags, importanceFor, ensure, recordEvent, shouldReflect, reflect,
  buildReflectionPrompt, parseReflectionOutput, classifyFailure,
  recordSkillFailure, lessonsFor, saveLearnedSkill, findLearnedSkills, recordLearnedUse,
  recordSkillResult, recordChatEvent, retrieve,
  NODES, GOALS, planForGoal, goalCandidates, validateGoalChoice, dayPlan,
  layeredMemory, layeredMemoryText, injectionText, chatInjectionText, createStore
}
