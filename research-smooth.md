# Mineflayer 机器人流畅丝滑调研（中国+外网，2026-12-16）

结论先说：丝滑不是模型聪明，是三层分工——云端模型只做高层决策（几秒一次），本地技能库连续执行（tick 级），反射层保命（300ms 循环）。动作停顿主要来自：技能衔接空档、寻路重算、没自动装备、攻击时机错。下面每条标=有官方文档/论文/成熟项目实证；=对我们 26.4+ViaProxy 路径还没真机测过。

## 1. Pathfinder 设置（解决一格高看不见、卡墙、乱挖）

mineflayer-pathfinder Movements 参数：
```js
const { pathfinder, Movements, goals} = require('mineflayer-pathfinder')
const m = new Movements(bot)
m.allowSprinting = true // 疾跑，默认开
m.allowParkour = true // 跳 1-3 格沟，默认开
m.allow1by1towers = true // 垫脚柱上高，默认开
m.canDig = true // 寻路可挖方块，默认开；家里/基地半径内切 false 防乱挖
m.canOpenDoors = true // 开木门栅栏门不挖
m.maxDropDown = 4 // 最大下落，防摔死（按血量动态：血低设 2）
m.digCost = 1; m.placeCost = 1
m.scafoldingBlocks.push(bot.registry.itemsByName.netherrack.id) // 垫路材料扩充：泥土/圆石/下界岩
m.blocksCantBreak.add(...) // 箱子/工作台/熔炉/床/玩家建筑方块禁挖
bot.pathfinder.setMovements(m)
bot.pathfinder.thinkTimeout = 10000 // 上游默认 5000，长路易超时假死；有项目建议 20000
```
- 一格高障碍：pathfinder 本身支持 ascend 跳上一格，卡住多因 movements 被改坏或目标点在方块内。用 GoalNear(x,y,z,1~2) 不要 GoalBlock 精确点；跟随用 GoalFollow(entity,2) dynamic=true。
- 长距离：分段路标（每 32-64 格一段 GoalXZ），环境变自动重算；直线通视先直走不算路（中国项目 dsh-minecraft-bot 的 Baritone 式兜底：视线通直接走、折线拉直、八方向斜走）。
- Baritone 参数参考：allowSprint=true、sprintAscends=true（上坡提前跳）、allowParkour 默认 false（拐角不可靠，机器人可开但要验）、allowDownward=false 时挖楼梯不挖竖井（正合禁止垂直下挖）、costHeuristic≈3.5、mineGoalUpdateInterval=5 tick 重扫。
- 26.4 ViaProxy 下 parkour/垫柱/游泳的物理同步，需隔离服逐项测。

来源：https://app.unpkg.com/mineflayer-pathfinder@2.4.5/files/readme.md ；https://levimc.org/bedboo/guide/plugins ；https://baritone.leijurv.com/baritone/api/Settings.html ；https://github.com/wenwen3568/dsh-minecraft-bot/

## 2. 战斗跳劈暴击（解决空手打、暴击失败）

暴击条件（Java 版，Minecraft Wiki）：下落中（vy<0、离地）、攻击冷却 ≥84.8%、不疾跑（疾跑变击退攻击）、不在水/梯子/藤蔓/蛛网、不骑乘、无缓降/失明/漂浮。暴击 +50% 伤害。
代码模式：
```js
async function critAttack(bot, target){
await equipHighestAttack(bot) // 先拿最强武器
bot.setControlState('sprint', false) // 关疾跑
await bot.lookAt(target.position.offset(0, target.height*0.8, 0), true)
bot.setControlState('jump', true)
// 等下落阶段再出手
await waitFor(()=> bot.entity.velocity.y < -0.05 &&!bot.entity.onGround)
bot.setControlState('jump', false)
bot.attack(target)
await sleep(weaponCooldownMs) // 剑 625ms(攻速1.6)、斧 1000ms(攻速1.0)，等冷却≥85%
}
```
- 武器选择Mindcraft equipHighestAttack：剑/斧优先（排除镐），按 attackDamage 排序；镐/锹兜底。打动物同逻辑。
- 现成插件：mineflayer-pvp（追击+冷却+盾牌，bot.pvp.attack(target)，远程怪设 followRange=1 防停在攻击距离外）；@nxg-org/mineflayer-custom-pvp 宣称 80-100% 暴击率（hop/packet/reactive 三模式）。
- 绕圈走位：攻击间隙 strafe 侧移 + 保持 2.5-3 格距离，血低 flee。

来源：https://minecraft.wiki/w/Recover （Melee attack 条目）；https://deepwiki.com/aeromechanic000/minecraft-ai/3.2-skills-system ；https://npm.io/package/@nxg-org/mineflayer-custom-pvp ；https://levimc.org/bedboo/guide/plugins

## 3. 自动装备工具（解决空手挖石）

mineflayer-tool：`await bot.tool.equipForBlock(block, {requireHarvest:true})` 自动选最合适工具（认附魔/耐久），没能采的工具抛 NoItem——正好触发先合成逻辑，不空手挖。
插件全家桶（成熟项目标配）：pathfinder + tool + collectblock（就近采集、背包满存箱）+ armor-manager（拾取自动穿最优盔甲/盾）+ auto-eat（饥饿<18 自动吃，setOpts({minHunger,priority,bannedFood})，禁食腐肉/蜘蛛眼/河豚）+ pvp。中国项目 dsh-minecraft-bot 五插件打包验证过同一组合。
- collectblock：collect(blocks) 前备好工具和垫路方块，chestLocations 背包满自动存。
- 这些插件在 26.4 ViaProxy 下的兼容性，逐个隔离测再上正式服；auto-eat 是 ESM 需动态 import。

来源：https://npm.io/package/mineflayer-tool ；https://github.com/wenwen3568/dsh-minecraft-bot/ ；https://levimc.org/bedboo/guide/plugins

## 4. Mindcraft / Voyager 架构（解决言行不一致、停顿、不会学）

Mindcraft（开源，Mineflayer+LLM）：
- ActionManager 单执行槽：runAction(label,fn,{timeout,resume})，新动作 stop 旧动作（interrupt 标志+等待），检测快速/无限循环。言行一致靠这个：聊天汇报绑定当前 action label。
- Agent update 300ms 循环：modes（保命/避障/战斗/采集反射层）+ self_prompter（没指令自己找事干）+ 任务完成检查。反射层不经过 LLM，所以保命不卡模型延迟。
- 技能库 skills.js 38-130+ 原子技能（移动/采集/合成/战斗/箱子），commands 一次一个命令、结果字符串回喂历史；world.js 只读感知；full_state 结构化状态快照喂模型。
- 模式层 modes.js：self-preservation、obstacle avoidance、combat、resource collection——对应我们的保命优先。
Voyager（论文 arXiv:2305.16291）三件套：
- 自动课程：模型按当前状态提议下一个可达目标（发育阶段推进）。
- 技能库：成功程序存库、按描述 embedding 检索 top-5 复用组合（craftIronPickaxe 调用 smeltIronOre 调用 mineBlock）。
- 迭代提示：环境反馈+执行错误+自验证批评，三通道喂回修正，最多 4 轮。死亡/失败记教训就是这个的简化版。
- 效果：物品收集 3.3x、科技树推进快 15.3x（论文数据，GPT-4）。
中国项目 minecraft-companion：身体控制权锁 guardian 保命 > 玩家任务 > 自主生活，动作统一 withBody 防抢身体——和 ActionManager 同思想，可直接借。
Voyager 式代码生成技能在免费小模型（glm-4-flash）上质量未知；建议只学课程+技能库+反馈循环，不让小模型写代码执行。

来源：https://arxiv.org/abs/2305.16291?context=cs ；https://voyager.minedojo.org/ ；https://codewiki.google/github.com/mindcraft-bots/mindcraft ；https://deepwiki.com/kolbytn/mindcraft/3.3-skills-library ；https://lobehub.com/mcp/buaichilajiao-minecraft-companion

## 5. 生存发育逻辑（可落地状态机）

多项目共识流程：砍树→木镐（木工具非必要不做）→挖石→完整石套+熔炉→烤肉储备（身上熟食≥16）→羊毛床设重生点→挖煤火把→挖铁冶炼→铁套→下探钻石（楼梯/鱼骨矿道，禁垂直下挖，allowDownward=false 思想）→农场畜牧→分类箱子。
- 夜里干活：带火把照明继续，怪近战斗/撤退，血低才躲；有床全员睡跳夜。
- 挖矿：legitMine 只挖看得见的矿更像真人；mineGoalUpdateInterval=5 tick 重扫矿脉；掉落物拾取等待 250ms。
- 食物：auto-eat 阈值饥饿<18 吃、血<16 也吃；储备不足优先 hunt/farm，言行绑定当前技能。

## 6. 落地优先级清单

1. 装五插件（tool/collectblock/armor-manager/auto-eat/pvp）隔离验 26.4 兼容
2. Movements 按上表设，thinkTimeout 10000，家里 canDig=false 动态切换
3. ActionManager 单槽+300ms 反射层（保命/吃/逃），LLM 只选技能
4. critAttack 下落出手+关疾跑+等冷却，equipHighestAttack 前置
5. 发育状态机+自动课程（阶段目标），失败反馈记教训收紧阈值
6. 流畅度指标：移动停滞率、技能衔接空档 ms、暴击率，隔离复测报数
