> **历史交付记录｜自 2026-12-05 起归档**
>
> 本文保留原始计划、历史交付与验收证据；其中“定稿”“完成”“签发”等仅适用于记录中的版本，不再作为当前路线或新增实现的约束。当前有效架构与路线请看 [docs/ARCHITECTURE-MVP.md](ARCHITECTURE-MVP.md) 与 [docs/adr/README.md](adr/README.md)。

# Press Make — Stage 1.5 M4 实施计划（创作者生产力基建、安全源码直编、资产试听与 Blender/GLB 3D 管线底座）

> 基线：基于 M3.3 审查收口提交 `main@4dd8575`（M0/M1/M2/M3.1/M3.2/M3.3 全部双平台闭环）。
> 目标：在不破坏 Press Make「本地优先、零云端算力、每版自动试玩门禁、永不破坏当前可玩版本」铁律的前提下，补齐创作者高频刚需的四大基础能力，并为后续 Blender / Unity 等多引擎与 3D 资产产线打牢底座。

---

## 一、四个核心交付模块

### M4.1 · 内置源码浏览器与验证式手工直编（Code Explorer & Verified Manual Edit）
- **痛点**：创作者需要快速查看项目源码（`src/game/sim.ts`、`scripts/main.gd`、`src/config.json`、`design-constraints.json` 等）或手动微调几行逻辑，但跳出工具修改不仅割裂，还容易直接改坏当前可玩版本。
- **架构与实现**：
  1. `StudioHost` 新增受限工作区只读/受控写入接口：
     - `listWorkspaceFiles`：复用 `collectTrackedFilesStrict` 规则（严禁暴露 `.pressmake/`、`.git/`、`node_modules/` 与 symlink），返回相对路径、字节数、类型分类（`code` / `json` / `image` / `audio` / `model3d` / `other`）和可编辑标记。
     - `readWorkspaceFile`：验证路径合法、非符号链接、常规文件且大小 ≤ 1 MiB、非二进制 NUL 字节，返回 UTF-8 源码与 `sha256Hex`。
     - `submitManualFileEdit`：将创作者编辑的文件列表送入 `TurnOrchestrator`（`kind: "edit"`，隔离候选工作区写入 -> `validate` -> `build` -> 双视口 `Playtest` 门禁 -> 原子提交 `vN+1`），确保手工改代码同样受试玩门禁保护，失败绝不破坏当前可玩版本，成功即可一键撤销或与上一版同起点 A/B 对比。
  2. Desktop IPC / Preload / Worker 全链路透传与 Zod 严格校验。
  3. Workbench 舞台新增 **「代码」(`code`)** 标签页：左侧目录文件树 + 右侧等宽代码编辑区（支持未保存状态指示、`Cmd/Ctrl+S` 快捷保存、一键还原草稿、一键「验证并保存版本」）。

### M4.2 · 项目生命周期进阶：一键克隆项目（Duplicate）与纯净独立源码 ZIP 导出
- **痛点**：创作者希望从已有可玩原型快速分叉实验新玩法（Clone），或导出不含 `.pressmake/` 历史记录的纯净引擎源码包用于 Git 协作、本地 VSCode / Godot 二次开发。
- **架构与实现**：
  1. `StudioHost` / `project-lifecycle.ts` 新增 `duplicateProject`：
     - 在只读校验下克隆源项目最新已验证源码快照（若无已提交版本则克隆基线快照），绝不复制源项目的 `.pressmake/` 账本与 CAS 历史。
     - 为副本分配全新 `projectId`、独立 `ledger.sqlite` 与 CAS，并同步更新 `project.json`（及 `project.godot` 名称），保证克隆后即刻可打开、构建与独立演进。
  2. `StudioHost` 新增 `exportSourceZip`：
     - 从不可变 CAS 源码快照（支持指定版本 `revision` 或当前最新 `sourceRev`）确定性打包标准 ZIP（复用 `buildDeterministicZip`，统一 POSIX 路径、零 symlink、零 `.pressmake/`、含全部跟踪源码与资源）。
  3. Workbench UI：
     - 项目大厅（Hub）每张项目卡片增加 **「克隆」** 操作；
     - 顶部工具栏提供 **「导出源码 ZIP」**（与原有「导出 ZIP（HTML5 可玩包）」清晰区分）。

### M4.3 · 舞台实时诊断抽屉 + 素材页音频试听与 3D 资产检视
- **痛点**：创作者与 AI 迭代时缺少即时可见的运行时遥测（tick、phase、seed、对象数量、桥接模式），且 M3.3 引入了 WAV 音效合成与 3D 资产后，素材页缺少音频试听与 `.glb` 资产列表展示。
- **架构与实现**：
  1. `StudioHost` 新增 `readWorkspaceMediaAsset`：安全读取工作区内允许的音频文件（`.wav`/`.ogg`/`.mp3`，≤ 8 MiB，校验真实文件头 magic）返回 Data URL，或对 `.glb` 文件执行静态体检返回网格/材质/三角面数/包围盒报告。
  2. Workbench **试玩页**新增可折叠 **「诊断」** 按钮与底部轻量遥测条（实时显示 `sceneId / seed / phase / tick / score / objects / dpr / bridgeMode / revision`），默认收起保持安静工作台美学。
  3. Workbench **素材页**新增 **「项目音频与 3D 资产」** 区域：原生 `<audio controls>` 试听生成的 `.wav` 音效/BGM，并展示项目内 `.glb` 模型的三角面数、材质数、包围盒尺寸与合规状态。

### M4.4 · Blender 4+ CLI 探测、glTF 2.0 (`.glb`) 纯 Node 体检器与安全 `.blend -> .glb` 转换底座
- **痛点**：为后续接入 Blender 深度建模工作流与 Unity/Godot/Three.js 3D 资产流转提供零内置二进制体积、安全可控的工程基础。
- **架构与实现**：
  1. **纯 Node glTF 2.0 Binary (`.glb`) 静态体检器（`packages/core/src/glb.ts`）**：
     - 严格解析 12 字节 GLB 头（`glTF` magic、version 2、length）与 JSON / BIN chunk（O(1) BIN 内存占用，遵循 Khronos glTF 2.0 规范）；
     - 统计 `scenes / nodes / meshes / primitives / materials / textures / animations`、估算总顶点数与三角面数、提取 `POSITION` 包围盒 `bounds`、校验是否自包含（拒绝外部文件 URI 越界引用）。
  2. **跨平台 Blender 4+ CLI 探测、`.blend` 二进制预检与受控无头导出（`packages/agent/src/blender-tools.ts` + `packages/agent/src/blend-preflight.ts`）**：
     - 自动扫描 macOS / Windows / Linux 常见安装路径与自定义路径并解析版本（要求 Blender 4.0+）；
     - 导出前对 raw / gzip / zstd `.blend`（兼容 Blender 5 `BLENDER17-01` 数据块）执行二进制头预检；`.blend -> .glb` 转换强制传入 `--background --factory-startup --disable-autoexec`（彻底阻止恶意 `.blend` 内嵌脚本自动执行！），在脚本内与宿主双层强制外链贴图/链接库路径不越出工作区，使用最小环境变量白名单、超时、`AbortSignal` 与 Windows `taskkill` 进程树清理，并在导出后自动运行 `inspectGlbFile` 验收。
  3. **统一 Host Tool 接入与 Skill 更新**：
     - 向 Codex 与 Pi 注册 `pressmake_inspect_glb`（只读，Plan Mode 可用）、`pressmake_blender_status`（只读，Plan Mode 可用）、`pressmake_blend_to_glb`（写操作，Plan Mode 严格拒绝）；
     - 同步更新 `packages/agent/skills/3d-asset-pipeline/SKILL.md`。

---

## 二、验收门槛（硬指标）

1. **全量单测与回归**：新增 M4.1–M4.4 单元测试与集成测试（安全源码读写与验证式手工改代码门禁拦截/提交、克隆项目独立 ID 与源码完整性、纯净源码 ZIP 零 `.pressmake/` 校验、真实 GLB 合成解析与异常拒绝、Blender 探针与 `--disable-autoexec` 参数校验、Plan Mode 写工具拦截），默认 `$TMPDIR` 与 `TMPDIR=/var/tmp` 双通过。
2. **双平台打包与冒烟**：macOS arm64 `.dmg` 仓外挂载 audit（`symlinks=0, playwright=0, studio_skills=6`）+ `--gpu-probe` + `--force-canvas2d` 全绿；Windows x64 GitHub Actions CI 全绿。
3. **Codex GPT 独立审查与签发**：完成 `gpt-6.2-sol`（`max`）独立审查，若发现问题严格执行审查直接交接修复并双平台复验后签发。

---

## 三、双平台签发台账（M4 正式签发）

- **首版实现提交**：`9ccd479`（20 files）
- **审查收口签发提交**：`d706eee`（23 files，含新增 `apps/desktop/src/main/m4-smoke.ts` 与 `packages/agent/src/blend-preflight.ts`，补齐 15 项回归测试与 4 项打包桌面 M4 冒烟）
- **Codex GPT 独立审查与直接修复闭环**：`gpt-6.2-sol`（`max`）独立审查识别 **2 P0 + 13 P1 + 5 P2**，随即按直接交接规则由 GPT 全量修复并通过主协调者逐项代码复核与双平台实跑验收。
- **macOS arm64 本机复验（Apple M5 Pro）**：
  - `pnpm build && pnpm typecheck && pnpm test` 在默认 `$TMPDIR` 与 `TMPDIR=/var/tmp` 下均为 **19/19 测试文件、137 通过 / 2 跳过**（`git diff --check` 零告警）；
  - 本机真实 **Blender 5.2.1** 实测通过（独立 `.blend`、打包贴图、工作区内链接库成功导出并通过 GLB 校验；越界贴图与越界链接库被精确拦截并自动清理临时文件）；
  - 打包产物 `apps/desktop/release/PressMake-0.1.0-mac-arm64.dmg`（`155 MB`）仓外挂载审计 `symlinks=0, playwright=0, studio_skills=6`，`--gpu-probe`（Apple Metal WebGL）通过，`--force-canvas2d` **28/28 冒烟全绿**（含 `m4_source_draft_survives_refresh_and_tabs`、`m4_workbench_csp_decodes_wav_data_url`、`m4_new_revision_keeps_conflicted_draft_and_disposes_media`、`m4_project_switch_drops_old_drafts_and_late_reads`）。
- **Windows x64 GitHub Actions CI**：
  - Run [`46197810439`](https://github.com/kf953741/press-make/actions/runs/46197810439)（`16m24s`）**100% SUCCESS**：构建、类型检查、**19/19 套件（135 通过 / 4 平台条件跳过）**、NSIS 安装包构建、静默安装、`--gpu-probe`、`--force-canvas2d` **28/28 冒烟**（`rollbackSqlMs=3.57ms`）、覆盖升级与静默卸载全绿。
