> **历史交付记录｜自 2026-12-05 起归档**
>
> 本文保留原始计划、历史交付与验收证据；其中“定稿”“完成”“签发”等仅适用于记录中的版本，不再作为当前路线或新增实现的约束。当前有效架构与路线请看 [docs/ARCHITECTURE-MVP.md](ARCHITECTURE-MVP.md) 与 [docs/adr/README.md](adr/README.md)。

# Press Make — Stage 1.5 双平台（macOS + Windows）实施计划（定稿）

> 审定记录：与 Codex GPT（`gpt-6.2-sol`, `xhigh`）联合审定通过，基于 Stage 1 工程基线 `0e632ff`。
> 目标平台：**macOS 14+（Apple Silicon + Intel）**、**Windows 10 22H2 x64 / Windows 11 x64**、**Windows 11 arm64** 原生安装包。
> 首发引擎：**Phaser 2D（Sunlit Cove）**；M3 扩展 **项目管理 + CAS 存储瘦身 + Three.js 3D + Godot 4 + M3.3 AI 创作产线与 Codex 运行时重构**（详见 `docs/STAGE-1.5-M3-PLAN.md`）；M4 扩展 **源码浏览器与验证式手工直编 + 项目克隆 + 纯净源码 ZIP + 舞台实时诊断/音频与 3D 检视 + Blender/GLB 管线底座**（详见 `docs/STAGE-1.5-M4-PLAN.md`）；云端控制面/反向 SSE 与公开托管分享页留在 Stage 2。

---

## 一、核心架构拍板

1. **Electron 45.5.0 + 原生 `node:sqlite`**
   - 锁定 **Electron 45.5.0**（内置 Node 24.22.3，原生支持 `node:sqlite` `DatabaseSync` + `WAL` + `synchronous=FULL`，且官方同时提供 macOS arm64/x64 与 Windows x64/arm64 构建）。
   - **进程职责**：
     - **Main**：窗口管理、原生文件对话框、窄 Zod 校验 IPC（校验顶层可信 `senderFrame` / 窗口 / 项目句柄）、异步 `safeStorage` 凭据（macOS Keychain / Windows DPAPI）。
     - **可信 UtilityProcess**：在最小环境变量白名单下运行 `@pressmake/studio-host`，承载 SQLite 账本、隔离构建（`esbuild` 二进制放 ASAR 外）、事务调度与取消状态机。
2. **桌面安装包复用 Electron 自带 Chromium 跑离线 Playtest；CLI / CI 保留 Playwright**
   - 抽离 `@pressmake/playtest` 的共享断言、遥测、证据生成与 `evaluatePromotionGate` 逻辑。
   - 桌面后端基于 Electron 沙箱渲染进程 + 独立内存 `session` + `webContents.debugger` 驱动真实键盘/原生触控/截屏与网络出站隔离；若单进程隔离不足，在 M0 使用同一已签名 Electron 二进制拉起专用隔离 Playtest 进程。
3. **跨源游戏舞台 + 安全预览桥（`MessageChannel` + Nonce）**
   - 复用 `SealedArtifactServer` 的 manifest 逐文件校验与预缓冲字节：Playtest 保持 `frame-ancestors 'none'`；桌面预览启用独立模式，仅对入口 HTML 开放精确工作台 `frame-ancestors`，保留全部外联阻断。
   - 模板内置轻量预览桥，公开发布/第三方嵌入默认休眠；仅在本地预览 origin、精确父 origin、`event.source`、每次挂载随机 `nonce` 与协议版本同时匹配时建立 `MessageChannel`，只开放限频对象投影与白名单参数热调。
4. **单舞台、单活动 iframe A/B 与免 Key 首开 60 秒路径**
   - 首开即玩 Sunlit Cove（免 Key，突出舵向灵敏度与冲刺倍率两个即时可感知参数）；后台自动完成 `create → build → 双视口 Playtest → v1`，界面清晰区分「试玩草稿 / 正在验证 / 已保存 vN」。
   - A/B 对比使用单舞台截图平滑过渡 + 卸载旧版再挂载新版，保证同 `seed` / `startSceneId` / 视口 / 起跑点并清空输入与音频；`<100ms` 锁定为暖态 SQLite 指针事务 p95，同步统计到首帧可操作与工作区同步总耗时。
5. **Stage 1 Windows 兼容与安全加固前置（M0 第一步）**
   - 统一可移植路径段规则（封堵 DOS 保留名含扩展名如 `NUL.txt`、尾随点/空格如 `foo.` / `.PressMake.`、盘符大小写、8.3 别名、NTFS junction、拒绝 UNC/映射网络盘做活动 SQLite/CAS）。
   - Windows 目录持久化策略与文件占用有界重试（保留 macOS 严格 `EPERM` 报错）；`adapter.ts` 固定 `absWorkingDir` 解释 `metafile.inputs` 并实现真实可取消构建；统一 `fileURLToPath`；`.gitattributes` 锁模板 LF；新证据改用项目内相对路径。
   - 修复本地导图采纳来源（写入 `user-upload` 与对应授权元数据）与提交前取消落为 `cancelled`（不误记 `failed`）。

---

## 二、三段里程碑与放行门槛

| 里程碑 | 核心交付 | 硬门槛与 GPT 审签 |
| :--- | :--- | :--- |
| **M0 · 双平台底座 & 打包闭环** | ✅ **已收口（`d5ca149`）**：Stage 1 Windows 修补 + GitHub Actions 三平台 CI（已验证 `macos-latest` / `windows-latest` / `windows-11-arm` 全部绿灯；M1/M2 迭代期日常 `main` 仅跑 `Windows x64` + 本机 Apple Silicon，发版 `v*` Tag 或手动触发全量三平台）+ `packages/studio-host` + `apps/desktop`（Electron 45.5.0 Main + UtilityProcess + Electron OSR Playtest + 原生 Win32 `GetDriveTypeW` 小工具 + `.dmg`/NSIS 打包与 14 项冒烟） | Windows x64 + Windows arm64 CI 全绿（Run 46129893259，45/45 单测 + 14/14 安装版冒烟）+ 本机 macOS arm64 全绿（44/44 单测 + 14/14 DMG 冒烟）；公开发版前补物理机 Win10 x64 / Win11 arm64 / macOS 断网普通账户复验 |
| **M1 · 免 Key 60 秒创作闭环** | ✅ **已收口（`9ea225a`）**：`apps/workbench`（Quiet Workbench 暗色/暖白 + macOS `hiddenInset` / Windows `titleBarOverlay` 原生指针点击切换）+ Sunlit Cove 休眠态 `MessageChannel`/Nonce 预览桥与慢启动重试 + 免 Key 首开草稿热调与保存 + 真对象点选（100%/125%/150% DPI × 16:9 & 9:16）+ 单舞台单 iframe 只读同起点 A/B（含切页前/后两种延迟挂载时序）+ 暖态 `<100ms` 回退（macOS 0.4ms / Windows 3ms）与 8 帧证据 + Assets 本地导图 `user-upload` 采纳 + WHATWG `srcset`/CSS/JS 全量 itch.io HTML5 ZIP 校验与跨源子路径实跑 + Stage 1 旧产物向下兼容 | Windows x64 CI 全绿（Run 46144078661：11/11 文件 62/62 单测 + NSIS 安装版 `--gpu-probe` 真实 ANGLE D3D11 WebGL + `--force-canvas2d` 22/22 冒烟 + 覆盖安装与静默卸载）+ macOS arm64 本机全绿（61/61 单测 + `studio-host.test.ts` 连跑 5 轮 0 偶发 + DMG 仓库外 `--gpu-probe` Apple Metal WebGL & `--force-canvas2d` 22/22 冒烟）；GPT 三轮严格审查后直接收口全部 8 项边界并由主协调者复核放行 |
| **M2 · 双引擎 AI、自动生图与 30 轮长轮次** | ✅ **已签发（`8ea38dd`）**：详见 `docs/STAGE-1.5-M2-PLAN.md` — Main 异步 `safeStorage`（Keychain/DPAPI）+ 通用 BYOK（`pi-ai` 预设严格端点绑定与本机 `models.json` 隔离 + 流式跨工具事件/长编码/JSON 转义全链路凭据脱敏）+ 本机 Codex CLI 直连（`codex app-server` 独立非 `/tmp` 候选沙箱 + macOS Finder `PATH` 增强 + 600s 活跃看门狗）+ Codex 双通道生图与确定性崩溃恢复幂等采纳 + 轮内自愈（≤2 次）+ 创作者体验去术语/动态滑条/不锁舞台 + 主动钉选约束解锁 + Token/费用可见 + 凭据泄漏哨兵（含真实 401 回显）+ macOS 公证/Windows Authenticode 签名脚手架 | Windows x64 CI 全绿（Run 46164453600，11m15s：13/13 文件 80/80 单测含 30 轮混合压测与 12 项回归 + NSIS 安装版 WebGL & Canvas2D 23/23 冒烟 + 覆盖升级与静默卸载）+ macOS arm64 本机全绿（79/79 通过 + 1 Windows 专属跳过 + DMG 仓外 M5 Pro WebGL & Canvas2D 23/23 冒烟 + 0 symlinks/0 Playwright + 真 Codex 实跑改游通过）；经 GPT 三轮对抗审查并按三轮交接规则由 GPT 直接收口最后 5 项边界后由主协调者双平台复验签发 |
| **M3 · 项目管理 + 存储瘦身 + 多引擎 + AI 创作产线与 Codex 重构** | ✅ **已签发（M3.1+M3.2：`0cd4231`；M3.3：`4dd8575`）**：详见 `docs/STAGE-1.5-M3-PLAN.md` — **M3.1**（项目管理大厅 + CAS 文件级 Blob 去重/冷历史裁剪/跨进程维护租约 GC + `@pressmake/engine-three-3d` 3D 闭环）+ **M3.2**（`@pressmake/engine-godot-4` 全平台探测 + HTTP Range 17 MB Web 模板安装器 + 60 帧无头预检 + `JavaScriptBridge` 调参桥 + Electron 自动试玩门禁 + ZIP 导出）+ **M3.3**（流式 O(1) CAS 与 macOS APFS `clonefile` CoW + 外部 staging 一次物化 + 修复 `skills/extraRoots/set` + 项目级热 `CodexServerPool` 与 revision 绑定 `thread/fork` + 分层 `web_search`/网络/按项目外部 MCP 权限 + 6 套游戏工作室 Skill + 轮内试玩看图 + 多模态失败截图自愈 + 纯 Node PNG/WAV 工具 + 可选 Plan Mode 与短问卷） | M3.1+M3.2：Windows x64 CI Run `46183850084` + macOS arm64 DMG 24/24 + 本机真 Godot 4.7.2 闭环 + GPT 三轮审查收口放行；M3.3：Windows x64 CI Run `46192252645`（11m9s，17/17 套件全绿 + NSIS 24/24 冒烟 + 覆盖升级/静默卸载）+ macOS arm64 双 `$TMPDIR` 119/119 单测 + `/tmp` 仓 Codex 14/14 回归 + DMG 24/24（`symlinks=0, playwright=0, studio_skills=6`）+ 真 Codex 0.172.0 / Three.js / Godot 4.7.2 实跑 + GPT 独立审查直接收口 3 P0 / 11 P1 / 5 P2 后签发 |
| **M4 · 创作者生产力基建、安全源码直编与 Blender/GLB 底座** | ✅ **已签发（`d706eee`）**：详见 `docs/STAGE-1.5-M4-PLAN.md` — **M4.1**（内置源码浏览器与走完整 `TurnOrchestrator` 构建/双视口试玩门禁的验证式手工直编，含按会话/版本/文件草稿绑定与外部修改 `MANUAL_EDIT_CONFLICT` 防护）+ **M4.2**（项目大厅一键克隆新 ID 独立工程 + 逐文件字节与 SHA-256 校验的纯净源码 ZIP 导出）+ **M4.3**（舞台可折叠实时诊断抽屉 + 素材页原生 `<audio controls>` 试听与 `.glb` 体检卡片 + `pressmake://workbench` 严格 `media-src data:` CSP）+ **M4.4**（纯 Node O(1)-BIN-RAM glTF 2.0 `.glb` 体检器 `packages/core/src/glb.ts` + 二进制 `.blend` 头预检 `packages/agent/src/blend-preflight.ts` + 跨平台 Blender 4+ CLI 探测与 `--background --factory-startup --disable-autoexec` 安全转换） | Windows x64 CI Run `46197810439`（16m24s：19/19 套件 135 通过 / 4 平台条件跳过 + NSIS 安装版 WebGL & Canvas2D **28/28 冒烟**，含 4 项新增 M4 桌面冒烟，`rollbackSqlMs=3.57ms` + 覆盖升级/静默卸载）+ macOS arm64 本机双 `$TMPDIR` 19/19 套件 137 通过 / 2 跳过 + DMG 仓外审计（`symlinks=0, playwright=0, studio_skills=6`）与 WebGL/Canvas2D **28/28 冒烟** + 本机真 Blender 5.2.1 实测通过 + GPT 独立审查直接收口 2 P0 / 13 P1 / 5 P2 后签发 |
