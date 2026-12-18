// 生成全物品来源默认锁定知识: 数据来自现成 minecraft-data(合成表/方块掉落/生物掉落), 不自创。
// 用法: node core/gen-item-sources.js  (重写 core/knowledge.json 中 物品来源·* 条目, 其余条目不动)
const fs = require('fs'); const path = require('path')
const md = require('minecraft-data')('1.21.4')
const nameOf = id => (md.items[id] && md.items[id].name) || ('#' + id)
// 熔炉冶炼/特殊获取(minecraft-data 无此表, 按原版规则补齐常见项)
const SMELT = { iron_ingot: '熔炉烧raw_iron/铁矿石', gold_ingot: '熔炉烧raw_gold/金矿石', copper_ingot: '熔炉烧raw_copper/铜矿石',
  glass: '熔炉烧sand', stone: '熔炉烧cobblestone', smooth_stone: '熔炉烧stone', brick: '熔炉烧clay_ball',
  nether_brick: '熔炉烧netherrack', charcoal: '熔炉烧原木', cooked_beef: '熔炉烤beef', cooked_porkchop: '熔炉烤porkchop',
  cooked_chicken: '熔炉烤chicken', cooked_mutton: '熔炉烤mutton', cooked_rabbit: '熔炉烤rabbit', cooked_cod: '熔炉烤cod',
  cooked_salmon: '熔炉烤salmon', baked_potato: '熔炉烤potato', dried_kelp: '熔炉烧kelp', green_dye: '熔炉烧cactus',
  lime_dye: '熔炉烧sea_pickle', sponge: '熔炉烧wet_sponge', cracked_stone_bricks: '熔炉烧stone_bricks',
  cracked_deepslate_bricks: '熔炉烧deepslate_bricks', cracked_deepslate_tiles: '熔炉烧deepslate_tiles',
  cracked_nether_bricks: '熔炉烧nether_bricks', cracked_polished_blackstone_bricks: '熔炉烧polished_blackstone_bricks',
  terracotta: '熔炉烧clay', white_glazed_terracotta: '熔炉烧white_terracotta', deepslate: '熔炉烧cobbled_deepslate',
  basalt: '熔炉烧polished_basalt或蓝冰+熔岩生成', smooth_basalt: '熔炉烧basalt', smooth_quartz: '熔炉烧quartz_block',
  smooth_sandstone: '熔炉烧sandstone', smooth_red_sandstone: '熔炉烧red_sandstone' }
const SPECIAL = { apple: '橡树/深色橡树树叶掉落(低概率,只紧急限量采)或箱子战利品/村民交易',
  golden_apple: '箱子战利品/合成', enchanted_golden_apple: '箱子战利品(不可合成)', name_tag: '钓鱼/箱子战利品/村民交易',
  saddle: '钓鱼/箱子战利品/村民交易/掠夺兽掉落', elytra: '末地船物品展示框', dragon_egg: '打败末影龙后拾取(只有一个)',
  nether_star: '打凋灵掉落', heart_of_the_sea: '埋藏宝藏箱子', nautilus_shell: '钓鱼/溺尸掉落/流浪商人',
  trident: '溺尸掉落', totem_of_undying: '唤魔者掉落', shulker_shell: '潜影贝掉落', phantom_membrane: '幻翼掉落',
  turtle_scute: '小海龟长大掉落', armadillo_scute: '犰狳刷毛/自然掉落', breeze_rod: '旋风人掉落',
  trial_key: '试炼刷怪笼奖励', ominous_trial_key: '不祥试炼刷怪笼奖励', heavy_core: '不祥宝库奖励',
  enchanted_book: '附魔台/箱子战利品/村民交易/钓鱼', experience_bottle: '村民交易/箱子战利品',
  music_disc_otherside: '箱子战利品', disc_fragment_5: '远古城市箱子', echo_shard: '远古城市箱子',
  recovery_compass: '合成(回响碎片+指南针)', goat_horn: '山羊撞方块掉落', ominous_bottle: '袭击队长掉落/宝库',
  wind_charge: '旋风人掉落/合成', mace: '合成(重锤核心+旋风棒)', netherite_upgrade_smithing_template: '堡垒遗迹箱子/合成复制',
  snout_banner_pattern: '堡垒遗迹箱子', globe_banner_pattern: '村民交易', flow_banner_pattern: '宝库奖励',
  guster_banner_pattern: '宝库奖励', flow_pottery_sherd: '试炼密室陶罐/宝库', guster_pottery_sherd: '试炼密室陶罐/宝库',
  scrape_pottery_sherd: '试炼密室陶罐/宝库', bolt_armor_trim_smithing_template: '试炼密室宝库',
  flow_armor_trim_smithing_template: '试炼密室宝库', netherite_scrap: '熔炉烧ancient_debris',
  ancient_debris: '下界y15附近挖(爆炸抗性高)', raw_iron: '挖iron_ore/deepslate_iron_ore掉落',
  raw_gold: '挖gold_ore掉落/下界金矿石/猪灵交易', raw_copper: '挖copper_ore掉落',
  diamond: '挖diamond_ore/deepslate_diamond_ore掉落(铁镐以上)', emerald: '挖emerald_ore/村民交易',
  lapis_lazuli: '挖lapis_ore掉落', redstone: '挖redstone_ore掉落/女巫掉落/交易', coal: '挖coal_ore掉落/凋灵骷髅掉落',
  quartz: '挖下界石英矿石掉落', amethyst_shard: '挖紫水晶簇掉落', glowstone_dust: '挖荧石掉落/女巫交易',
  flint: '挖gravel概率掉落', clay_ball: '挖clay掉落', snowball: '挖雪/雪傀儡', egg: '鸡下蛋',
  milk_bucket: '桶对牛/山羊使用', water_bucket: '桶装水', lava_bucket: '桶装熔岩', powder_snow_bucket: '桶装细雪',
  bucket: '合成(3铁锭)', honey_bottle: '玻璃瓶对蜂巢/蜂箱使用', honeycomb: '剪刀剪蜂巢/蜂箱',
  sweet_berries: '采甜浆果丛/狐狸叼着', glow_berries: '采洞穴藤蔓', cocoa_beans: '采可可果',
  wheat_seeds: '打草掉落/收小麦', beetroot_seeds: '收甜菜根/箱子', melon_seeds: '合成(西瓜片)/箱子',
  pumpkin_seeds: '合成(南瓜)/箱子', torchflower_seeds: '嗅探兽挖出', pitcher_pod: '嗅探兽挖出',
  bone_meal: '合成(骨头)/堆肥', bone: '骷髅掉落/钓鱼', string: '蜘蛛掉落/挖蜘蛛网(剑)',
  spider_eye: '蜘蛛/女巫掉落', gunpowder: '苦力怕/恶魂/女巫掉落', slime_ball: '史莱姆掉落/熊猫喷嚏',
  magma_cream: '岩浆怪掉落/合成', blaze_rod: '烈焰人掉落', ghast_tear: '恶魂掉落',
  ender_pearl: '末影人掉落/猪灵交易', ender_eye: '合成(烈焰粉+末影珍珠)', blaze_powder: '合成(烈焰棒)',
  fermented_spider_eye: '合成(蜘蛛眼+糖+棕色蘑菇)', rabbit_foot: '兔子稀有掉落',
  pufferfish: '钓鱼/捕捉河豚', tropical_fish: '钓鱼/捕捉热带鱼', cod: '钓鱼/杀鳕鱼', salmon: '钓鱼/杀鲑鱼',
  ink_sac: '鱿鱼掉落', glow_ink_sac: '发光鱿鱼掉落', prismarine_shard: '守卫者掉落',
  prismarine_crystals: '守卫者掉落/挖海晶灯', sponge: '远古守卫者掉落/海底神殿房间',
  wet_sponge: '海底神殿房间采集', kelp: '水中采集海带', seagrass: '剪刀剪海草', sea_pickle: '海底采集海泡菜',
  coral: '海底采集珊瑚(精准采集)', dead_bush: '剪刀剪枯灌木', vine: '剪刀剪藤蔓',
  lily_pad: '采集睡莲/钓鱼', bamboo: '采集竹子/箱子/熊猫', sugar_cane: '水边采集甘蔗',
  cactus: '沙漠采集仙人掌', mushroom_stem: '精准采集蘑菇柄', brown_mushroom: '采集棕色蘑菇',
  red_mushroom: '采集红色蘑菇', nether_wart: '下界要塞采集地狱疣', warped_fungus: '诡异森林采集',
  crimson_fungus: '绯红森林采集', shroomlight: '采集菌光体', weeping_vines: '采集垂泪藤',
  twisting_vines: '采集扭曲藤', chorus_fruit: '末地采集紫颂果', popped_chorus_fruit: '熔炉烧chorus_fruit',
  dragon_breath: '玻璃瓶收集末影龙龙息', lingering_potion: '酿造(龙息+喷溅药水)',
  splash_potion: '酿造(火药+药水)', potion: '酿造台酿造', tipped_arrow: '合成(滞留药水+箭)/交易',
  spectral_arrow: '合成(荧石粉+箭)', arrow: '合成(燧石+木棍+羽毛)/骷髅掉落/交易',
  feather: '杀鸡掉落', leather: '杀牛/马掉落', rabbit_hide: '杀兔子掉落', wool: '剪羊毛/杀羊掉落',
  white_wool: '剪白羊/合成(线)/染色', beef: '杀牛掉落', porkchop: '杀猪掉落', chicken: '杀鸡掉落',
  mutton: '杀羊掉落', rabbit: '杀兔子掉落', rotten_flesh: '僵尸掉落', carrot: '种胡萝卜收/僵尸稀有掉落/村庄农田',
  potato: '种土豆收/村庄农田', poisonous_potato: '收土豆概率', beetroot: '种甜菜收', wheat: '种小麦收',
  melon_slice: '挖西瓜掉落', pumpkin: '采集南瓜', carved_pumpkin: '剪刀剪南瓜', jack_o_lantern: '合成(雕刻南瓜+火把)',
  honey_block: '合成(4蜂蜜瓶)', slime_block: '合成(9粘液球)', hay_block: '合成(9小麦)',
  bone_block: '合成(9骨粉)/化石', dried_kelp_block: '合成(9干海带)', target: '合成(干草块+红石)',
  lodestone: '合成(錾制石砖+下界合金锭)', respawn_anchor: '合成(哭泣黑曜石+荧石)',
  crying_obsidian: '猪灵交易/破损传送门采集(钻石镐)', obsidian: '水浇熔岩源头生成后钻石镐挖/箱子',
  bedrock: '不可获得(创造模式)', barrier: '不可获得(创造/命令)', command_block: '不可获得(创造/命令)',
  structure_block: '不可获得(创造/命令)', jigsaw: '不可获得(创造/命令)', debug_stick: '不可获得(创造/命令)',
  knowledge_book: '不可获得(命令)', petrified_oak_slab: '不可获得(创造)', farmland: '锄耕地(不可拾取)',
  dirt_path: '锹右键草方块(不可拾取)', spawner: '不可获得(精准采集也不掉)', trial_spawner: '不可获得',
  vault: '不可获得', end_portal_frame: '不可获得(创造)', budding_amethyst: '不可获得(精准采集也不掉)',
  reinforced_deepslate: '不可获得', frogspawn: '青蛙产卵(不可拾取)', suspicious_sand: '考古刷扫(不可拾取完整)',
  suspicious_gravel: '考古刷扫', brush: '合成(羽毛+铜锭+木棍)', decorated_pot: '合成(陶片/红砖)',
  trial_chamber: '结构', ominous_banner: '袭击队长掉落', player_head: '玩家被苦力怕炸死掉落',
  zombie_head: '僵尸被高压苦力怕炸死', skeleton_skull: '骷髅被高压苦力怕炸死/下界要塞',
  wither_skeleton_skull: '凋灵骷髅稀有掉落', creeper_head: '苦力怕被高压苦力怕炸死',
  dragon_head: '末地船采集', piglin_head: '猪灵被高压苦力怕炸死', conduit: '合成(海洋之心+鹦鹉螺壳)',
  beehive: '合成(木板+蜜脾)', bee_nest: '精准采集蜂巢', shulker_box: '合成(潜影壳+箱子)',
  ender_chest: '合成(黑曜石+末影之眼)', enchanting_table: '合成(书+钻石+黑曜石)',
  brewing_stand: '合成(烈焰棒+圆石)/村庄', cauldron: '合成(7铁锭)', hopper: '合成(铁锭+箱子)',
  dispenser: '合成(圆石+弓+红石)', dropper: '合成(圆石+红石)', observer: '合成(圆石+红石+下界石英)',
  piston: '合成(木板+圆石+铁锭+红石)', sticky_piston: '合成(活塞+粘液球)', tnt: '合成(火药+沙子)',
  redstone_torch: '合成(木棍+红石)', repeater: '合成(红石火把+红石+石头)', comparator: '合成(红石火把+下界石英+石头)',
  daylight_detector: '合成(玻璃+下界石英+木台阶)', tripwire_hook: '合成(铁锭+木棍+木板)',
  lectern: '合成(书架+木台阶)', grindstone: '合成(木棍+石台阶+木板)', smithing_table: '合成(铁锭+木板)',
  stonecutter: '合成(铁锭+石头)', cartography_table: '合成(纸+木板)', fletching_table: '合成(燧石+木板)',
  loom: '合成(线+木板)', composter: '合成(木台阶)', barrel: '合成(木板+木台阶)', smoker: '合成(熔炉+原木)',
  blast_furnace: '合成(熔炉+铁锭+平滑石头)', campfire: '合成(木棍+煤炭+原木)', soul_campfire: '合成(木棍+灵魂沙+原木)',
  lantern: '合成(铁粒+火把)', soul_lantern: '合成(铁粒+灵魂火把)', chain: '合成(铁粒+铁锭)',
  iron_bars: '合成(铁锭)', glass_pane: '合成(玻璃)', book: '合成(纸+皮革)', bookshelf: '合成(木板+书)',
  writable_book: '合成(书+墨囊+羽毛)', written_book: '书与笔签名', paper: '合成(甘蔗)',
  map: '合成(纸+指南针)/空地图右键', filled_map: '空地图使用/制图台', compass: '合成(铁锭+红石)',
  clock: '合成(金锭+红石)', spyglass: '合成(紫水晶碎片+铜锭)', bundle: '合成(皮革+线)',
  shield: '合成(木板+铁锭)', bow: '合成(木棍+线)/骷髅掉落', crossbow: '合成(木棍+铁锭+线+绊线钩)/掠夺者掉落',
  fishing_rod: '合成(木棍+线)', shears: '合成(2铁锭)', flint_and_steel: '合成(铁锭+燧石)',
  fire_charge: '合成(火药+煤炭+烈焰粉)/猪灵交易', lead: '合成(线+粘液球)/流浪商人',
  minecart: '合成(5铁锭)', chest_minecart: '合成(矿车+箱子)', furnace_minecart: '合成(矿车+熔炉)',
  hopper_minecart: '合成(矿车+漏斗)', tnt_minecart: '合成(矿车+TNT)', rail: '合成(铁锭+木棍)',
  powered_rail: '合成(金锭+木棍+红石)', detector_rail: '合成(铁锭+石质压力板+红石)',
  activator_rail: '合成(铁锭+木棍+红石火把)', boat: '合成(木板)', chest_boat: '合成(船+箱子)',
  oak_boat: '合成(橡木板)', bamboo_raft: '合成(竹板)', armor_stand: '合成(木棍+石台阶)',
  item_frame: '合成(木棍+皮革)', glow_item_frame: '合成(物品展示框+荧光墨囊)', painting: '合成(木棍+羊毛)',
  flower_pot: '合成(红砖)', candle: '合成(线+蜜脾)', lightning_rod: '合成(铜锭)',
  amethyst_block: '合成(紫水晶碎片)', tinted_glass: '合成(玻璃+紫水晶碎片)', calcite: '紫晶洞采集/石匠交易',
  dripstone_block: '滴水石洞采集/合成(石锥)', pointed_dripstone: '滴水石洞采集/流浪商人',
  moss_block: '繁茂洞穴采集/骨粉催生/流浪商人', moss_carpet: '合成(苔藓块)', azalea: '繁茂洞穴采集',
  flowering_azalea: '繁茂洞穴采集', big_dripleaf: '繁茂洞穴采集/流浪商人', small_dripleaf: '繁茂洞穴采集/流浪商人',
  spore_blossom: '繁茂洞穴采集', hanging_roots: '繁茂洞穴采集', rooted_dirt: '杜鹃树下采集',
  mangrove_propagule: '红树采集', cherry_sapling: '樱花树苗掉落', pale_oak_sapling: '苍白橡树苗掉落',
  resin_clump: '苍白橡树受伤流出/嘎枝', creaking_heart: '苍白花园采集嘎枝之心', pale_moss_block: '苍白花园采集',
  pale_hanging_moss: '苍白花园采集', open_eyeblossom: '苍白花园采集', closed_eyeblossom: '苍白花园采集' }
function recipeText (item) {
  const rs = md.recipes[item.id]; if (!rs || !rs.length) return ''
  const r = rs[0]; const counts = {}
  const add = id => { if (id != null && id >= 0) counts[nameOf(id)] = (counts[nameOf(id)] || 0) + 1 }
  if (r.inShape) r.inShape.flat().forEach(add)
  if (r.ingredients) r.ingredients.forEach(add)
  const ing = Object.entries(counts).map(([n, c]) => c > 1 ? `${n}x${c}` : n).join('+')
  return ing ? `合成(${ing}${rs.length > 1 ? ',另有' + (rs.length - 1) + '种配方' : ''})` : ''
}
const blockDrops = {}; const entityDrops = {}
for (const b of md.blockLootArray) for (const d of b.drops || []) (blockDrops[d.item] ||= []).push(b.block)
for (const e of md.entityLootArray) for (const d of e.drops || []) (entityDrops[d.item] ||= []).push(e.entity)
function sourceOf (item) {
  const parts = []
  const rec = recipeText(item); if (rec) parts.push(rec)
  if (SMELT[item.name]) parts.push(SMELT[item.name])
  if (SPECIAL[item.name]) parts.push(SPECIAL[item.name])
  const bd = [...new Set(blockDrops[item.name] || [])].filter(b => b !== item.name).slice(0, 4)
  if (bd.length) parts.push('挖' + bd.join('/') + '掉落')
  const ed = [...new Set(entityDrops[item.name] || [])].slice(0, 4)
  if (ed.length) parts.push('打' + ed.join('/') + '掉落')
  if (md.blocksByName[item.name] && !parts.length) parts.push('采集同名方块' + item.name + '(工具等级/精准采集按方块规则)')
  else if (md.blocksByName[item.name] && !bd.length && !rec && !(SPECIAL[item.name] || '').includes('不可')) parts.push('采集方块')
  if (!parts.length) parts.push('箱子战利品/村民交易/特殊结构获取(不可常规合成采集)')
  return parts.join(';')
}
const items = md.itemsArray.slice().sort((a, b) => a.name.localeCompare(b.name))
const file = path.join(__dirname, 'knowledge.json')
const know = JSON.parse(fs.readFileSync(file, 'utf8'))
for (const k of Object.keys(know)) if (k.startsWith('物品来源·')) delete know[k]
const CHUNK = 55
for (let i = 0; i < items.length; i += CHUNK) {
  const part = items.slice(i, i + CHUNK)
  const key = `物品来源·${part[0].name}-${part[part.length - 1].name}`
  know[key] = { text: '每个物品来源(合成/冶炼/挖方块掉落/打生物掉落/采集/交易战利品全覆盖, 数据minecraft-data 1.21.4): ' +
    part.map(it => `${it.name}=${sourceOf(it)}`).join('；'),
    source: 'default', locked: true }
}
fs.writeFileSync(file, JSON.stringify(know, null, 1) + '\n')
console.log(`物品来源条目 ${Math.ceil(items.length / CHUNK)} 组, 覆盖物品 ${items.length} 个, 知识库总条目 ${Object.keys(know).length}`)
