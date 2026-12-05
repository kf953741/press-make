> **历史交付记录｜自 2026-12-05 起归档**
>
> 本文保留原始计划、历史交付与验收证据；其中“定稿”“完成”“签发”等仅适用于记录中的版本，不再作为当前路线或新增实现的约束。当前有效架构与路线请看 [docs/ARCHITECTURE-MVP.md](ARCHITECTURE-MVP.md) 与 [docs/adr/README.md](adr/README.md)。

# Press Make — Stage 2 自我迭代路线图（M6 · M7 · M8）

> 基于对 **OhMyGame**、**OpenGame**、**Rosebud AI**、**Summer Engine** 与 **ThreeDog.js** 的深度竞品调研，以及 Press Make Stage 1.5（M0–M5 + Capability Provider Registry）代码基线 `493c217` 制定。

---

## 一、竞品对比与差异化定位

| 维度 | OhMyGame | OpenGame | Rosebud AI | Press Make 现有优势 | Press Make Stage 2 超越点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **版本安全与回退** | 可变工作区 Checkpoint，Undo 可能遇文件冲突需手工裁决 | 可变草稿目录，无事务性版本回退 | 浏览器草稿，30+ 轮易改崩 | 不可变 CAS + SQLite WAL + `<5ms` 指针回退 + 双视口试玩门禁 + 失败快照定向续修 | 零冲突 CAS 逐文件 `+N -M` 代码级 Diff + 持久化对话恢复（随回退同步） |
| **多引擎与本地深度** | Web + 插件适配（重依赖插件包） | HTML5 / Three.js 为主 | 仅浏览器 + 付费导出 `.exe` | 原生 Phaser 2D + Three.js 3D + Godot 4.3+（17MB 模板自动装）+ Blender `.glb` | 保持零云端锁死与双平台纯净，增强多格式本地分发 |
| **服务商与媒体生态** | 服务商注册表 + 能力默认路由 | Model Gateway + BYOK | 平台托管订阅制 | 已完成能力导向 Provider Registry（OpenAI/Gemini/OpenRouter/Codex/Claude Code/自定义免 Key 本地网关） | 保持完全开源零绑定，补齐纯 Node 像素画修复/体检、可视化抠图切帧、实时程序化 SFX/BGM 工坊 |
| **资产后处理** | Sharp + FFmpeg（native/GPL 体积大） | 外部资产库 + FFmpeg | 仅基础生成 | 纯 Node PNG/WAV 工具藏在 Agent 内部 | 零 native 依赖全开放到素材页 UI + 精灵动画预览 + 像素画对齐修复 |
| **对外分发与生态互操作** | 云端托管 + `ohmygame-studio` MCP | 单文件 HTML / Playable Ad + 12 个 MCP 工具 | 云端托管链接 | itch.io HTML5 ZIP + 纯净源码 ZIP + 局域网扫码试玩 | 一键单文件离线 HTML 导出 + 舞台封面抓拍/实机录制 + 标准 stdio `pressmake mcp` 供任意外部 Agent 接入 |
| **错误处理与诊断** | 结构化错误分类卡片 + 脱敏诊断 ZIP | 简明运行日志 | 简单错误提示 | 流式脱敏 + 舞台实时 Console 抽屉 | 结构化 AI 请求错误分类卡片（401/429/代理/额度/CLI）+ 全局/项目自定义指令 + 一键脱敏诊断 ZIP |

---

## 二、Stage 2 里程碑规划（每里程碑完成后均执行 GPT 深度代码审计与直接修复闭环）

### M6 · 透明创作流、真代码 Diff 与持久化对话
1. **持久化对话历史恢复（Chat History Continuity）**：
   - 后端从 SQLite `session_snapshots`、`attempts` 与 `revisions` 提取脱敏后的创作者对话历史（含用户提问、AI 回复、关联修订号 `vN`、耗时/用量、文件变更摘要）；
   - 打开已有项目或回退版本后自动还原完整创作流，不再出现“重开项目聊天变空白”的体验断层。
2. **CAS 零冲突文件级代码 Diff 引擎（Code-Level Revision Diff）**：
   - 在 `@pressmake/studio-host` 实现纯 TypeScript 统一行级 Diff 算法（LCS/Myers，安全限制单文件字节数与二进制检测），基于不可变 CAS `source_rev` 计算任意两版本（默认 `vN-1 ↔ vN`，支持任意 `vA ↔ vB`）的增删改文件清单、总计 `+N -M` 与可展开绿红代码 Diff；
   - 升级 **「变更」页**（保留配置/素材变更，新增版本对选择 + 完整文件树与绿红行级 Diff + 一键跳转 CodeMirror 6 编辑）；
   - 在聊天流每个已提交的 `vN` 回复卡片下方展示紧凑可折叠的「变更 N 个文件 `+X -Y`」面板（借鉴并超越 OhMyGame，零文件冲突）。
3. **结构化 AI 错误诊断卡片（Actionable Error Diagnostics）**：
   - 在 `@pressmake/protocol` 定义结构化错误分类器（`auth` 401/403、`rate_limit` 429、`quota` 余额不足、`network` DNS/TLS/代理/超时、`context_length` 上下文超长、`cli_unavailable` 本地 CLI 未安装或未登录、`unknown`），所有详情先脱敏；
   - 工作台聊天流渲染结构化错误卡片：中文标题 + 修复建议 + 一键 **「打开对应设置」** + **「复制脱敏诊断」** + 可折叠原始详情。
4. **全局 + 项目级自定义 AI 指令（Custom Instructions）**：
   - 支持在 `设置 → Agent` 配置全局创作偏好，并在当前项目配置项目级持久指令（存入 `design-constraints.json` / 项目元数据），自动安全注入每次执行与规划轮次系统提示词。

### M7 · 全能素材工坊（像素画修复/体检 + 精灵后处理 + 实时音效合成器）
1. **纯 Node 像素画网格修复与质量体检（`fix_pixel_art` & `check_pixel_art`）**：
   - 在 `packages/agent/src/media-tools.ts` 实现零 native 依赖的像素画逻辑网格估计、最近邻采样重对齐、相近色聚类去噪（消除 AI 生图常见的 mixels 与压缩杂色）以及透明通道二值化；
   - 实现 `check_pixel_art` 体检报告（逻辑分辨率、放大倍数、半透明噪点像素数、孤立像素占比、调色板色数、脚底基线行与水平中心偏移）；
   - 同步开放给 AI Agent 工具（`pressmake_image_process` 新增 `fix_pixel_art` 操作 + 新增只读工具 `pressmake_check_pixel_art`）和素材页 UI。
2. **可视化精灵后处理工具箱 & 雪碧图帧动画预览器**：
   - 素材页支持对工作区任意 PNG 贴图/精灵直接点击执行：**抠图去背景**、**自动裁边**、**像素画修复**、**像素画体检**、**雪碧图切帧（2×2 / 3×3 / 4×4 / 自定义行列）**、**尺寸缩放**，修改经验证式安全流程提交为新版本；
   - 图片预览 Lightbox 新增 **雪碧图帧动画播放器**（输入列数/行数与 FPS，实时在 Canvas 上播放动画并支持逐帧单步检查）。
3. **0 成本实时程序化 SFX & BGM 合成器工作室**：
   - 在素材页内置可视化音频工坊，将已有的纯 Node 16-bit 44.1kHz PCM WAV 合成器开放给创作者：10 套游戏音效与循环配乐预设 + 基准频率/时长/音量/随机种子滑条 + 浏览器即时试听 + 一键保存到项目 `assets/audio/*.wav`（走验证式提交）。

### M8 · 极速分发（单文件 HTML + 封面/实机录制）、本地 MCP 服务与开源旗帜
1. **一键单文件离线 HTML 导出（Single-File Standalone HTML / Playable Ad Ready）**：
   - 从已验证密封构建产物自动内联 CSS、JS、图片与音频为单个 `.html` 文件（无需本地 HTTP 服务即可双击畅玩或用于 9:16 试玩广告投放），含安全体积上限与离线完整性校验；在顶栏导出菜单提供 `导出 itch.io ZIP` / `导出单文件 HTML` / `导出纯净源码 ZIP`。
2. **舞台一键高清封面抓拍 & 实机演示录制**：
   - 舞台工具栏支持一键抓拍纯净游戏画面保存为项目 `cover.png`（自动刷新项目大厅封面）与基于浏览器 `MediaRecorder` 的实机短片录制导出（`.webm`）。
3. **本地 Studio MCP Server（`pressmake mcp`）+ 设置页一键接入**：
   - 在 `cli` 实现零额外依赖的 stdio JSON-RPC 2.0 MCP Server，安全复用 `StudioHost` / `LocalCasStore` / `TurnOrchestrator`，向 Claude Code / Codex / Cursor / Antigravity / Windsurf 等任意外部 Agent 暴露 Press Make 的核心验证能力（项目读取、安全文件读写并自动构建+双视口试玩验收、版本历史与 CAS Diff、毫秒级回退、像素画/精灵处理、音效合成、ZIP/单文件 HTML 导出）；
   - 在 `设置` 侧边栏新增 **「外部 Agent (MCP)」** 页签，提供一键复制 `claude mcp add` / `codex mcp add` 与通用 `mcp.json` 配置片段。
4. **一键脱敏诊断包导出（Diagnostics ZIP）与开源旗舰文档**：
   - 在 `设置 → 诊断与关于` 提供一键导出脱敏诊断 ZIP（OS/Node/Electron/已配置服务商 ID 列表/本地 CLI 探测摘要/脱敏运行日志，绝不包含任何密钥或用户源码）；
   - 撰写高水准中英文开源文档：`README.md`、`README.zh-CN.md`、`CONTRIBUTING.md`。
