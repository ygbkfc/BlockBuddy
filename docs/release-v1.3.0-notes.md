# BlockBuddy v1.3.0 发布说明（草稿，未发布）

> 状态：等真机补验批（UI 五页 / F 图标 / 删本地 AI 真机截图）通过后，再打 `v1.3.0` tag
> 触发 .github/workflows/release.yml 构建并发布首个未签名 Release（SignPath 申请前置要求）。
> 本文件是草稿，不要在补验通过前发布。

## BlockBuddy 方块伙伴 v1.3.0

Minecraft AI 陪玩机器人，Blockbox 家族。WPF 原生桌面软件，不用浏览器打开。

### 功能
- 自主生存发育、聊天沟通、长期记忆；保命第一。
- AI 大脑只走云端 API（DeepSeek/通义千问/智谱/Kimi/豆包/OpenAI/硅基流动），
  不在本机运行模型。云端 AI 只做高层决策，本地技能库连续执行，卡住自动脱困。
  没填密钥为基础模式。
- 自定义服务器、机器人名字、性格预设与行为参数。
- 皮肤 3D 查看（第二层体素化、最近邻锐利贴图、待机/走路动画、拖动回正、
  点击压扁回弹、披风可选），导入/导出皮肤 PNG。

### 下载与使用
- 下载 `BlockBuddy-windows.zip`，解压双击 `BlockBuddy.exe`（Windows 10/11，无需安装）。
- 发布包不含默认皮肤（版权归原作者、协议不明确），首次打开请在皮肤页导入自己的皮肤 PNG。
- 本版为未签名首发：若弹 SmartScreen，点「更多信息 → 仍要运行」。
  后续版本申请 SignPath 免费开源签名，批准后发布者显示为 SignPath Foundation。

### 协议与签名政策
- GPL-3.0 开源，全文见仓库 LICENSE。Copyright (C) 2026 小乂656 (guibin)。
- 只有本仓库 GitHub Actions 从公开源码构建、并经维护者批准的 Release 产物才提交签名；
  本地构建的二进制永不签名。
- Free code signing provided by SignPath.io, certificate by SignPath Foundation
  （申请中，批准后生效）
