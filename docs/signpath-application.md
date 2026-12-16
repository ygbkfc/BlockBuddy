# SignPath 免费开源签名申请材料（草稿，未提交）

## 申请入口
https://signpath.org/apply （SignPath Foundation 开源项目免费签名）

## 申请表可直接填的内容
- Project name: BlockBuddy
- Repository URL: https://github.com/ygbkfc/BlockBuddy
- Project description: BlockBuddy is an open-source Windows desktop app (WPF) that runs a Minecraft AI companion bot. It connects to a Minecraft server as a bot player, survives and develops autonomously, chats with players, and can use a cloud AI API (user-provided key) for high-level decisions while a local skill library executes actions. Customizable personality, behavior parameters and player skins with a 3D skin viewer.
- License: GPL-3.0（用户已拍板，LICENSE 全文已入仓库）
- Build system: GitHub Actions (windows-latest, .github/workflows/release.yml)
- Artifacts to sign: BlockBuddy.exe（CI 构建产物，经 actions/upload-artifact 上传后提交签名）
- Download page: GitHub Releases

## 资格核对（SignPath Foundation 要求）
- [x] 公开仓库：ygbkfc/BlockBuddy 已公开
- [x] OSI 批准协议：GPL-3.0，LICENSE 全文已入仓库
- [ ] 已有可签名形态的正式发布：暂无 GitHub Release，需先发一版（未签名）Release
      （v1.3.0 发布说明草稿见 docs/release-v1.3.0-notes.md，等真机补验后打 tag 发布）
- [x] 功能文档：README 已写功能/构建/隐私/下载/代码签名政策
- [x] 自动化构建：release.yml 已备（GitHub 托管 runner 构建、上传 artifact）
- [ ] MFA：GitHub 与 SignPath 账号都必须开双重验证（用户本人操作）
- [ ] 角色：Authors / Reviewers / Approvers 需具名；每版签名需 Approver 人工批准
- [x] 代码签名政策：README 已加政策章节 + 原文署名（Release 页发布时同步）
      "Free code signing provided by SignPath.io, certificate by SignPath Foundation"
- [x] 第三方组件风险已处理：skins/ 六款默认皮肤来自 LittleSkin，版权归原作者、协议不明确；
      release.yml 打包明确排除 skins 并断言包内无 PNG，签名发布包不带这六款皮肤，
      README 已说明用户自行导入皮肤；Mineflayer/ViaProxy 不在仓库内、不进签名包。
- [!] 声誉要求：SignPath 要求项目有一定可验证声誉，新项目（0 星）可能被要求先积累
      发布与用户记录，审核时长公开说法不一（数天到 1-2 周），以官方回复为准。

## 批准后配置步骤
1. 安装 SignPath GitHub App 到 ygbkfc/BlockBuddy 仓库（用户授权）。
2. SignPath 后台建 Project（slug: blockbuddy）、Signing policy（release-signing）、
   Artifact configuration，关联 GitHub.com trusted build system。
3. 建 CI 专用用户（Submitter 权限）生成 API token，存 GitHub 仓库 Secret：
   SIGNPATH_API_TOKEN（不要发到聊天、不要进仓库文件）。
4. 取消 release.yml 里 SignPath 步骤注释，填 organization-id 等三项。
5. 打 tag 发版：CI 构建 → 上传 artifact → 提交 SignPath → Approver 邮件批准 →
   签名产物下载回 CI → 发 Release。发布者显示为 SignPath Foundation。

## 弹窗预期（说清）
签名后 SmartScreen 不再显示"未知发布者"，但新证书信誉积累期仍可能弹
"Windows 已保护你的电脑"（更多信息→仍要运行），下载量上来后逐渐消失；
不是第一天完全零弹窗。
