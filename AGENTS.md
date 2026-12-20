# Blue Editor 本地开发协作规范

## 一、项目核心底线
- **体积优先**：安装包长期控制在 3 MB 以内，能用现有依赖或标准库解决的，严禁新增 Rust / NPM 第三方依赖。
- **双端一致**：改动窗口、标题栏、快捷键或启动流程时，必须同时兼顾 Windows（无边框自绘）和 macOS（原生 Overlay 标题栏）。
- **配置安全**：`settings.json` 读写统一走后端安全加锁合并；遇到损坏配置只兜底运行、绝不清空覆盖原文件。
- **界面克制**：保持「开卷」书页感与简洁设置中心，不轻易加低频开关或下拉框，不在页面暴露内部字段名或技术黑话。
- **更新日志与 Release 格式**：`CHANGELOG.md` 与 Release 的标题和正文一律写普通用户一眼能看懂的大白话，不搞抽象、不堆程序员行话或生硬缩略词（如“编辑器往返”“竞态收敛”“状态同步”等，直接说“文档保存不变形”“改名后图片不裂”）；Git Tag 统一用小写 `vX.Y.Z`（如 `v1.7.0`）轻量标签，不加后缀也不带空格；GitHub Release 标题必须统一为 `Blue Editor vX.Y.Z — 一句话中文核心摘要`（中文全角破折号 `—`，左右各留一个半角空格，如 `Blue Editor v1.7.0 — 推出双模式沉浸体验、重绘松烟皮肤并全面加固版本时光机`），严禁留成光秃秃的 `vX.Y.Z`；正文先列与 `CHANGELOG.md` 一致的大白话更新条目和 `Full Changelog` 链接，再统一附带 `### 更新与下载方式`（含应用内更新、Windows 安装版/便携版实际体积与 Scoop 更新命令、macOS 双架构实际体积与 Homebrew 更新命令及首次打开提示）。

## 二、新需求 / Issue 标准 6 步流程
1. **先摸底现状（DeepSeek V4.1 Flash / HY4 Flash）**：走 `magpie` 通道只读排查相关代码与入口，查清现有实现和隐藏边界，不凭记忆瞎猜。
2. **动手前先审方案（GPT-6.3 Astra `high` 档）**：写出明确技术方案后，先让 **GPT-6.3 Astra**（`pi` 通道 `magpie/blue-sub2api/gpt-6.3-astra`，`thinking: "high"`）对照仓库和底层依赖源码挑刺把关，排掉跨端与竞态大坑再动工。
3. **按难度分流并行施工**：
   - 核心逻辑、跨端窗口行为、精细 UI 与复杂状态联动 → 交给 **GPT-6.3 Astra**（`pi` 通道 `magpie/blue-sub2api/gpt-6.3-astra`，`thinking: "medium"`），前后端按目录隔离并行写；
   - 文档、版本号、更新日志、包管理器同步、Git 提交、自动回复 Issue 等常规跑腿活 → 交给 **DeepSeek V4.1 Flash / HY4 Flash**（`magpie` 通道）。
4. **代码复查与全量测试**：主大脑核对关键 Diff 与跨端衔接点，跑通以下全部检查：
   - 前端：`npm test && npm run build`
   - 后端：`cd src-tauri && cargo check && cargo test`
5. **桌面端真机实测（GPT-6.3 Astra `high` 档）**：凡涉及窗口尺寸/位置、侧栏交互、快捷键、启动打开文件或配置持久化，单测全绿后必须再派 **GPT-6.3 Astra**（`thinking: "high"`）做一次真实桌面端回归实测；实测前先备份 `%APPDATA%\blue.editor.v1\settings.json`，测完原样还原且不留残留进程。
6. **发版与一条龙收尾（DeepSeek V4.1 Flash / HY4 Flash）**：经用户确认后统一升级版本号（`package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json`）并更新 `CHANGELOG.md`，提交推送并打 Tag；Tag 统一用小写 `vX.Y.Z`（如 `v1.7.0`）的轻量标签触发云端打包，不加后缀也不带空格。云端自动创建 Release 后**必须**按以下格式统一修正，再同步 Homebrew Tap 与 Scoop Bucket，并自动回复对应 Issue 后直接按 `completed` 状态关闭：
   - **GitHub Release 标题（左侧目录显示名）**：统一改为 `Blue Editor vX.Y.Z — 一句话中文核心摘要`（中文全角破折号 `—`，左右各留一个半角空格；如 `Blue Editor v1.7.0 — 推出双模式沉浸体验、重绘松烟皮肤并全面加固版本时光机`），严禁留成光秃秃的 `vX.Y.Z`，也严禁在标题里写“往返”之类普通用户看不懂的抽象行话。
   - **GitHub Release 正文**：先列出与 `CHANGELOG.md` 一致的大白话更新条目和 `Full Changelog` 链接，再统一附带 `### 更新与下载方式`（含应用内更新、Windows 安装版/便携版实际体积与 Scoop 更新命令、macOS 双架构实际体积与 Homebrew 更新命令及首次打开提示）。
