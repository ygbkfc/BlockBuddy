# BlockBuddy 方块伙伴

BlockBuddy 方块伙伴 — Minecraft AI 陪玩机器人，Blockbox 家族。自主生存发育、聊天沟通、长期记忆，可接 AI API 自定义性格参数与皮肤。

与 Blockbox 方块盒子同家族的独立软件：双击桌面「BlockBuddy 方块伙伴」打开 WPF 原生窗口（PCL 启动器风格布局：左侧导航、卡片、底部大启动按钮），不用浏览器。旧网页版面板保留在仓库（server.js + public/，http://127.0.0.1:8791）。

## 功能
- 复用机器人核心（Mineflayer + ViaProxy 进新版本服，如 26.4），面板启动/停止，默认不自动启动机器人；已有机器人运行时拒绝重复启动防顶号。
- 自定义：服务器地址/端口/版本、机器人名字、性格预设（活泼调皮/沉稳可靠/话痨陪聊/安静发育）+ 自定义性格描述、行为参数（聊天频率、建房开关、家/标记地点、跟随距离；保命优先硬规则常开，发育阶段由主线自动验收）。
- AI 大脑：只走云端 API（DeepSeek/通义千问/智谱/Kimi/豆包/OpenAI/硅基流动等服务商，OpenAI 兼容接口），不在本机运行模型，手机电脑都不用跑大模型。分层架构（学豆包直播/Mindcraft）：云端 AI 每 8 秒看结构化状态只做高层决策（选技能+聊天），本地技能库（`core/skills.js`：跟随/收集/合成/挖矿/战斗/逃跑/进食/睡觉/建造等动作原语）连续执行，AI 思考期间身体不停；技能自带超时、20 秒卡住自动脱困、结构化结果反馈。没填密钥或云端 AI 连不上自动退回基础模式。密钥只存本机 `settings.json`，界面脱敏，绝不进仓库。详见 `core/README.md`。
- 皮肤：3D 查看器（WPF Viewport3D 原生渲染，网页版为 WebGL，头/身体/手臂/腿含外层按皮肤 UV 贴图，拖动旋转、滚轮缩放、自动旋转、待机/走路动画、正面/背面一键切换），导入 PNG（64×64 新格式 / 64×32 旧格式）/导出，导入的皮肤同样 3D 预览。**GitHub Release 发布包（签名包）不带默认皮肤**：默认皮肤下载自 LittleSkin 皮肤库、版权归原作者、协议不明确，为满足 SignPath「无专有组件」要求不进发布包，来源与作者见 skins/README.md；请在皮肤页自行导入皮肤 PNG 使用。离线服皮肤不会自动对所有人可见，需正版账号换肤或服务器 SkinsRestorer 插件，面板内写清接入方式。
- 面板状态：在线状态、位置、血量饥饿、当前计划、游戏聊天日志。
- 记忆板块：长期记忆分类管理（玩家喜好规矩 / 地点 / 经验教训 / 计划 / 知识要点），每条可查看、编辑、删除、手动添加；数据与机器人核心共用本机 `memory.json` + `knowledge.json`，重启不丢，清聊天日志不动记忆。玩家原话进聊天日志，重要内容（名字/喜好规矩/计划/地点）提炼进长期记忆；清空日志不删记忆，记忆页删掉一条就真忘掉、AI 决策不再注入该条。它自己学到的默默记、不汇报，记忆页给主人看和管；AI 决策时自动注入相关记忆摘要（玩家规矩、地点、最近教训/计划/玩家教过的）。

## 软件工程（面板安全与可靠性）
- 面板接口鉴权：只认本机 Host（127.0.0.1/localhost）、同源 Origin，每次启动随机 token（网页由服务端注入，WPF 读 `runtime/panel-token.txt`）；外部网页跨站请求、改 Host 的请求一律拒绝。设置接口字段白名单合并，`coreDir` 等敏感字段不经接口修改，未知字段不落盘。
- AI 接口地址：必须 https、禁止本机/内网地址；常用服务商域名白名单（OpenAI/DeepSeek/通义/智谱/Kimi/豆包/硅基流动等），白名单外域名保存/测试前需在面板二次确认，没确认绝不发请求、密钥不会被发到陌生地址。
- 数据可靠性：`settings.json`/`memory.json`/`knowledge.json` 原子写（临时文件+rename）并保留 `.bak`，主文件损坏启动时自动从备份恢复并记关键错误（面板自检可见最近错误）。日志轮转封顶（bot.log 2MB×4 份）。
- 省 token：周期决策状态无变化且技能正常执行时跳过（最长 60 秒必决策一次）；AI 今日用量（次数/token 粗估）在面板显示，可设每日上限，超限周期决策自动降频、聊天仍可用。
- 启动自检与导入导出：网页面板 AI 卡片有「启动自检」（Node/核心/协议/地址/目录逐项）、「导出/导入配置/记忆」（导出不含密钥与核心目录，导入需确认、密钥不导入、旧文件自动备份）。
- 依赖与测试：`package.json`/`package-lock.json` 锁定 mineflayer 4.39.1、mineflayer-pathfinder 2.4.5、vec3 0.2.0 与 Node ≥18；`npm ci && npm test` 一键语法检查+全部单测（隔离临时目录/端口，不连服务器）。CI 在 push/PR 自动跑测试，发布包附 `BlockBuddy-windows.zip.sha256` 校验清单。
- 面板↔核心协议版本 v1：核心目录放 `blockbuddy-core.json` 写 `{"protocol":1}`，面板启动时握手，不匹配明确报错不启动；没有该文件按旧核心兼容启动并警告。

## 箱子规矩
箱子叫拿才拿：机器人不会自主打开、拿取或存放任何箱子物品；只有玩家明确叫它拿/存时才动箱子。食物靠随身携带与打猎，不靠存粮箱。

## 隐私
密钥、服务器地址、私人配置、长期记忆数据只存本机，已被 `.gitignore` 排除，不进仓库。

## WPF 原生版编译
源码在 `wpf/`（MainWindow.xaml + Program.cs），用 .NET Framework csc + WPF 编译（PCL 同路线，无需 dotnet SDK）：
`powershell -ExecutionPolicy Bypass -File wpf\build.ps1`，产物 `BlockBuddy.exe` 在软件根目录，settings.json/skins/runtime 在 exe 旁边。

## 下载
GitHub Releases 下载 `BlockBuddy-windows.zip`，解压双击 `BlockBuddy.exe`（Windows 10/11）。发布包自带面板（server.js）、bot 核心（core/）与生产依赖；仍需本机装 Node.js ≥18（机器人本体运行环境）。进高于 Mineflayer 支持版本的服务器（如 26.4）还需 Java + ViaProxy 翻译工具，发布包不含 ViaProxy，需自行放置到核心目录 viaproxy/ 下。发布包不含默认皮肤，首次打开请在皮肤页导入自己的皮肤 PNG。首个 Release 为未签名版（SignPath 申请前置要求），首次运行若弹 SmartScreen，点「更多信息 → 仍要运行」；签名批准后的版本发布者显示为 SignPath Foundation。

## 代码签名政策 (Code signing policy)
只有本仓库 GitHub Actions 从公开源码构建、并经维护者批准的 Release 产物才提交签名；本地构建的二进制永不签名。免费代码签名由 SignPath 提供（申请中，批准后生效）：
Free code signing provided by SignPath.io, certificate by SignPath Foundation

## 协议
本项目以 GNU General Public License v3.0（GPL-3.0）开源，全文见 [LICENSE](LICENSE)。Copyright (C) 2026 小乂656 (guibin)。使用、修改、分发本项目代码须遵守 GPL-3.0，包括以相同协议公开衍生作品源码。
默认皮肤版权归原作者，来源见 skins/README.md，不在本项目协议范围内，也不进入 GitHub Release 发布包。
