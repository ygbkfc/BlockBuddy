# rewrite 合并 main / 发布路径（合并准备已执行核查）

## 现状核查（2026-12-23）
- main=954c49b（filter-repo 清历史后），rewrite 在其上直系推进（7079f1a 箱子按归属 + 门禁 P1 批）。
- merge-base(main,rewrite)=main 本身，main...rewrite 左0右N：合并是 fast-forward，无冲突、无需 merge commit。
- 旧克隆全部作废：合并只能在新历史克隆上做，旧副本推任何分支都会带回敏感历史。

## 合并步骤（业主点名后执行）
1. 新克隆 fetch，确认 origin/main 与 origin/rewrite 与本地一致、工作树干净。
2. `git checkout main && git merge --ff-only rewrite`（只许 ff，拒绝则停下报告不强推）。
3. `npm test` 全过（含 check-budgets 行数/空catch 门禁）。
4. 推 main；rewrite 分支保留供门禁复查，业主确认后再删。
5. 同步真机前先备份、只经 8791 重启验证（未点名不碰真机）。

## 发布路径
- 打包：scripts/package-release.ps1 带 exe+server.js+public+core 核心+生产依赖，缺一报错，生成 sha256。
- CI：.github/workflows/ci.yml（npm test + Windows WPF 构建）；release.yml 用同一打包脚本。
- README 如实：需 Node>=18，ViaProxy 不含需自备，不宣称解压双击零安装。
- 未验：Windows 真打包实跑、真机自然触发；发布前须补这两项并经业主点名。

## 待业主拍板
- P0 旧 SHA 的 GitHub 缓存处置（联系平台/改可见性/接受短时可达），未拍板不擅动仓库。
