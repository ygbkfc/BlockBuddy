# BlockBuddy 技能库（分层架构）

学豆包直播玩 MC / Mindcraft / Voyager 的流畅做法：**流畅不是模型快，是分层**。

- **云端大模型只做高层决策**：每 8 秒看一次结构化状态，输出 `{"say":"...","skill":"collect","args":{"block":"oak_log","count":8}}`。不在本机运行模型。
- **本地技能库连续执行**：`skills.js` 的动作原语（follow/come/goto/collect/mine/craft/fight/flee/eat/sleep/build/organize/store/retrieve/wander/idle/stop）自己寻路、挖、合成、打怪，AI 思考期间身体不停。
- **结构化状态不用看像素**：机器人核心每 5 秒输出 `[state] {pos,hp,food,timeOfDay,inventory,players,hostiles,nearbyBlocks,currentSkill}` 喂给 AI。
- **执行结果反馈**：每个技能结束输出 `[skill-result] {skill,ok,detail}`，面板收集后喂给下一次决策，失败了 AI 换方法。
- **卡住自动脱困**：寻路 20 秒没移动自动跳跃侧移/挖开软方块/换路重算，3 次失败放弃并报告，不原地罚站。
- 每个技能自带超时（6 分钟兜底）、新技能顶掉旧技能、保命优先（fight 血低自动 flee）。

## 接入机器人核心（电脑上的 muse-bot/bot.js）

把 `skills.js` 放到核心目录，bot.js 里加：

```js
const skills = require('./skills').attach(bot, { getMemory: () => memory, saveMemory: () => saveMemory() })
// organize 整理背包(满了自动 store); store 把材料存进自己的临时储物箱(没箱子用8木板合成放安全点)
// 并把箱子坐标+实际内容写进 memory.chests 与 places「临时储物箱」; retrieve 按记忆去箱子取物。
// 不传 getMemory/saveMemory 时技能库自己读写 process.cwd()/memory.json(保留其他字段)。
// 命令通道收到 "skill <名字> <JSON参数>" 时:
if (cmd === 'skill') skills.run(rest[0], JSON.parse(rest.slice(1).join(' ') || '{}'))
// 每 5 秒输出结构化状态:
setInterval(() => { if (bot.entity) console.log('[state] ' + JSON.stringify(skills.state())) }, 5000)
```

面板（server.js）已接好：周期决策循环 + 聊天回复都走技能调度，`skill ...` 在指令白名单内。
电脑唤醒后同步 core/skills.js 到核心目录并按上面三行接入，再真机验证。

## 阶段发育（保命+稳定食物第一）
- `hunt` 打猎（羊优先：肉+羊毛做床），血低/附近有怪先保命；`smelt` 熔炉冶炼自动加燃料等出炉。
- `develop {target:"diamond",minutes:4}` 阶段循环：每轮 `developPlan` 决策——血低吃/躲、饿先打猎、夜里装备不够躲天亮，然后砍树→石镐石剑/熔炉→挖煤火把→挖铁冶炼→铁镐铁剑铁甲→吃饱回血才下探钻石。不去标记地点建房，没人不对空气说话。
- 生存循环监督 develop，技能执行时生存循环让路（skillRunning 互斥），不抢合成窗口。

## 拟人化批次 B（humanize.js，面板侧）
- `core/humanize.js` 纯逻辑零依赖，不碰 skills.js；数据是 memory.json 新增字段：
  `experience[]` 经历流（技能成败/玩家的话/发现/死亡，带标签+重要性+60 秒合并，上限 500）、
  `reflections[]` 反思（重要性累积≥30 或跨日≥8 触发，本地规则合成 2~3 条、只依据真实事件带 sourceIds；
  `buildReflectionPrompt/parseReflectionOutput` 留给可选模型反思）、
  `skillLessons[]` 技能失败一句话教训（带 skill+原因标签，同类合并计数，≥2 次注入标硬规则；
  与死亡教训 `lessons[]` 分开存）、
  `learnedSkills[]` 成功路线/蓝图/组合经验库（成功率排序复用）、
  `humanize{}` 反思水位/已选目标/技能结果去重。
- 规划分层：本地依赖树（木镐→石套→熔炉/火把/床→营地→储备16+32→铁套→钻石，另农场/赶路）
  按背包/地点/箱子算进度与下一步技能，模型只在决策 JSON 里用 `"goal"` 从候选 id 选目标，
  选错/已完成回退本地最优先；skill 留空时本地执行下一步。
- 检索注入：相关性（标签+词重合）+时近性+重要性三因子；决策提示词注入反思/同类教训/相关经历/规划，
  聊天提示词只注入轻量相关记忆（不念规划规矩）。
- server.js 最小接线：collectSkillResults 收集结果入经历流（去重，args 用最近派发补）、
  玩家聊天入经历流、决策/聊天提示词注入、parseDecision 解析 goal。模块未同步时自动关闭不崩面板。
- 单测：`node core/humanize.test.js`（零依赖隔离，不连机器人不写真实记忆）。
- 待统一同步后接：死亡/发现等核心侧事件进经历流（需改 skills.js，本批避冲突未动）、
  游戏内天数（现用自然日做跨日反思，阈值反思为主）、记忆页展示反思/经历（WPF 未动）。

## 面板↔核心协议版本（握手）
- 当前协议 v1。核心目录放 `blockbuddy-core.json`：`{"protocol":1,"version":"核心版本号"}`。
- 面板（server.js）启动机器人前握手：协议号不一致明确报错不启动；文件缺失=旧核心，警告后兼容启动。
- 依赖版本以仓库根 `package.json`/`package-lock.json` 为准（mineflayer 4.39.1、mineflayer-pathfinder 2.4.5、vec3 0.2.0，Node ≥18），`npm ci && npm test` 在干净环境可复现全部单测。
