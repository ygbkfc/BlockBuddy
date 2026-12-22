'use strict'
/* 固定场景回归集(DeepSeek训练方法评估采纳): 每条规则来自真机死亡/卡死事件,
 * 场景集合全跑确认新规则不和旧规则互斥。每加一条硬规则, 先在这里加场景再改代码。
 * 纯决策层回归(developPlan/反射/阶梯), 不连服务器; 隔离服 harness 另跑 fluency-test。 */
const assert = require('assert')
const { _test } = require('./skills')
const kit = { stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, stone_shovel: 1, furnace: 1, cooked_beef: 2, torch: 16 }
const base = { hp: 20, food: 20, hasCamp: true, campDist: 10, chestFood: 32, chestKnown: true, bedNear: true }

const scenarios = [
  // [名称, 实际, 期望]
  ['留2常备+箱存火把够挖铁做盾', _test.developPlan({ ...base, inventory: { ...kit } }).action, 'mine'],
  ['火把0无煤有原木先烧木炭不死锁', _test.developPlan({ ...base, inventory: { ...kit, torch: 0, oak_log: 8 } }).action, 'smelt'],
  ['火把0无原木先砍够8原木', _test.torchPlanDecision({ oak_log: 2 }, {}).count, 6],
  ['有煤没木棍有原木先合木板不空合火把', _test.torchPlanDecision({ torch: 4, coal: 7, oak_log: 3 }, {}).item, 'oak_planks'],
  ['有煤没木棍有木板先合木棍', _test.torchPlanDecision({ torch: 4, coal: 7, oak_planks: 4 }, {}).item, 'stick'],
  ['有煤有木棍合火把', _test.torchPlanDecision({ torch: 4, coal: 7, stick: 4 }, {}).item, 'torch'],
  ['盾分支镐耐久低先补镐', _test.developPlan({ ...base, pickDurabilityPct: 20, inventory: { ...kit } }).item, 'stone_pickaxe'],
  ['盾分支空位不足先整理', _test.developPlan({ ...base, freeSlots: 4, inventory: { ...kit } }).action, 'organize'],
  ['craft工作台放不下换地方', _test.skillFallbackDecision('craft', 2, '工作台放不下').action, 'wander'],
  ['craft缺材料砍原木', _test.skillFallbackDecision('craft', 2, '材料不够').action, 'collect_log'],
  ['smelt没生肉转打猎', _test.skillFallbackDecision('smelt', 2, '背包里没有 mutton 可冶炼').action, 'hunt'],
  ['smelt没燃料砍原木', _test.skillFallbackDecision('smelt', 2, '没燃料').action, 'collect_log'],
  ['mine连败换挖石', _test.skillFallbackDecision('mine', 2, '补给不够').action, 'collect_stone'],
  ['危险区白天放行', _test.dangerActiveDecision({ timeOfDay: 6000 }), false],
  ['危险区黄昏拦截', _test.dangerActiveDecision({ timeOfDay: 12000 }), true],
  ['危险区怪在场拦截', _test.dangerActiveDecision({ timeOfDay: 6000, hostileNear: true }), true],
  ['夜里垫高后营地轻活', _test.nightShelterDecision({ pads: 5, sheltered: true, hp: 16, food: 14, campDist: 8, hostileDist: 20 }).act, 'light_work'],
  ['夜里残血不轻活先垫高', _test.nightShelterDecision({ pads: 5, sheltered: true, hp: 8, food: 14, campDist: 8, hostileDist: 20 }).act, 'pillar'],
  ['夜里垫块不足先凑垫块', _test.nightShelterDecision({ pads: 0, hostileDist: 20 }).act, 'collect_pads'],
  ['柱顶已在高处不再垫', _test.nightShelterDecision({ pads: 11, hostileDist: 20, drops: [8,8,8,8] }).act, 'stay_high'],
  ['山坡一侧有地面不判柱顶', _test.pillarTopDecision([8, 0, 5, 3]).pillar, false],
  ['四侧悬空真柱顶', _test.pillarTopDecision([4, 5, 3, 8]).pillar, true],
  ['苦力怕7格内退', _test.creeperReflexDecision({ creeperDist: 6, hp: 20 }).act, 'flee'],
  ['骷髅被射中撤掩体', _test.rangedReflexDecision({ name: 'skeleton', dist: 20, hp: 20, hpDrop: 1 }).act, 'flee'],
  ['白天树荫骷髅血低不猎先撤', _test.huntRangedGateDecision({ hp: 3, rangedDist: 18 }).abort, true],
  ['白天满血单骷髅hunt零容忍停猎', _test.huntRangedGateDecision({ hp: 20, rangedDist: 22 }).abort, true],
  ['白天远程怪在场危险区拦截', _test.dangerActiveDecision({ timeOfDay: 6000, rangedNear: true }), true],
  ['hunt门禁白天骷髅血低拒绝', _test.huntGateDecision({ food: 10, hp: 10, hasCoreKit: true, rangedDist: 15 }).allow, false],
  ['残血无食无武器白天砍树合剑不双排除', _test.developPlan({ hp: 8, food: 9, inventory: {} }).action, 'collect_log'],
  ['残血无食无武器猎物手边近猎', _test.developPlan({ hp: 8, food: 9, preyNear: true, huntZeroStreak: 3, inventory: {} }).action, 'hunt'],
  ['残血无食材料齐原地合木剑', _test.developPlan({ hp: 8, food: 9, inventory: { oak_planks: 4, stick: 1, crafting_table: 1 } }).item, 'wooden_sword'],
  ['残血无食有原木先合木板', _test.developPlan({ hp: 10, food: 8, inventory: { oak_log: 1 } }).item, 'oak_planks'],
  ['残血无食夜里无猎物躲藏', _test.developPlan({ hp: 8, food: 9, isNight: true, inventory: {} }).action, 'hide'],
  ['hunt门禁残血猎物手边不双排除', _test.huntGateDecision({ hp: 8, food: 9, preyNear: true, huntZeroStreak: 3 }).allow, true],
  ['develop早期阶段表无冲突空转', _test.developEarlyStageCheck().ok, true],
  ['饥饿紧急表化仍先吃', _test.developPlan({ hp: 20, food: 5, inventory: { bread: 1 } }).action, 'eat'],
  ['夜里血6僵尸追不合熔炉先躲', _test.developPlan({ hp: 6, food: 9, isNight: true, hostileDist: 18, inventory: { stone_pickaxe: 1, stone_sword: 1, cobblestone: 14, stick: 3, crafting_table: 1 } }).action, 'hide'],
  ['树荫skyLight低视为遮蔽', _test.shadeDecision({ skyLight: 8, timeOfDay: 6000 }).shaded, true],
  ['阳光直射skyLight高才安全', _test.shadeDecision({ skyLight: 15, timeOfDay: 6000 }).shaded, false],
  ['树荫骷髅满血反射撤', _test.rangedReflexDecision({ name: 'skeleton', dist: 18, hp: 20, shaded: true }).act, 'flee'],
  ['hunt搜索僵尸12格满血停段打怪', _test.huntHostileGateDecision({ hp: 20, hostileDist: 10, hasWeapon: true, hostileCount: 1 }).action, 'fight'],
  ['hunt搜索僵尸残血停段撤', _test.huntHostileGateDecision({ hp: 12, hostileDist: 8, hasWeapon: true, hostileCount: 1 }).action, 'flee'],
  ['垫高失败3次换挖洞', _test.burrowShelterDecision({pillarFailStreak:3,groundName:'grass_block'}).act, 'burrow'],
  ['沙砾地面不挖洞', _test.burrowShelterDecision({pillarFailStreak:3,groundName:'gravel'}).act, 'move'],
  ['岩浆地面不挖洞', _test.burrowShelterDecision({preferBurrow:true,groundName:'lava'}).act, 'move'],
  ['高延迟垫高降级楼梯', _test.pillarPlaceDecision({attempt:2}).mode, 'stairs'],
  ['近战僵尸贴身垫高3格打', _test.combatPillarDecision({hostiles:[{name:'zombie',dist:3}],pads:5,hasSword:true}).act, 'pillar_fight'],
  ['近战蜘蛛贴身垫高', _test.combatPillarDecision({hostiles:[{name:'spider',dist:4}],pads:3,hasSword:true}).act, 'pillar_fight'],
  ['远程骷髅禁止垫高', _test.combatPillarDecision({hostiles:[{name:'skeleton',dist:10},{name:'zombie',dist:3}],pads:5,hasSword:true}).act, 'no_pillar'],
  ['掠夺者禁止垫高', _test.combatPillarDecision({hostiles:[{name:'pillager',dist:12}],pads:5,hasSword:true}).act, 'no_pillar'],
  ['苦力怕贴脸先退不垫高', _test.combatPillarDecision({hostiles:[{name:'creeper',dist:2}],pads:5,hasSword:true}).act, 'flee'],
  ['苦力怕4格垫高防爆', _test.combatPillarDecision({hostiles:[{name:'creeper',dist:4}],pads:5,hasSword:true}).act, 'pillar_fight'],
  ['地洞饥饿6回地面找食', _test.burrowGateDecision({food:6,raw:3}).act, 'surface_food'],
  ['地洞没肉不下挖', _test.burrowGateDecision({food:10,raw:0,cooked:0}).ok, false],
  ['地洞有肉能烧才下挖', _test.burrowGateDecision({food:10,raw:3}).ok, true],
  ['地洞铁合盾常备不够先补', _test.burrowShieldDecision({cooked:1,ironIngot:1,planks:10}).craft, false],
  ['常备2地洞合盾不等16', _test.burrowShieldDecision({cooked:2,ironIngot:1,planks:10}).craft, true],
  ['受伤饥饿17吃常备2', _test.eatCookedDecision({hp:18,food:17,cooked:2}).eat, true],
  ['饥饿12吃常备顶满', _test.eatCookedDecision({hp:20,food:12,cooked:2}).eat, true],
  ['满血饥饿15常备noop不连败', _test.eatCookedDecision({hp:20,food:15,cooked:2}).noop, true],
  ['饥饿18常备noop', _test.eatCookedDecision({hp:15,food:18,cooked:2}).noop, true],
  ['挖到天然洞封口回地面', _test.naturalCaveDecision({caveAirCount:8}).act, 'seal_return'],
  ['地洞挖石没露头拦截', _test.digCheck({purpose:'burrow',blockName:'stone',exposed:false,pickTier:2,visible:true,distance:2}).ok, false],
  ['地洞挖脚下拦截', _test.digCheck({purpose:'burrow',blockName:'dirt',underFoot:true,pickTier:2,visible:true,distance:2}).ok, false],
  ['地洞挖铁没镐拦截', _test.digCheck({purpose:'burrow',blockName:'iron_ore',exposed:true,pickTier:0,visible:true,distance:2}).ok, false],
  ['采苹果紧急限量4片', _test.leafForageDecision({food:5,hasEdible:false,nearestLeafDist:5}).limit, 4],
  ['采苹果不紧急不采', _test.leafForageDecision({food:14,hasEdible:false,nearestLeafDist:5}).ok, false],
  ['空背包119格掉落放弃不连杀', _test.deathDropRecoverDecision({dist:119,hasWeapon:false,hp:20}).abandon, true],
  ['近掉落安全回收', _test.deathDropRecoverDecision({dist:20,hasWeapon:true,hp:20}).recover, true],
  ['危险区掉落血低不回', _test.deathDropRecoverDecision({dist:20,hasWeapon:true,hp:10,dangerNearDrop:true}).recover, false],
  ['夜里掉落点有骷髅不回连杀', _test.deathDropRecoverDecision({dist:25,hasWeapon:false,hp:20,isNight:true,rangedNearDrop:true}).recover, false],
  ['残血危险区不打猎', _test.huntGateDecision({food:7,hp:9,hasCoreKit:true,dangerNear:true}).allow, false],
  ['hpDrop四秒窗口检出第一箭', _test.hpDropWindow([{ hp: 20, at: 1000 }, { hp: 15, at: 2500 }], 3000, 15), 5],
  ['unknown伤害2敌怪24格内直接逃', _test.classifyHitSource({ damage: 9, hostileNear24: true, candidates: [{ kind: 'mob', name: 'creeper', dist: 3 }] }).reaction, 'flee_unknown'],
  ['unknown小伤害无敌怪不逃', _test.classifyHitSource({ damage: 1, hostileNear24: false, candidates: [] }).reaction, 'watch'],
  ['夜里近猎16格有怪取消例外', _test.huntGateDecision({food:9,hp:20,hasWoodKit:true,isNight:true,preyNear:true,hostile16:true}).allow, false],
  ['夜里近猎16格无怪放行', _test.huntGateDecision({food:9,hp:20,hasWoodKit:true,isNight:true,preyNear:true,hostile16:false}).allow, true],
  ['白天血10饥饿13没食物采食不hide', _test.developPlan({ hp: 10, food: 13, inventory: { stone_pickaxe: 1, stone_sword: 1 } }).action, 'hunt'],
  ['白天血8饥饿10箱有面包先取箱不hide空转', _test.developPlan({ hp: 8, food: 10, huntZeroStreak: 4, hasCamp: true, campDist: 30, chestItems: { bread: 32 }, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } }).action, 'retrieve_material'],
  ['白天血8饥饿10无箱食零收获无家派camp回营地换源', _test.developPlan({ hp: 8, food: 10, huntZeroStreak: 4, hasCamp: true, campDist: 30, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } }).action, 'camp'],
  ['白天血7饥饿12有原木先合木板做剑不hide空转', _test.developPlan({ hp: 7, food: 12, inventory: { dark_oak_log: 1 } }).action, 'craft'],
  ['白天血7饥饿10无武器木板够先合台做剑不挖石双排除', _test.developPlan({ hp: 7, food: 10, inventory: { wooden_pickaxe: 1, dark_oak_planks: 16 } }).action, 'craft'],
  ['夜里血8饥饿10没食物仍hide保命', _test.developPlan({ hp: 8, food: 10, isNight: true, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } }).action, 'hide'],
  ['可行集夜猎远猎不生成', _test.feasibleSet.actionFeasibility('hunt', {}, { hp: 20, isNight: true, inventory: kit }).feasible, false],
  ['可行集有怪外出不生成', _test.feasibleSet.actionFeasibility('mine', { ore: 'iron_ore' }, { hp: 20, hostiles: [{ name: 'skeleton', dist: 20 }], inventory: kit }).feasible, false],
  ['可行集没镐挖铁不生成', _test.feasibleSet.actionFeasibility('mine', { ore: 'iron_ore' }, { hp: 20, inventory: {} }).feasible, false],
  ['可行集残血远猎不生成', _test.feasibleSet.actionFeasibility('hunt', {}, { hp: 6, inventory: kit }).feasible, false],
  ['危险区24格30分钟过期', _test.dangerSpotNear(_test.dangerSpotRecord([], { x: 0, z: 0, kind: 'pillager' }, 1000), 10, 0, 24, 1000 + 1800001, true), false],
  ['连死3次白天无怪立刻发育不原地等', _test.respawnSafetyDecision({ campUnsafeUntil: Date.now() + 600000, deathStreak: 3, isNight: false, hostileNear: false }).act, 'none'],
  ['连死3次白天怪近仍远离', _test.respawnSafetyDecision({ campUnsafeUntil: Date.now() + 600000, deathStreak: 3, isNight: false, hostileNear: true }).act, 'respawn_safe'],
  // DeepSeek 2026-12-19 保命底座
  ['熟食4留2立刻存', _test.storeFoodDecision({ cooked: 4 }).excess, 2],
  ['熟食3不触发存箱', _test.storeFoodDecision({ cooked: 3 }).store, false],
  ['熟食10存8留2', _test.storeFoodDecision({ cooked: 10 }).excess, 8],
  ['存粮怪贴脸先flee', _test.storeFoodDecision({ cooked: 10, hostileDist: 5 }).fleeFirst, true],
  ['存粮夜里怪近暂缓', _test.storeFoodDecision({ cooked: 10, isNight: true, hostileDist: 10 }).store, false],
  ['develop熟食4压过挖矿先存', _test.developPlan({ ...base, inventory: { ...kit, cooked_beef: 4 } }).action, 'store_food'],
  ['develop常备2箱存不取回循环', _test.developPlan({ ...base, inventory: { ...kit } }).action, 'mine'],
  ['床合成立刻放', _test.bedPlaceDecision({ hasBedItem: true }).place, true],
  ['已有campBed不重复放床', _test.bedPlaceDecision({ hasBedItem: true, campBedKnown: true }).place, false],
  ['develop背包有床立刻place_bed', _test.developPlan({ hp: 20, food: 20, inventory: { white_bed: 1 } }).action, 'place_bed'],
  ['重生血10先远离路上木剑', _test.respawnEscapeDecision({ justRespawned: true, hp: 10 }).act, 'flee_then_sword'],
  ['重生怪贴脸先远离', _test.respawnEscapeDecision({ justRespawned: true, hp: 20, hostileDist: 4 }).act, 'flee_then_sword'],
  ['重生血20无怪先木剑', _test.respawnEscapeDecision({ justRespawned: true, hp: 20, hasWeapon: false }).act, 'sword_then_flee'],
  ['换区白天血16饥饿11放宽512', _test.huntExploreDecision({ food: 11, hp: 16, hasWeapon: true, huntZeroStreak: 2, timeOfDay: 2000 }).radius, 512],
  ['换区血15保持256', _test.huntExploreDecision({ food: 16, hp: 15, hasWeapon: true, huntZeroStreak: 2, timeOfDay: 2000 }).radius, 256],
  ['存粮没箱木料不够先砍树', _test.storeFoodDecision({ cooked: 5, hasChest: false, woodAvailable: 4 }).needWood, 2],
  ['develop存粮没木先collect_log不空转', _test.developPlan({ hp: 20, food: 20, inventory: { cooked_beef: 5, wooden_sword: 1, wooden_pickaxe: 1 } }).action, 'collect_log'],
  ['远箱有粮不算近箱没木先砍树', _test.developPlan({ hp: 20, food: 14, chestFood: 2, chestKnown: false, inventory: { cooked_beef: 5, wooden_sword: 1, wooden_pickaxe: 1 } }).action, 'collect_log'],
  ['床边草丛算箱位空位', _test.chestSpotCandidateOk('short_grass', 'grass_block'), true],
  ['箱位不放水面', _test.chestSpotCandidateOk('air', 'water'), false],
  ['床边箱位半径扩6', Math.max(..._test.campChestOffsets('food').map(o => Math.max(Math.abs(o[0]), Math.abs(o[1])))), 6],
  ['白天血够离床300回床存不造沉没箱', _test.storeAnchorChoice({ dist: 300, source: 'campBed', isNight: false, hp: 20 }).useAnchor, true],
  ['夜里离床300就地保命', _test.storeAnchorChoice({ dist: 300, source: 'campBed', isNight: true, hp: 20 }).useAnchor, false],
  ['残血离床300就地保命', _test.storeAnchorChoice({ dist: 300, source: 'campBed', isNight: false, hp: 10 }).useAnchor, false],
  ['床锚优先漂移安全箱', _test.storeAnchorOf({ campAbandoned: true, campBed: { x: 100, y: 64, z: 100, at: '2026-12-20T00:00:00Z' }, safeChest: { x: 0, y: 64, z: 0 } }).x, 100],
  ['三信号512内可设营', _test.campSignalDecision({ huntZeroStreak: 2, isNight: false, hp: 18, food: 15, distFromStart: 400, signals: { prey: true, flat: true, safe: true } }).setCamp, true],
  ['夜里刚重生空手先躲不砍树', _test.developPlan({ hp: 20, food: 19, isNight: true, justRespawned: true, inventory: {} }).action, 'respawn_safe'],
  ['白天刚重生空手可砍树做木剑', _test.developPlan({ hp: 20, food: 19, isNight: false, justRespawned: true, inventory: {} }).action, 'collect_log'],
  // DeepSeek 2026-12-20 Q1-Q4
  ['取食夜里挂起等天亮', _test.retrieveFoodDecision({ cooked: 0, chestFood: 2, chestFoodDist: 50, isNight: true, hp: 20, food: 14, hasWeapon: true }).subgoal, 'wait_dawn'],
  ['取食无武器挂起先木剑', _test.retrieveFoodDecision({ cooked: 0, chestFood: 2, chestFoodDist: 50, hp: 20, food: 14, hasWeapon: false }).subgoal, 'make_wooden_sword'],
  ['取食血<14挂起回血', _test.retrieveFoodDecision({ cooked: 0, chestFood: 2, chestFoodDist: 10, hp: 10, food: 14, hasWeapon: true }).subgoal, 'heal_to_14'],
  ['取食白天安全直接取', _test.retrieveFoodDecision({ cooked: 0, chestFood: 2, chestFoodDist: 10, hp: 20, food: 14, hasWeapon: true }).action, 'retrieve_food'],
  ['床边箱200格>64先回床边不跨图取(Q6)', _test.retrieveFoodDecision({ cooked: 0, chestFood: 6, chestFoodDist: 200, bedsideChest: true, hp: 20, food: 14, hasWeapon: true }).subgoal, 'return_bedside'],
  ['床边箱200格夜里挂起等天亮', _test.retrieveFoodDecision({ cooked: 0, chestFood: 6, chestFoodDist: 200, bedsideChest: true, isNight: true, hp: 20, food: 14, hasWeapon: true }).subgoal, 'wait_dawn'],
  ['床边箱200格无武器挂起先木剑', _test.retrieveFoodDecision({ cooked: 0, chestFood: 6, chestFoodDist: 200, bedsideChest: true, hp: 20, food: 14, hasWeapon: false }).subgoal, 'make_wooden_sword'],
  ['床边箱64格内可取(Q6)', _test.retrieveFoodDecision({ cooked: 0, chestFood: 6, chestFoodDist: 64, bedsideChest: true, hp: 20, food: 14, hasWeapon: true }).action, 'retrieve_food'],
  ['非床边200格仍沉没', _test.retrieveFoodDecision({ cooked: 0, chestFood: 6, chestFoodDist: 200, hp: 20, food: 14, hasWeapon: true }).subgoal, 'old_chest_sunk'],
  ['取食执行床边64可达旧箱32(Q6)', _test.retrieveFoodReachable({ camp: true, dist: 64 }) && !_test.retrieveFoodReachable({ camp: true, dist: 65 }) && !_test.retrieveFoodReachable({ camp: false, dist: 33 }), true],
  ['旧远箱沉没不专门跑', _test.retrieveFoodDecision({ cooked: 0, chestFood: 4, chestFoodDist: 300, hp: 20, food: 14, hasWeapon: true }).subgoal, 'old_chest_sunk'],
  // 18:08连砍11棵无剑镐箱越远(死亡96): 重建先合剑镐, 木料够不砍树, 不够只砍差额
  ['重建原木43木板12有台先合木棍不砍树', _test.developPlan({ hp: 16, food: 14, chestFood: 5, chestFoodDist: 300, bedsideChest: true, inventory: { birch_log: 43, birch_planks: 12, crafting_table: 1 } }).item, 'stick'],
  ['重建木棍齐合木剑不砍树', _test.developPlan({ hp: 16, food: 14, chestFood: 5, chestFoodDist: 300, bedsideChest: true, inventory: { birch_log: 43, birch_planks: 12, crafting_table: 1, stick: 4 } }).item, 'wooden_sword'],
  ['重建有木剑合木镐不砍树', _test.developPlan({ hp: 16, food: 14, chestFood: 5, chestFoodDist: 300, bedsideChest: true, inventory: { birch_log: 43, birch_planks: 12, crafting_table: 1, stick: 3, wooden_sword: 1 } }).item, 'wooden_pickaxe'],
  ['重建只有原木先合木板不连砍', _test.developPlan({ hp: 16, food: 14, chestFood: 5, chestFoodDist: 300, bedsideChest: true, inventory: { birch_log: 6 } }).item, 'birch_planks'],
  ['重建空背包只砍差额3原木', _test.developPlan({ hp: 16, food: 14, chestFood: 5, chestFoodDist: 300, bedsideChest: true, inventory: {} }).count, 3],
  ['取食挂起木料够合木棍不collect_log', _test.retrieveFoodDecision({ cooked: 0, chestFood: 5, chestFoodDist: 300, bedsideChest: true, hp: 16, food: 14, hasWeapon: false, hasPickaxe: false, logs: 43, samePlanks: 12, stick: 0, hasTable: true }).item, 'stick'],
  ['取食挂起有剑无镐合木镐', _test.retrieveFoodDecision({ cooked: 0, chestFood: 5, chestFoodDist: 300, bedsideChest: true, hp: 16, food: 14, hasWeapon: true, hasPickaxe: false, logs: 0, samePlanks: 12, stick: 3, hasTable: true }).item, 'wooden_pickaxe'],
  ['develop白天取食压过空猎', _test.developPlan({ hp: 20, food: 14, chestFood: 2, chestFoodDist: 10, inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } }).action, 'retrieve_food'],
  ['床边箱粮才算营地存粮', _test.campChestFoodOf({ campBed: { x: 0, y: 64, z: 0, at: '2026-12-20T00:00:00Z' }, chests: [{ x: 3, y: 64, z: 0, owner: 'bot', items: { cooked_beef: 4 } }, { x: 500, y: 64, z: 0, owner: 'bot', items: { cooked_beef: 4 } }] }, { x: 0, z: 0 }).campFood, 4],
  ['旧远箱不算营地存粮', _test.campChestFoodOf({ campBed: { x: 0, y: 64, z: 0, at: '2026-12-20T00:00:00Z' }, chests: [{ x: 500, y: 64, z: 0, owner: 'bot', items: { cooked_beef: 4 } }] }, { x: 0, z: 0 }).campFood, 0],
  ['零进展连续3次熔断', _test.zeroProgressDecision({ key: 'craft:white_bed', detail: '材料不够2', invTotal: 5, hp: 20, food: 14, x: 0, z: 0, streak: 2 }, { key: 'craft:white_bed', ok: false, detail: '材料不够3', invTotal: 5, hp: 20, food: 14, x: 1, z: 0 }).circuitOpen, true],
  ['collect_stone挖土丢垃圾不算进展', _test.zeroProgressGain({ action: 'collect_stone' }, { cobblestone: 2, dirt: 50 }, { cobblestone: 1, dirt: 60 }), false],
  ['collect_stone圆石到账算进展', _test.zeroProgressGain({ action: 'collect_stone' }, { cobblestone: 2 }, { cobblestone: 5, dirt: 9 }), true],
  ['smelt熟食到账算进展', _test.zeroProgressGain({ action: 'smelt' }, { porkchop: 3 }, { porkchop: 0, cooked_porkchop: 3 }), true],
  ['楼梯失败点近处换位', _test.stoneStairRelocateDecision({ x: 0, z: 0, at: 1000, count: 1 }, { x: 3, z: 4 }, 2000).relocate, true],
  ['楼梯失败点已远不换位', _test.stoneStairRelocateDecision({ x: 0, z: 0, at: 1000, count: 1 }, { x: 30, z: 0 }, 2000).relocate, false],
  ['楼梯失败点过期不换位', _test.stoneStairRelocateDecision({ x: 0, z: 0, at: 0, count: 1 }, { x: 1, z: 1 }, 700000).relocate, false],
  ['床边箱77格>64取食不可达先回床边(Q6)', _test.retrieveFoodReachable({ dist: 77, camp: true }), false],
  ['旧远箱77格取食不可达', _test.retrieveFoodReachable({ dist: 77, camp: false }), false],
  ['顺路箱20格取食可达', _test.retrieveFoodReachable({ dist: 20, camp: false }), true],
  ['取食熔断熟食0改打猎不砍树', _test.zeroCooldownReplacement({ action: 'retrieve_food' }, { oak_log: 80 }, false).action, 'hunt'],
  ['熔断原木够改打猎', _test.zeroCooldownReplacement({ action: 'craft' }, { cooked_beef: 4, oak_log: 20 }, false).action, 'hunt'],
  ['hunt熔断不换回hunt自己(01:48溺水)', _test.zeroCooldownReplacement({ action: 'hunt' }, {}, false).action, 'collect_log'],
  ['hunt熔断夜里也不换回hunt', _test.zeroCooldownReplacement({ action: 'hunt' }, {}, true).action, 'collect_log'],
  ['hunt熔断饥饿紧急原木51有石剑让位打猎不囤木(07:28)', _test.zeroCooldownReplacement({ action: 'hunt' }, { dark_oak_log: 49, oak_log: 2, stone_sword: 1 }, false, { food: 6, hp: 11.5 }).action, 'hunt'],
  ['hunt熔断饥饿不紧急仍砍树不绕熔断', _test.zeroCooldownReplacement({ action: 'hunt' }, { dark_oak_log: 49, stone_sword: 1 }, false, { food: 14 }).action, 'collect_log'],
  ['hunt熔断夜里饥饿紧急也不换回hunt', _test.zeroCooldownReplacement({ action: 'hunt' }, { dark_oak_log: 49, stone_sword: 1 }, true, { food: 6 }).action, 'collect_log'],
  ['hunt熔断没武器饥饿紧急先砍树补武器', _test.zeroCooldownReplacement({ action: 'hunt' }, { dark_oak_log: 49 }, false, { food: 6 }).action, 'collect_log'],
  ['hunt熔断原木不够饥饿紧急也换方向打猎不砍树耗粮(10:30真机)', _test.zeroCooldownReplacement({ action: 'hunt' }, { oak_log: 4, stone_sword: 1 }, false, { food: 6 }).action, 'hunt'],
  ['hunt熔断有常备熟食不让位', _test.zeroCooldownReplacement({ action: 'hunt' }, { dark_oak_log: 49, stone_sword: 1, cooked_beef: 2 }, false, { food: 6 }).action, 'collect_log'],
  ['水面游泳脚下水判在水里(氧气满也算)', _test.inWaterDecision('air', 'air', 'water'), true],
  ['站在实心块上不误判水里', _test.inWaterDecision('air', 'air', 'grass_block'), false],
  ['脚格水判在水里', _test.inWaterDecision('water', 'air', 'sand'), true],
  ['零进展有到账不清零误熔', _test.zeroProgressDecision({ key: 'craft:x', detail: '失败', invTotal: 5, hp: 20, food: 14, x: 0, z: 0, streak: 2 }, { key: 'craft:x', ok: false, detail: '失败', invTotal: 9, hp: 20, food: 14, x: 0, z: 0 }).streak, 1],
  ['猎物熔断拉黑跨轮次生效', _test.preyBlacklisted(_test.preyBlacklistAdd([], 42, 1000), 42, 2000), true],
  ['猎物拉黑3分钟过期可重选', _test.preyBlacklisted(_test.preyBlacklistAdd([], 42, 1000), 42, 1000 + 180001), false],
  ['猎物拉黑不误伤其他猎物', _test.preyBlacklisted(_test.preyBlacklistAdd([], 42, 1000), 43, 2000), false],
  ['进猎区前扫远程怪24格拦', _test.huntRangedGateDecision({ hp: 20, rangedDist: 20 }).abort, true],
  ['近箱汇总不被前10截断', _test.chestSummaryOrder(
    Array.from({ length: 12 }, (_, i) => ({ x: 500 + i, z: 500, items: {} })).concat([{ x: 3, z: 4, owner: 'bot', items: { cooked_beef: 3 } }]),
    { x: 0, z: 0 })[0].items.cooked_beef, 3]
]
let fail = 0
for (const [name, got, want] of scenarios) {
  try { assert.strictEqual(got, want); console.log('ok -', name) }
  catch { fail++; console.log('FAIL -', name, 'got', got, 'want', want) }
}
if (fail) { console.error(`scenarios: ${fail}/${scenarios.length} 失败`); process.exit(1) }
console.log(`scenarios: ${scenarios.length} 场景全过`)
// DeepSeek四答三项 (追加断言, 上面fail计数后独立验)
{
  const a = _test.campSignalDecision({ huntZeroStreak: 2, isNight: false, distFromStart: 200, signals: { prey: true, flat: true, safe: true } })
  if (!a.setCamp) { console.error('FAIL 三信号设营'); process.exitCode = 1 }
  const b = _test.lowHpGatherDecision({ hp: 7, hostileNear: false })
  if (!(b.act === 'hunt' && b.radius === 10)) { console.error('FAIL 残血限量采'); process.exitCode = 1 }
  const c = _test.armedFaceDecision({ armedDist: 2 })
  if (!(c.jump && c.sprint && c.safeDist === 20 && !c.fight && !c.pillar)) { console.error('FAIL 持械贴脸'); process.exitCode = 1 }
}
{
  const dup = _test.duplicateToolPlan([{name:'stone_pickaxe',count:3},{name:'wooden_pickaxe',count:1},{name:'stone_sword',count:2},{name:'stone_axe',count:1}])
  const total = dup.reduce((n,i)=>n+i.count,0)
  if (total !== 4) { console.error('FAIL 工具去重', dup); process.exitCode = 1 }
  if (_test.craftDuplicateGate({stone_pickaxe:2}, 'stone_pickaxe').allow) { console.error('FAIL 重复合成拦截'); process.exitCode = 1 }
  if (!_test.cookBatchDecision({raw:4, cooked:0}).cook) { console.error('FAIL 生肉立刻烤'); process.exitCode = 1 }
}

// DeepSeek七条+业主迁营拍板 (2026-12-20)
{
  const T = _test; let bad = 0
  const chk = (name, cond) => { if (!cond) { bad++; console.error('FAIL', name) } else console.log('ok -', name) }
  // Q1迁营
  chk('迁营三信号齐距猎区<=64立新床', T.relocateCampDecision({ oldBedKnown: true, oldBedDistToHunt: 300, huntDist: 40, signals: { open: true, prey: true, flat: true } }).relocate)
  chk('迁营三信号缺一不立', !T.relocateCampDecision({ oldBedKnown: true, oldBedDistToHunt: 300, huntDist: 40, signals: { open: true, prey: true, flat: false } }).relocate)
  chk('迁营距猎区>64不立', !T.relocateCampDecision({ oldBedKnown: true, oldBedDistToHunt: 300, huntDist: 90, signals: { open: true, prey: true, flat: true } }).relocate)
  chk('旧床已在猎区64内不迁', !T.relocateCampDecision({ oldBedKnown: true, oldBedDistToHunt: 50, huntDist: 40, signals: { open: true, prey: true, flat: true } }).relocate)
  chk('迁营放行放新床', T.bedPlaceDecision({ hasBedItem: true, campBedKnown: true, relocate: true }).place)
  const memR = { campBed: { x: 0, y: 64, z: 0, at: '2026-12-20T00:00:00Z' },
    places: [{ name: '生存基地', category: 'survival_base', x: 0, y: 64, z: 0 }] }
  T.recordCampBed(memR, { x: 300, y: 64, z: 10 }, 'white_bed')
  chk('迁营旧床留备用', memR.backupBed && memR.backupBed.x === 0 && memR.campBed.x === 300)
  chk('迁营营地锚点切新床', memR.places.find(x => x.category === 'survival_base').x === 300)
  // Q2白天窗口
  chk('天亮前3分钟窗口开', T.dawnWindowDecision({ timeOfDay: 1000 }).active && !T.dawnWindowDecision({ timeOfDay: 6000 }).active)
  chk('窗口内烤肉压过hunt', T.developPlan({ hp: 20, food: 14, timeOfDay: 1000, chestFood: 0,
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, porkchop: 2, furnace: 1, cooked_beef: 2 } }).action === 'smelt')
  // Q3铁盾门槛
  chk('铁盾门槛齐', T.ironShieldGateDecision({ cooked: 2, chestFood: 2, hp: 14, surfaceIronNear: true }).ok)
  chk('铁盾血<14不挖', !T.ironShieldGateDecision({ cooked: 2, chestFood: 2, hp: 13, surfaceIronNear: true }).ok)
  chk('铁盾无露头铁不深挖', !T.ironShieldGateDecision({ cooked: 2, chestFood: 2, hp: 20, surfaceIronNear: false }).ok)
  chk('铁盾箱粮<2不挖', !T.ironShieldGateDecision({ cooked: 2, chestFood: 1, hp: 20, surfaceIronNear: true }).ok)
  // Q4水域排除
  const wp = T.huntSearchPick([{ x: 24, z: 0, waterRatio: 0.8 }, { x: -24, z: 0, waterRatio: 0.2 }], { x: 0, z: 0 }, [], Date.now())
  chk('水域>50%候选排除', wp && wp.x === -24)
  chk('全水域无候选返回null', T.huntSearchPick([{ x: 24, z: 0, waterRatio: 0.9 }], { x: 0, z: 0 }, [], Date.now()) === null)
  // Q5核心catch计数节流
  let st5 = null; const e5 = new Error('boom 1,2,3')
  const c1 = T.coreCatchDecision(st5, 'reflex', e5, 1000); st5 = c1.state
  const c2 = T.coreCatchDecision(st5, 'reflex', e5, 2000); st5 = c2.state
  const c3 = T.coreCatchDecision(st5, 'reflex', e5, 3000)
  chk('核心catch首次落日志', c1.log && c1.count === 1)
  chk('核心catch10秒节流', !c2.log && c2.count === 2)
  chk('核心catch连续3次报警', c3.alarm && c3.streak === 3)
  chk('非核心路径保持静默', !T.coreCatchDecision(null, 'wander', e5, 1000).log)
  // Q6床边64审计口径
  chk('床边64内箱粮算存粮', T.campChestFoodOf({ campBed: { x: 0, y: 64, z: 0, at: '2026-12-20T00:00:00Z' },
    chests: [{ x: 60, y: 64, z: 0, owner: 'bot', items: { cooked_beef: 3 } }] }, { x: 0, z: 0 }).campFood === 3)
  chk('床边65外箱粮不算存粮', T.campChestFoodOf({ campBed: { x: 0, y: 64, z: 0, at: '2026-12-20T00:00:00Z' },
    chests: [{ x: 65, y: 64, z: 0, owner: 'bot', items: { cooked_beef: 3 } }] }, { x: 0, z: 0 }).campFood === 0)
  // Q7追猎位移算进展
  chk('追猎位移算进展', T.zeroProgressGain({ action: 'hunt' }, {}, {}, { chasing: true, dist: 10 }))
  chk('普通位移不冒充进展', !T.zeroProgressGain({ action: 'hunt' }, {}, {}, { chasing: false, dist: 10 }))
  if (bad) { console.error(`七条断言失败 ${bad}`); process.exitCode = 1 }
}

// 瞬间返回熔断 (2026-12-20 flee任务锁紧循环刷8.2GB回归)
{
  const T = _test; let bad = 0
  const chk = (name, cond) => { if (!cond) { bad++; console.error('FAIL', name) } else console.log('ok -', name) }
  const recs = {}
  const r1 = T.recordInstantReturn(recs, 'develop', 0, 'fail', 1000) // 任务锁瞬间拒绝
  chk('瞬间拒绝记熔断退避1秒', r1 && r1.streak === 1 && r1.waitMs === 1000 && r1.until === 2000)
  chk('退避期内同技能熔断拦截', T.instantBackoffDecision(recs, 'develop', 1500).blocked)
  chk('退避到期放行真跑', !T.instantBackoffDecision(recs, 'develop', 2000).blocked)
  const r2 = T.recordInstantReturn(recs, 'develop', 0, 'fail', 2000)
  chk('连瞬间拒绝退避翻倍2秒', r2.streak === 2 && r2.waitMs === 2000)
  chk('退避封顶5秒', T.instantBackoffWaitMs(10) === 5000)
  chk('保命bypass不吃熔断', !T.instantBackoffDecision(recs, 'develop', 2100, { bypass: true }).blocked)
  chk('熔断键同参数同键', T.instantKeyOf('develop', { target: 'diamond', minutes: 4 }) === T.instantKeyOf('develop', { target: 'diamond', minutes: 5 }))
  chk('熔断键换原因异键不误拦', T.instantKeyOf('go_home', { reason: '夜晚临近' }) !== T.instantKeyOf('go_home', { reason: '携带贵重' }))
  chk('长跑返回清熔断', T.recordInstantReturn(recs, 'develop', 60000, 'fail', 3000) === null && !recs.develop)
  T.recordInstantReturn(recs, 'flee', 2000, 'partial', 1000) // flee无怪2秒partial也算瞬间返回
  chk('flee无怪partial记熔断', !!recs.flee && T.instantBackoffDecision(recs, 'flee', 1500).blocked)
  chk('flee真危险bypass立刻逃', !T.instantBackoffDecision(recs, 'flee', 1500, { bypass: true }).blocked)
  chk('success清熔断', T.recordInstantReturn(recs, 'flee', 100, 'success', 1600) === null && !recs.flee)
  const ls = {}
  chk('拒绝日志首条落', T.throttledLogDecision(ls, 'reflex-lock:develop', 1000).log)
  chk('拒绝日志10秒内抑制', !T.throttledLogDecision(ls, 'reflex-lock:develop', 2000).log)
  const d3 = T.throttledLogDecision(ls, 'reflex-lock:develop', 11000)
  chk('拒绝日志到期落条带抑制计数', d3.log && d3.suppressed === 1)
  const src = require('fs').readFileSync(require('path').join(__dirname, 'skills.js'), 'utf8')
  chk('派发层接线拒绝退避', src.includes('rejectResult(name, \'reflex-lock:\' + name'))
  chk('派发层接线未进服守卫', src.includes('spawned=false'))
  chk('拒绝结果quiet不逐条刷', src.includes("{ quiet: true }"))
  if (bad) { console.error(`瞬间返回熔断断言失败 ${bad}`); process.exitCode = 1 }
}
