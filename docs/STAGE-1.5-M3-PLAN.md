> **历史交付记录｜自 2026-12-05 起归档**
>
> 本文保留原始计划、历史交付与验收证据；其中“定稿”“完成”“签发”等仅适用于记录中的版本，不再作为当前路线或新增实现的约束。当前有效架构与路线请看 [docs/ARCHITECTURE-MVP.md](ARCHITECTURE-MVP.md) 与 [docs/adr/README.md](adr/README.md)。

# Press Make — Stage 1.5 · M3 实施计划（项目管理 + 存储瘦身 + 多引擎 + AI 产线与 Codex 重构）

> 前置基线：Stage 1.5 M0（`d5ca149`）/ M1（`9ea225a`）/ M2（`8ea38dd`，Windows x64 CI Run `46164453600` & macOS arm64 DMG 23/23 全绿）均已正式签发。
> 核心目标：先补齐桌面应用最基础的**完整项目管理闭环**与 **CAS 存储瘦身**，把 Press Make 升级为覆盖 **2D（Phaser）+ 3D Web（Three.js）+ 原生/Web 跨端引擎（Godot 4）** 的多引擎工作室；再通过 **M3.3** 将「拉高创作上限的轮内 AI 工作流（专业游戏制作 Skill + 轮内主动试玩看图 + 美术加工工具 + 可选 Plan/问卷）」与「重构后的高性能/分层权限 Codex 底座」嫁接到我们「永远改不坏的硬门禁」上，实现正面超越 Oh My Game。
> 交付节奏：按刚需与风险拆为 **M3.1 → M3.2 → M3.3** 三拍，每拍独立验收、独立发版。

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

## 三、M3.3 · AI 游戏创作产线升级 & Codex 运行时重构（正面超越 Oh My Game）

> 核心策略（与 Codex GPT `gpt-6.2-sol` 联合评审定稿）：守住 Press Make 的「改不坏下限」（候选隔离、锁定规则硬校验、宿主独立试玩门禁、改坏零污染），同时彻底补齐「轮内创作上限」并根治 M2 阶段遗留的 Codex 重复搬运、冷启动失忆、协议 bug 与权限过死问题。

### 1. Codex 运行时与存储底座重构（性能、连续性与 3 项源码隐患修复）

1. **消除候选目录双重搬运 + 面向大素材（3D / Godot / Unity / Blender）的流式存储**
   - **一次物化、直接编辑**：将可写候选目录首次就直接物化在项目 `.pressmake/` 元数据目录之外，由 Codex 直接在其中读写（保留对 `.pressmake/` 的彻底拒绝访问，但彻底砍掉 `staging → codex-work → staging` 的来回全量复制）；同时补齐私有 `TMPDIR` 写权限，防止依赖临时文件的构建/脚本命令失败。
   - **高速物化与按引擎排除缓存**：macOS APFS 同卷优先使用 CoW 克隆（`clonefile`），其他卷使用独立副本（硬链接仅限于受保护的不可变 CAS 存储，绝不直接暴露给工作区）；按引擎自动排除 `.godot/`、Unity `Library/`、`node_modules/` 等派生缓存（严格保留 `.uid`、`.meta` 与源素材）。
   - **根治大文件「先提交后同步失败」隐患**：将 `LocalCasStore.snapshotSource` / `restoreSource` 从整树加载进内存改为流式校验与写入，并在 SQLite 提交前校验可恢复性（取消硬编码 64 MiB 单文件同步上限对大 `.glb` / `.blend` 的破坏），确保工作区发布原子且可安全重试。
2. **修复 Skills 注入协议缺陷 & 统一双引擎宿主工具桥**
   - 修正 `codex-session.ts` 调用 `skills/extraRoots/set` 时参数名误传 `roots` 的协议错误（Codex `0.172.0` 要求 `extraRoots`），去掉静默 `.catch(() => {})`，增加真实 Skill 发现与调用回归测试。
   - 打通 Codex 与 Pi/BYOK 的统一宿主工具桥，确保受控 Godot 工具（`godot_status` / `godot_run_headless` / `godot_export_web`）及后续引擎/资产工具对双后端一视同仁。
3. **项目级热进程 + 分支式会话连续性（告别每轮 `ephemeral` 冷启动）**
   - 用项目级常驻热 `codex app-server`（后续按账号、CLI 版本、技能与权限配置隔离扩展池化）替代每轮启停子进程。
   - 将 `threadId + lastTurnId` 绑定到已提交 `revision`：每次候选从已接受节点通过官方线程分支（`thread/fork`）拉出新分支，轮内自修复沿用该分支，试玩通过后随 revision 一起推进；若失败、取消或回滚，直接恢复到已接受节点（保留完整工具结果、截图上下文与 Prompt Cache 命中率，兼容失败时再降级为已接受摘要交接）；开放推理深度配置（不再强制死锁 `medium`）。
   - 工具回调严格核对 `project / attempt / thread / turn`，取消后等待子进程与回调彻底收尾再复用。
4. **分层安全权限（释放 Codex 能力，不丢安全边界）**
   - **`web_search`**：普通创作模式默认恢复 `cached`（可查阅 Godot / Three.js / Blender 官方文档与报错），需要实时信息时按需切 `live`，仅严格离线隔离模式保留 `disabled`；搜索结果按不可信外部数据处理，避免携带私有源码与凭据。
   - **Shell 网络权限**：默认保持沙盒断网（依赖、Godot 模板与素材优先由宿主按来源、版本和哈希受控下载），确需命令联网时支持按项目与单次操作授权放行（配合可验证域名代理）；**游戏运行态与试玩环境始终保持 100% 断网隔离**。
   - **用户本机外部 MCP**：默认关闭且兼容探活阶段不启动（防止坏 MCP 拖垮应用启动），但在项目设置中支持**按项目白名单勾选放行指定外部 MCP / 工具**（默认只读能力优先、外部写操作单独授权，自动屏蔽递归自连），并显式核验 `apps` / `hooks` / `multi_agent` 能力状态。

### 2. 游戏工作室方法论 Skill 体系（拉高 0→1 创作上限）

- 升级现有的 20 行纯技术约束，构建按引擎与领域按需挂载的专业游戏制作 Skill 套件：
  - `game-studio`（总编排 SOP：玩法核心循环与视觉方向文档 → 最小可玩切片验证 → 资产清单生产 → 整体验收，防止一上来写散或用方块糊弄主视觉）；
  - `game-ui-frontend`（视觉层级、配色与字体体系、克制 HUD、桌面/移动端无溢出与触控适配）；
  - `game-juice-tuning`（打击感、相机/粒子/音效反馈与 `config.json` 滑条热调设计）；
  - `sprite-2d-pipeline` / `3d-asset-pipeline`（2D 精灵与 3D GLB/贴图规范与导入校验）；
  - `game-playtest-qa`（可玩性、重开一致性与视觉自检标准）。

### 3. 轮内「睁眼改游」闭环与多媒体加工工具桥

1. **轮内主动试玩与看图工具（`pressmake_playtest_candidate`）**
   - 允许 Codex 在**同一轮改代码过程中**直接对当前候选执行构建、真实键鼠/触控输入、读取游戏状态快照与控制台报错，并**将实机截图直接以图片形式返回给 Codex**，看到黑屏、遮挡或穿模当场继续修改。
   - 最终发布门禁仍由宿主独立复跑完整双视口试玩并严格绑定产物哈希（防止 AI 自证）；宿主启动的 Godot 等原生构建/试玩子进程同样纳入独立环境与路径隔离。
2. **失败截图喂回自动自愈（多模态 Repair）**
   - 升级 `TurnOrchestrator` 的 `repairFeedback`：当校验或试玩拒绝候选时，把**失败关键帧截图 + 场景 / seed / 断言失败与控制台错误摘要**一并喂回 Codex，告别纯文字盲修；同时为关键玩法锁定规则补充可执行断言。
3. **轮内美术与音频加工工具**
   - 通过统一宿主工具桥向 Codex 开放去背景抠图、裁图、精灵表切图（`image_grid_split`）、素材库检索与复用（`library_search` / `library_use`）以及基础音效/BGM 生成，产出直接落入候选资产槽位并受版本回滚管辖。

### 4. 可选 Plan Mode 与轮内短问卷（`questionnaire`）

- 面向从 0 建游戏或跨模块大改动提供可选 **Plan Mode**（在 Codex 权限配置与宿主工具桥双层强制只读）：先读项目 → 遇高影响玩法或美术分歧时通过轻量 UI 问卷卡片（1–3 题）向创作者确认 → 输出绑定当前 `sourceRev` 的结构化实施计划（源码变更时自动触发计划重校验）→ 创作者批准后才发放候选写权进入执行。

---

## 四、分拍验收门槛

| 子里程碑 | 核心交付 | 验收门槛 |
| :--- | :--- | :--- |
| **M3.1** | **项目管理大厅**（全部项目卡片预览 / 正式新建弹窗 / 打开指定目录与最近记录 / 重命名 / 显示目录 / 安全移入废纸篓删除）+ CAS 文件级 Blob 去重 + 冷历史裁剪 + 自动 GC + 清理缓存 UI + `@pressmake/engine-three-3d` 首发 3D 模板与全闭环 | 项目全生命周期冒烟（新建指定名与目录 → 大厅预览 → 切换打开 → 重命名 → 删除当前活动项目零句柄占用并安全入废纸篓）+ 连续 30 轮含大贴图迭代磁盘增长验证（未改大素材 0 重复占用 + GC 回收孤儿）+ Three.js 3D 双平台（macOS arm64 + Windows x64 CI）构建/单测/3D 点选热调/WebGL 试玩/ZIP 导出全绿 |
| **M3.2** | `@pressmake/engine-godot-4`（全平台探测 + HTTP Range 17 MB Web 模板安装器 + 60 帧无头预检 + 单线程 Web 导出 + `JavaScriptBridge` 预览桥 + Electron 自动试玩门禁 + ZIP 导出 + 原生打开） | 单元测试（跨平台路径/Steam VDF/版本解析/ZIP & ZIP64 Range 抠包与 CRC-32/预设自动补写）全平台 CI 全绿 + 本机真实 Godot 4.3+ 端到端实跑（模板 17 MB 拉取 → AI 改游自愈 → 舞台直玩热调 → 回退 → 导出 ZIP）+ GPT 审签放行 |
| **M3.3** | **AI 游戏创作产线升级 & Codex 运行时重构**（消除双重搬运与流式大文件存储 + 修复 `extraRoots` 协议与统一工具桥 + 项目级热进程与 revision 绑定线程分支 + 分层 `web_search`/网络/外部 MCP 权限 + 专业游戏工作室 Skill 套件 + 轮内主动试玩看图 + 多模态失败截图自愈 + 美术/音频加工工具 + 可选 Plan Mode 与短问卷） | 在 **Web/Three.js 与真实 Godot 4** 上跑通轮内试玩看图、多模态截图自愈与 Plan/问卷端到端闭环；使用 Unity/Blender 级大素材样本（>64 MiB `.glb`/`.blend`）压测流式存储与 CoW 物化；量化验证首工具延迟、单轮磁盘写入量、峰值内存与 `cachedInputTokens` 命中率提升；验证拒绝发布、取消与崩溃重启后，源码、预览和已接受 Codex 会话节点严格指向同一 revision → GPT 审签放行 |

---

## 五、双平台签发台账（M3.1 / M3.2 / M3.3 全部完成）

| 里程碑 | 签发提交 | Windows x64 CI | macOS arm64 & 实机工具复验 | Codex GPT 独立审查闭环 |
| :--- | :--- | :--- | :--- | :--- |
| **M3.1 + M3.2** | `0cd4231` | Run [`46183850084`](https://github.com/kf953741/press-make/actions/runs/46183850084) 全绿 | macOS arm64 双 `$TMPDIR` 全单测 + DMG 24/24 冒烟 + 本机真实 **Godot 4.7.2** 无头校验/Web 导出/双视口试玩全通 | 三轮严格对抗审查后由 GPT 直接收口全部 2 P0 + 6 P1 + 3 项细节并复验签发 |
| **M3.3** | `a7d44a2`（首版）→ `4dd8575`（审查收口） | Run [`46192252645`](https://github.com/kf953741/press-make/actions/runs/46192252645)（`11m9s`，17/17 套件全绿 + NSIS 安装版 `--gpu-probe` & `--force-canvas2d` 24/24 冒烟 + 覆盖升级/静默卸载） | macOS arm64 双 `$TMPDIR` `119 passed / 2 skipped` + `/tmp` 仓 Codex 回归 `14/14` + DMG 仓外审计（`symlinks=0, playwright=0, studio_skills=6`）与 24/24 冒烟 + 本机 **Codex CLI 0.172.0**（`skills/extraRoots/set` 实测 `{}`）、**Three.js 3D**（12/12 + 2 截屏）与 **Godot 4.7.2**（12/12 + 2 截屏）实跑全通 | GPT（`gpt-6.2-sol`, `max`）独立审查发现 3 P0 + 11 P1 + 5 P2，按直接交接规则由 GPT 一次性收口并新增 9 套回归（含 Playwright `workbench-plan.test.ts` 与 `worker-bridge.test.ts`），主协调者双平台复验后正式签发 |
