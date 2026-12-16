# BlockBuddy 方块伙伴

BlockBuddy 方块伙伴 — Minecraft AI 陪玩机器人，Blockbox 家族。自主生存发育、聊天沟通、长期记忆，可接 AI API 自定义性格参数与皮肤。

与 Blockbox 方块盒子同家族的独立软件：双击桌面「BlockBuddy 方块伙伴」打开 WPF 原生窗口（PCL 启动器风格布局：左侧导航、卡片、底部大启动按钮），不用浏览器。旧网页版面板保留在仓库（server.js + public/，http://127.0.0.1:8791）。

## 功能
- 复用机器人核心（Mineflayer + ViaProxy 进新版本服，如 26.4），面板启动/停止，默认不自动启动机器人；已有机器人运行时拒绝重复启动防顶号。
- 自定义：服务器地址/端口/版本、机器人名字、性格预设（活泼调皮/沉稳可靠/话痨陪聊/安静发育）+ 自定义性格描述、行为参数（保命优先、聊天/调皮频率、发育阶段、建房开关、家/标记地点、跟随距离）。
- AI 大脑：只走云端 API（DeepSeek/通义千问/智谱/Kimi/豆包/OpenAI/硅基流动等服务商，OpenAI 兼容接口），不在本机运行模型，手机电脑都不用跑大模型。分层架构（学豆包直播/Mindcraft）：云端 AI 每 8 秒看结构化状态只做高层决策（选技能+聊天），本地技能库（`core/skills.js`：跟随/收集/合成/挖矿/战斗/逃跑/进食/睡觉/建造等动作原语）连续执行，AI 思考期间身体不停；技能自带超时、20 秒卡住自动脱困、结构化结果反馈。没填密钥或云端 AI 连不上自动退回基础模式。密钥只存本机 `settings.json`，界面脱敏，绝不进仓库。详见 `core/README.md`。
- 皮肤：3D 查看器（WPF Viewport3D 原生渲染，网页版为 WebGL，头/身体/手臂/腿含外层按皮肤 UV 贴图，拖动旋转、滚轮缩放、自动旋转、待机/走路动画、正面/背面一键切换），内置默认皮肤（下载自 LittleSkin 皮肤库，来源与作者见 skins/README.md）选择/导入 PNG（64×64）/导出，导入的皮肤同样 3D 预览。离线服皮肤不会自动对所有人可见，需正版账号换肤或服务器 SkinsRestorer 插件，面板内写清接入方式。
- 面板状态：在线状态、位置、血量饥饿、当前计划、游戏聊天日志。

## 隐私
密钥、服务器地址、私人配置、长期记忆数据只存本机，已被 `.gitignore` 排除，不进仓库。

## WPF 原生版编译
源码在 `wpf/`（MainWindow.xaml + Program.cs），用 .NET Framework csc + WPF 编译（PCL 同路线，无需 dotnet SDK）：
`powershell -ExecutionPolicy Bypass -File wpf\build.ps1`，产物 `BlockBuddy.exe` 在软件根目录，settings.json/skins/runtime 在 exe 旁边。
