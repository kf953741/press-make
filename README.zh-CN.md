# Press Make

[English](./README.md)

**Press Make** 是一款**本地优先、零云端算力、多引擎**的开源 AI 游戏创作工作室，原生支持 **Phaser 2D**、**Three.js 3D** 与 **Godot 4**。

无论是 AI 对话改游、舞台实时调手感、导入/处理美术素材、像素画自动修复，还是在内置 CodeMirror 6 代码页手动修改源码，每一次变更都在隔离候选工作区中完成，必须通过确定性构建与**桌面 16:9 + 手机 9:16 双视口真实输入自动试玩门禁**，才会提交为不可变的 CAS（内容寻址）版本快照并写入 SQLite WAL 账本。随时可以毫秒级回退到任意历史可玩版本，绝不把当前可玩舞台改坏。

## 核心亮点

- **本地优先与企业级安全隔离**：100% 本机运行，严格 Electron CSP、沙箱预览 iframe、按服务商独立的系统钥匙串（Keychain / DPAPI）密钥存储、无云端绑定与零遥测。
- **不可变 CAS 版本、代码 Diff 与双端实机画面对照**：每个已验证版本均封存源码快照、构建产物、对话历史与双端试玩截图；支持任意两个版本间的文件级/行级统一差异对比、双端验收关键帧胶片对照与一键毫秒级回退。
- **双视口自动试玩门禁与定向续修**：构建报错、JS 异常、输入无响应或重开状态残留都会在覆盖舞台前自动拦截，呈现中文诊断摘要与桌面/移动失败截图，支持一键「带上报错让 AI 定向续修」。
- **原生多引擎支持与 7 大精品可玩模板**：
  - **Phaser 2D**（内置，离线秒构建）：*晴空海岸*、*霓虹幸存者*（吸血鬼幸存者 Roguelite）、*像素疾冲*（带空中冲刺的平台动作）、*倍增之门*（9:16 竖屏试玩广告人群冲刺）
  - **Three.js 3D**（内置，程序化低模 `.glb` 道具工坊、交互式 360° 3D 旋转台、`.glb` 结构检查与本机 Blender `.blend` → `.glb` 转换）：*云端漂移*、*体素竞技场*（3D 双摇杆体素射击）
  - **Godot 4**（复用本机 Godot 4.3+，按需提取约 17 MB 轻量 Web 导出模板）：*灯笼跃迁*
- **开放、能力驱动的 AI 服务商体系**：
  - 本机 CLI 引擎：**Codex CLI**、**Claude Code CLI**（直接复用本机登录态，不读取不复制凭据）
  - BYOK API 服务商：**OpenAI**、**Anthropic**、**Google Gemini**、**OpenRouter**、**DeepSeek**，以及任意**自定义兼容网关**（支持 `http://127.0.0.1` 免 Key 本地模型如 Ollama / vLLM / LM Studio / Kokoro）
  - 对话、生图、配音按能力独立路由，各服务商 Key 互不覆盖
- **一站式创作者工作台（`$skill` 技能工坊与美术圣经）**：
  - 重启与回退自动恢复对话历史、上下文一键压缩、粘贴/拖入参考图、Plan 规划模式问卷、输入框 `$skill` 自动补全与项目级自定义 `.pressmake/skills/<slug>/SKILL.md` 技能管理、以及持久化注入对话与生图管线的结构化**美术风格圣经（Art Style Bible）**
  - 内置 CodeMirror 6 代码编辑器、实时手感滑条、创作护栏、舞台遥测诊断与实时 Console 报错一键发给 AI 修复、全屏试玩、局域网二维码手机扫码试玩、封面抓拍与实机 WebM 录制
  - 纯 Node 零原生依赖素材工坊：可视化抠图去背景、自动裁边、像素画网格修复与质量体检、雪碧图切帧与帧动画预览播放器、零成本 16-bit PCM WAV 程序化音效/BGM 合成台、以及**零成本程序化 3D 低模 `.glb` 道具工坊与 360° 交互式旋转台**
- **多元分发与外部 Agent 互通**：
  - 一键导出并通过校验的 **itch.io HTML5 ZIP**、**单文件离线 HTML**（支持 **MRAID 试玩广告模式**，内置 `mraid.open` / `FbPlayableAd` / `ExitApi` CTA 垫片与 **2 MiB / 5 MiB gzip 体积体检**）与 **纯净引擎源码 ZIP**
  - 内置 **15 项工具**零依赖**本地 stdio MCP 服务器**（`pressmake mcp`），让 Claude Code / Codex / Cursor 等外部 Agent 直接调用 Press Make 的已验证工具链、技能清单、3D/音效程序化工坊与试玩门禁

## 仓库结构

```text
packages/
  protocol/           # 浏览器安全 Zod 契约、AI 错误诊断分类器与哈希规范
  core/               # CAS 存储、SQLite WAL 账本、TurnOrchestrator、沙箱与纯 Node 媒体工坊
  engines/
    phaser-2d/        # Phaser 2D 适配器、模板与制作 Skill
    three-3d/         # Three.js 3D 适配器、模板与制作 Skill
    godot-4/          # Godot 4 适配器、无头检查与 Web 导出模板管理
  playtest/           # 双视口真实输入试玩内核与运行器
  agent/              # 服务商注册表、媒体协议适配器、Pi BYOK / Codex / Claude Code 会话与工具
  studio-host/        # StudioHost 核心 RPC、CAS 代码 Diff、ZIP 与单文件 HTML 导出器
apps/
  workbench/          # 桌面端渲染层工作台（CodeMirror 6、舞台、手感、素材工坊、Diff 视图）
  desktop/            # Electron 宿主（Main、Preload、UtilityProcess Worker、IPC 边界与打包）
cli/                  # `pressmake` 命令行工具与 stdio MCP 服务器（`pressmake mcp`）
evals/                # Stage 1 可靠性门禁与多轮端到端压测
```

## 快速开始（开发环境）

### 环境要求

- **Node.js** `>= 22.19.0`（使用内置 `node:sqlite`）
- **pnpm** `10.x`（建议通过 `corepack enable` 启用）

### 安装、构建、类型检查与全量测试

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### 启动桌面端

```bash
pnpm --filter @pressmake/desktop start
```

### 打包与真机冒烟验证

```bash
pnpm build
pnpm --filter @pressmake/desktop pack:dir
pnpm --filter @pressmake/desktop smoke:packaged
```

### 接入外部 Agent（本地 MCP 服务器）

构建完成后，可通过以下命令将任意本地 Press Make 项目以 stdio MCP 暴露给外部 Agent：

```bash
node cli/dist/index.js mcp --workspace '/path/to/your Press Make project'
```

MCP 自动试玩和验证后提交工具需要本机 Chromium。下方命令可安装 Playwright 管理的版本。

```bash
pnpm --filter @pressmake/playtest exec playwright-core install chromium
```

在桌面端打开 **设置 → 外部 Agent (MCP)** 可以复制 `claude mcp add`、`codex mcp add` 或通用 `mcp.json` 配置。打包版需要另行准备 Press Make CLI。使用 Node.js 22.19+ 构建源码后，在 MCP 客户端中配置 `node` 和 `cli/dist/index.js` 的绝对路径。如果 PATH 已包含 `pressmake`，可直接用该命令。

#### 本地 MCP 工具清单（`pressmake mcp`）

| 分类 | 工具名称 |
| :--- | :--- |
| **项目、文件与技能** | `pressmake_project_info`、`pressmake_list_files`、`pressmake_read_file`、`pressmake_list_skills` |
| **验证式编辑与试玩** | `pressmake_write_and_verify`（自动构建 + 双视口试玩门禁）、`pressmake_playtest` |
| **CAS 版本控制** | `pressmake_revision_history`、`pressmake_revision_diff`、`pressmake_rollback` |
| **素材工坊** | `pressmake_check_pixel_art`、`pressmake_image_process`（抠图/裁边/切帧/像素画修复）、`pressmake_generate_sfx`（10 类程序化 WAV）、`pressmake_generate_3d_prop`（6 类程序化 `.glb` 低模） |
| **导出（`.pressmake/exports/`）** | `pressmake_export_zip`（itch.io HTML5 ZIP）、`pressmake_export_html`（单文件离线 & MRAID 试玩广告 `.html` + 2/5 MiB 体积体检） |

### CLI 常用命令

```bash
node cli/dist/index.js init <dir> [--name <title>] [--skeleton sunlit-cove]
node cli/dist/index.js status [dir]
node cli/dist/index.js build [dir]
node cli/dist/index.js playtest [dir] [--seed 42]
node cli/dist/index.js commit [dir] [--message <summary>]
node cli/dist/index.js tune [dir] <key=value>...
node cli/dist/index.js rollback [dir] <targetRevision>
node cli/dist/index.js publish [dir] [revision] [--domain pmplay.gg]
node cli/dist/index.js mcp --workspace '<项目目录>'
```

## 文档与参与贡献

- 架构说明：[docs/ARCHITECTURE-MVP.md](./docs/ARCHITECTURE-MVP.md)
- Stage 2 路线图（M6–M8）：[docs/STAGE-2-ROADMAP.md](./docs/STAGE-2-ROADMAP.md)
- Stage 3 路线图（M9–M11）：[docs/STAGE-3-ROADMAP.md](./docs/STAGE-3-ROADMAP.md)
- 签名与发布指南：[docs/RELEASE-SIGNING.md](./docs/RELEASE-SIGNING.md)
- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
