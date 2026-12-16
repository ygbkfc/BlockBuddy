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
