> **历史交付记录｜自 2026-12-05 起归档**
>
> 本文保留原始计划、历史交付与验收证据；其中“定稿”“完成”“签发”等仅适用于记录中的版本，不再作为当前路线或新增实现的约束。当前有效架构与路线请看 [docs/ARCHITECTURE-MVP.md](ARCHITECTURE-MVP.md) 与 [docs/adr/README.md](adr/README.md)。

# Press Make — Stage 1.5 · M2 实施清单（第一性原理升级版）

> 基线：Stage 1.5 M1 已签发（`main@9ea225a` / 文档 `1bbfa56`；Windows x64 Run `46144078661` 62/62 单测 + 22/22 冒烟全绿；macOS arm64 61/61 单测 + 22/22 DMG 冒烟全绿）。
> 核心目标：把 Press Make 从「免 Key 本地调参演示台」升级为「**零门槛直连本机 Codex 或自带 API Key、AI 看得见画面且会自我修复、自带一键生图换皮、连续 30 轮改游不崩、可签名发版**」的真实 AI 游戏工作室。

---

## 一、核心架构与安全边界

1. **密钥永不出 Main 进程**
   - BYOK API Key 经 Main 进程 `safeStorage`（macOS Keychain / Windows DPAPI）异步加密保存在 `userData/credentials.enc.json`（严格位于项目工作区外），绝不进入 `UtilityProcess`（`studio-worker`）、Renderer、Game iframe、项目目录、Playtest 证据、日志或 itch.io ZIP。
   - 所有模型推理与生图调用遵循现有 `run_playtest` 反向代理模式：Worker 在事务编排内通过 Main↔Worker `MessagePort` 请求 Main 执行单轮 `run_agent_turn` / `generate_image`，Worker 自身维持零密钥最小环境变量白名单。
2. **双引擎共享同一套 `CodingSession` 与 CAS/Playtest 护城河**
   - **Engine A · 通用 BYOK（`PiCodingSession`）**：内置主流预设（OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter）+ 自定义 OpenAI-Compatible Base URL / Model ID + 一键测连通 + 多模态舞台截图输入。
   - **Engine B · 本机 Codex CLI（`CodexCodingSession`，opt-in）**：跨平台自动发现（macOS `/Applications` 内置版 & PATH；Windows `%LOCALAPPDATA%/OpenAI/Codex/bin` & npm shim 解析原生 `.exe`）+ `codex app-server` 兼容探针（`:read-only`）+ 环境变量白名单（刻意剔除 `*_API_KEY` 避免订阅误切按量计费）。
   - **候选目录强隔离**：Codex 与 Pi 一样仅在 `TurnOrchestrator` 派生的隔离副本 `attemptWork.stagingWorkspace` 中运行；`.pressmake/ledger.sqlite` 与 CAS 位于其工作目录之外，确保任何外部 CLI 均无法破坏账本和已保存版本。
3. **Codex 双通道生图 + 幂等采纳**
   - **通道 A**：Codex 对话内触发内置 `imageGeneration` 时，按严格边界校验（内联 Base64 或 `realpath` 限定在 `$CODEX_HOME/generated_images/<threadId>/`、上限 32 MiB、魔数校验 PNG/JPEG/WebP、绝不拉取外部 URL）自动捕获并归档为待采纳素材。
   - **通道 B**：独立 `CodexImageProvider` 启一个阅后即焚、极度锁死的临时 `codex app-server` 线程（仅开 `features.image_generation`，全关 shell/exec/multi_agent/plugins/web_search/外部 MCP，支持传当前槽位贴图做参考），供 Assets 面板一键生图及任意对话引擎调用。
   - 所有生图采纳经 `LocalLedger.claimAssetCandidateSubmission` 幂等防重扣，落盘保留槽位包围盒与锚点并支持秒级回退。

---

## 二、七阶段实施清单

| 阶段 | 模块 | 核心交付 |
| :--- | :--- | :--- |
| **Phase 1** | `protocol` / `core` | 扩展 `CodingRunRequest`（多模态舞台截图、选中对象、轮内修复反馈）、`AiSettings` 契约；在 `TurnOrchestrator` 内实现 **Playtest/Build 失败轮内自愈（最多 2 次自动修复）**与 `mock → pi-sdk / codex-cli` 无缝迁移；默认将 `design-constraints.json` 转为「用户主动钉选护栏」并保留显式解锁事务 |
| **Phase 2** | `packages/agent` | 升级 `PiCodingSession`（主流预设 + 自定义 Base URL/Model + 连通测试 + 截图输入 + 舞台上下文工具）；新增 `codex/`（跨平台发现、兼容探针、`CodexAppServer`、`CodexCodingSession`、`CodexImageProvider`、安全图片解码）与全套单测/真机探针 |
| **Phase 3** | `packages/studio-host` | 补齐 `submitAgentTurn`、`generateAndAdoptAsset`（幂等查单防重扣）、`updateDesignConstraints`（钉选/解锁规则）、`costSummary` 聚合与阶段事件流 |
| **Phase 4** | `apps/desktop` | Main 侧异步 `safeStorage` + `ai-settings.json` + Main↔Worker `run_agent_turn` / `generate_image` 代理 + 窄 Zod IPC + **凭据泄漏哨兵（Canary）** + macOS 公证（`entitlements.mac.plist` / `hardenedRuntime`）/ Windows Authenticode 签名脚手架与文档 |
| **Phase 5** | `apps/workbench` | 第一性原理体验大升级：全界面去工程术语（技术详情入折叠抽屉）、舞台下方滑条改为**动态读取 `config.json`**、AI 运行时**保留当前可玩舞台可继续试玩** + 流式步骤播报、聊天结果卡直出 `[对比上一版]` `[撤销]`（含 `⌘Z/Ctrl+Z`）+ 规则解锁确认卡、双标签 AI 设置弹窗（本机 Codex / BYOK Key）、Assets 面板「AI 生成贴图」与对话生图直采、实时 Token/费用显示 |
| **Phase 6** | 压测与实跑 | 双平台 **30 轮自动化混合压测**（免 Key → 调参 → AI 改游 → 规则拦截与解锁 → 首次失败轮内自愈 → A/B → 秒回退 → 生图幂等采纳 → 中途取消 → 重启恢复 → 导出 ZIP + 0 凭据泄漏）+ 本机 Apple Silicon **Codex 真实改游与生图实跑** |
| **Phase 7** | CI 与签发 | 推送触发 Windows x64 CI 的同时**并行发起 Codex GPT 终审**（严格遵守 3 轮交接规则）→ 双平台绿灯后签发 Stage 1.5 |
