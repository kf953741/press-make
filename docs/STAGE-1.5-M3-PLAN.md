# Press Make — Stage 1.5 · M3 实施计划（CAS 瘦身 + Three.js 3D + Godot 4）

> 前置基线：Stage 1.5 M0（`d5ca149`）/ M1（`9ea225a`）/ M2（`8ea38dd`，Windows x64 CI Run `46164453600` & macOS arm64 DMG 23/23 全绿）均已正式签发。
> 核心目标：先补齐桌面应用最基础的**完整项目管理闭环（全部项目总览大厅 / 正式新建弹窗 / 打开指定目录与最近项目持久化 / 重命名与安全删除）**与 **CAS 存储瘦身**，再把 Press Make 从单一 Phaser 2D 工作室升级为覆盖 **2D（Phaser）+ 3D Web（Three.js）+ 原生/Web 跨端引擎（Godot 4）** 的多引擎 AI 游戏工作室。
> 交付节奏：按用户最高频刚需与风险拆为 **M3.1 → M3.2** 两拍，每拍独立验收、独立发版。

---

## 一、M3.1 · 完整项目管理大厅 + CAS 存储瘦身 + Three.js 3D 引擎闭环

### 0. 完整项目管理闭环（首要交付：`apps/desktop` + `packages/studio-host` + `apps/workbench`）

1. **全部项目总览大厅（Projects Hub）**
   - 顶栏项目名 / 侧边栏「全部项目」一键进入项目大厅（并可随时返回当前正在编辑的项目）；首次启动若已有项目，优先呈现项目列表卡片而不是盲目自动新建。
   - 卡片网格展示**全部托管项目 + 最近打开的外部目录项目**：项目名称、引擎标签（Phaser 2D / Three.js 3D / Godot 4）、当前版本号（`vN`）、最近修改时间、磁盘占用大小、封面缩略图（自动读取最新版本试玩帧或默认封面），支持搜索与按更新时间排序。
   - 左侧快捷栏不再只显示分不清的同字母小圆钮，提供清晰的悬浮项目信息与一键「全部项目」入口。
2. **正式的新建项目弹窗（New Project Modal）**
   - 点击「新建项目」弹出独立表单：输入**项目名称**、选择**游戏引擎与起始模板**（Phaser 2D / Three.js 3D / Godot 4）、选择**存放位置**（默认托管目录，或点选自定义文件夹），确认后安全创建并进入舞台。
3. **打开指定项目 + 持久化最近项目列表**
   - 一键通过原生系统文件夹选择器打开任意本机 Press Make 项目目录；
   - Main 进程在 `userData/recent-projects.json` 持久化最近打开的外部目录与授权记录，重启后仍可直接在大厅中一键打开（目录已移动/失效时自动标灰并提供「从列表移除」）。
4. **安全删除、重命名与本地目录联动**
   - 新增受控 Main/Worker IPC：`renameProject`、`deleteProject`（含移入系统废纸篓 `shell.trashItem` / 从最近列表移除）、`revealProjectInFolder`（`shell.showItemInFolder`）、`getProjectDiskUsage`；
   - **安全删除闭环**：若删除的是当前活动项目，先有序取消在途任务、关闭预览服务器、释放 SQLite WAL 与目录锁，再经明确二次确认将项目目录移入系统废纸篓（Windows 下确保零 `EBUSY` 占用报错），彻底防误删且立即可撤回。

### 1. CAS 存储瘦身与自动垃圾回收（`packages/core` + `packages/studio-host` + `apps/workbench`）

1. **单文件级 Blob 去重（`.pressmake/cas/blobs/<sha256>`）**
   - 保持对现有整树 `sources/<sourceRev>/tree/` 的向下只读兼容；新写入的源码快照与构建产物大文件改按文件内容 SHA-256 存入 `blobs/<sha256>`（全局唯一一份，同盘优先 `hardlink` / 按需物化），每个版本仅保存轻量的 `source-manifest.json` / `manifest.json` 指针清单。
   - 效果：项目内即便包含数十 MB 贴图、音频或 3D 模型（GLB），迭代 100 轮时未改动资源 **0 额外磁盘占用**。
2. **冷历史构建产物与试玩截图分层裁剪**
   - **源码快照永久可回溯**（体积极小，保证任意历史版本均可恢复）；
   - `artifacts/`（编译产物）与 `evidence/`（试玩帧截图）默认保留：**当前活动版本 + 最近 10 个已提交版本 + 所有已发布/用户收藏版本**；更早版本的缓存产物按策略裁剪，用户若回退到冷历史版本时自动从源码按需重新编译（~1 秒）。
3. **安全可达性 GC 与一键清理入口**
   - 新增 `LocalCasStore.pruneUnreferenced(...)` + 账本引用扫描：仅在无活跃写租约时执行，保留 24 小时保护窗，回收失败/取消尝试留下的孤儿 `sources`、`artifacts`、`evidence` 及未采纳的旧 `candidates`。
   - Workbench 设置/项目菜单提供「项目存储概览 + 一键清理缓存（显示当前占用与可释放 MB）」。

### 2. Three.js 3D 引擎完整闭环（`packages/engines/three-3d`）

1. **100% 复用现有纯 Web 零依赖底座**
   - 实现标准 `EngineAdapter` 契约（`scaffold` / `build` / `verify` / `playtestProfile`），走隔离 `esbuild` 编译，**0 外部二进制依赖**，安装包体积几乎无增长。
   - 直接复用现有跨源 `SealedArtifactServer`、Electron WebGL 舞台、Electron OSR / Playwright 双视口自动试玩门禁与 itch.io HTML5 ZIP 一键导出。
2. **首个内置免 Key 即玩 3D 模板**
   - 提供一个首开即玩、低多边形高辨识度的 3D 轻游戏模板（确定性固定步长模拟 `sim.ts` + Three.js WebGL 渲染 + 兼容 Canvas/SwiftShader 降级检测）。
   - 内置休眠态 `MessageChannel` / Nonce 预览桥：支持 **3D Raycaster 点击对象选中**（向 AI 传递选中 Mesh/节点上下文）、右侧动态 `config.json` 滑条实时热调（速度、视角、光照、物理手感）、贴图/材质槽位生图替换与秒级回退。
3. **多引擎新建与 AI 上下文适配**
   - Workbench 新建项目页支持选择引擎（Phaser 2D / Three.js 3D / Godot 4）；
   - `packages/agent` 根据项目 `engineId` 自动加载对应引擎的 Skill 与 `get_stage_context` 协议（含 Three.js 场景树、相机与材质清单）。

---

## 二、M3.2 · Godot 4 引擎完整闭环（`packages/engines/godot-4`）

> 设计策略：充分借鉴 Oh My Game 在 `ohmygame/godot` 上验证过的轻量化思路（零内置体积、全平台探测、HTTP Range 17 MB 精准抠包 Web 模板、60 帧无头预检），同时补齐其尚未打通的 **自动试玩门禁、实时调参桥、itch.io ZIP 导出与内置受控工具（不强依赖 `npx`）**。

### 1. 零内置体积 + 全平台本机 Godot 4.3+ 自动探测

- **不把 ~150 MB+ 的 Godot 本体塞进 Press Make 安装包**，保持主安装包轻量。
- 按优先级跨平台自动探测本机 Godot 4：
  1. 用户在设置中手动指定的绝对路径（`godotPath`）；
  2. 环境变量 `GODOT_PATH`；
  3. 系统 `PATH` 与平台常规目录（macOS `/Applications/Godot*.app/Contents/MacOS/Godot`；Windows 按官方发行命名如 `Godot_v4.4-stable_win64.exe` / `windows_arm64.exe` **按最新版本号优先**，自动排除 `_console.exe`，同时扫描 WinGet、Scoop 及全盘 Steam 库 `libraryfolders.vdf` 下的 `Godot Engine`）；
  4. 自动识别 Windows/Linux 便携模式（可执行文件同目录存在 `_sc_` / `._sc_`）。
- **版本与变体明确诊断**：
  - 低于 **Godot 4.3** 时提示升级（4.3 才原生支持免线程 Web 导出）；
  - 检测到 **`.mono`（.NET / C# 构建）**时明确提示 Godot 4 暂不支持 C# Web 导出，建议纯 GDScript 项目使用标准版 Godot；
  - 本机未安装时提供清晰的安装/下载引导入口。

### 2. HTTP Range 精准抠包：1 GB 官方模板压成 ~17 MB 一键安装

- Godot 官方每版 `export_templates.tpz` 体积约 **1 GB**，但单线程 Web 导出仅需其中 `web_nothreads_release.zip` 与 `web_nothreads_debug.zip` 两个文件（合计约 **17 MB**）。
- 在 Main 进程实现安全可控的 **HTTP Range 模板安装器**：
  1. 根据 `godot --version` 解析官方版本标签（稳定版指向 `godotengine/godot`，预览版指向 `godotengine/godot-builds`）；
  2. 先用 `HEAD` + 尾部 `Range` 读取 `.tpz`（支持标准 ZIP 与 ZIP64）的 Central Directory；
  3. 仅按字节区间下载上述 2 个文件（服务端拒绝 `206` 时直接失败，绝不回退下载 1 GB 全包），逐文件校验 **CRC-32** 并做大小上限防护；
  4. 原子写入 Godot 官方对应的模板目录（macOS `~/Library/Application Support/Godot/export_templates/<ver>`、Windows `%APPDATA%/Godot/export_templates/<ver>` 或便携版 `editor_data/export_templates/<ver>`），支持进度条展示与随时取消。

### 3. 双通道运行、60 帧无头预检与防写坏模板

1. **内建受控 Godot 工具（不强依赖外部 `npx` 社区 MCP）**
   - `godot_status`：回报当前 Godot 路径、版本、是否标准版、Web 导出模板就绪状态；
   - `godot_run_headless`：在隔离候选目录执行 `godot --headless --path <candidate> --quit-after 60 [scene]`，实跑启动与前 60 帧，提取 `SCRIPT ERROR / ERROR / Parse Error / USER ERROR` 喂回 AI 轮内自愈；
   - `godot_export_web`：串行队列执行（防并发冲突），自动检查并补写 `export_presets.cfg`（强制 `variant/thread_support=false` 免 COOP/COEP 依赖，排除 `.pressmake/*`），依次执行 `--headless --import` → `--headless --export-release "Web"` 生成静态 HTML5 产物并密封进 CAS；
   - `godot_open_editor`：工具栏提供「在 Godot 中打开」按钮拉起本机完整 Godot 编辑器（关闭项目时受控清理）。
2. **薄 `.tscn` + 代码化 GDScript 防写坏首发模板**
   - 首个内置 Godot 4 模板（Compatibility 渲染器）将核心玩法逻辑与参数集中在清晰的 `.gd` 脚本和 `config.json` 中，保持 `.tscn` 极简稳定，配合专用 `godot-4` Skill（保护 `.uid`、禁止手改 `.godot/` 缓存、改完必跑无头检查），最大化 AI 改游与轮内自愈成功率。
3. **补齐 Press Make 全链路护城河（超越现有竞品）**
   - **自动试玩门禁**：Godot 导出的单线程 Web 产物直接进入 Press Make 的 `SealedArtifactServer` + Electron 自动试玩（真 WebGL 渲染、真输入检测、截屏与报错拦截），不过门禁绝不污染当前可玩版本；
   - **实时调参预览桥**：模板内嵌几十行 GDScript `JavaScriptBridge` 轻桥，响应宿主 `MessageChannel` / Nonce 协议，打通右侧动态滑条实时热调与对象信息上报；
   - **一键导出 itch.io HTML5 ZIP**：导出的 Godot Web 产物直接复用现有 HTML5 ZIP 校验与导出流程（同时支持完整导出 Godot 源码工程）。

---

## 三、分拍验收门槛

| 子里程碑 | 核心交付 | 验收门槛 |
| :--- | :--- | :--- |
| **M3.1** | **项目管理大厅**（全部项目卡片预览 / 正式新建弹窗 / 打开指定目录与最近记录 / 重命名 / 显示目录 / 安全移入废纸篓删除）+ CAS 文件级 Blob 去重 + 冷历史裁剪 + 自动 GC + 清理缓存 UI + `@pressmake/engine-three-3d` 首发 3D 模板与全闭环 | 项目全生命周期冒烟（新建指定名与目录 → 大厅预览 → 切换打开 → 重命名 → 删除当前活动项目零句柄占用并安全入废纸篓）+ 连续 30 轮含大贴图迭代磁盘增长验证（未改大素材 0 重复占用 + GC 回收孤儿）+ Three.js 3D 双平台（macOS arm64 + Windows x64 CI）构建/单测/3D 点选热调/WebGL 试玩/ZIP 导出全绿 |
| **M3.2** | `@pressmake/engine-godot-4`（全平台探测 + HTTP Range 17 MB Web 模板安装器 + 60 帧无头预检 + 单线程 Web 导出 + `JavaScriptBridge` 预览桥 + Electron 自动试玩门禁 + ZIP 导出 + 原生打开） | 单元测试（跨平台路径/Steam VDF/版本解析/ZIP & ZIP64 Range 抠包与 CRC-32/预设自动补写）全平台 CI 全绿 + 本机真实 Godot 4.3+ 端到端实跑（模板 17 MB 拉取 → AI 改游自愈 → 舞台直玩热调 → 回退 → 导出 ZIP）+ GPT 审签放行 |
