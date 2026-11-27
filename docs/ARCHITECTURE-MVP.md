# Press Make — 架构与产品规格书 v3（方案 A 定稿版）

> **一句话北极星**：让一个创作者今晚做出一款陌生人愿意再玩一局、敢发给朋友的原创游戏；明天带着朋友的试玩反馈回来，改到第 10–30 轮还越改越好。
>
> **核心定位**：**云端零算力**（极轻控制面、反向 SSE 信令中继、已封存静态产物分发）+ **用户本地全算力**（桌面端开箱即用 + 网页/手机反向 SSE 驱本机）+ **安静工作台（Quiet Workbench）**。
>
> **离线边界声明**：已有版本可完全本机离线试玩与秒级回退；调用远程 BYOK 模型或媒体生成服务仍依赖网络。

---

## 1. 总体拓扑：双入口 × 单本地引擎 × 多引擎适配器

```text
  ┌─────────────────────────────────┐      ┌──────────────────────────────────────────┐
  │ 入口 A：本地桌面端 (Electron)   │      │ 入口 B：网页浏览器 / 手机                │
  │ 窄 IPC 通信 · 本机直读预览      │      │ Creation Home 首开 60 秒免 Key 试调      │
  └───────────────┬─────────────────┘      └────────────────────┬─────────────────────┘
                  │ Electron Narrow IPC                         │ POST 命令 + 订阅项目 SSE
                  │ (保留 loopback 须逐请求鉴权+Origin校验)      ▼
                  │                        ┌──────────────────────────────────────────┐
                  │                        │ Cloud Control & Share Plane (零算力)      │
                  │                        │ • Auth / Postgres (commandId/epoch/CAS)  │
                  │                        │ • 反向 SSE 信令中继 (单写者 / cursor补发) │
                  │                        │ • R2 私有 uploadId 校验封存 → 只读发布区  │
                  │                        │ • 独立注册分享域 (52字符 Base32 + 1级通配)│
                  │                        └────────────────────┬─────────────────────┘
                  │                                             ▲ Outbound SSE + POST ACK
                  ▼                                             │ (显式配对/短期可吊销)
  ┌─────────────────────────────────────────────────────────────┴─────────────────────┐
  │                 User Local Compute Engine (packages/local-worker)                 │
  │                                                                                   │
  │  • Agent Core (packages/agent)                                                    │
  │      内置 @earendil-works/pi-coding-agent@1.3.0 + pi-ai (BYOK)                    │
  │      CodingSession 防腐层（run / cancel / awaitSettled / restoreWithLeaf）         │
  │      Stage 1 仅开放受限工作区读写 + 白名单构建工具（无任意裸 Shell）                │
  │                                                                                   │
  │  • Media Pipeline (本机多源生图 + 规范化后处理)                                    │
  │      高速 BYOK 直连 (Gemini / OpenAI / Seedream / OpenRouter)                     │
  │      + 本机已登录 CLI 隔离线程兜底 (如 Codex Image) + CC0 素材优先检索             │
  │      + 两步海报法 (概念定调 → 去字安全区海报 + DOM UI) + 精灵表切帧锚点归一化       │
  │                                                                                   │
  │  • EngineAdapter 契约（Day 1 按多引擎锁死，绝不写死 2D）                            │
  │      ├─ phaser-2d : 首发打穿真可玩标杆 Sunlit Cove + 10–30 轮修改飞轮              │
  │      ├─ three-3d  : 保留短探针，由 2D 闭环结果触发正式交付                         │
  │      └─ godot-4   : 锁定 ≥4.3 单线程 Compatibility/WebGL2 导出探针与独立验收       │
  │                                                                                   │
  │  • Playtest Harness (packages/playtest)                                           │
  │      共用 Playwright Runner + 双视口 (16:9 & 390×844) + 同种子同起点 A/B 对比      │
  │      核心门禁评测用例隔离在 Agent 可写工作区之外                                    │
  │                                                                                   │
  │  • Local Ledger : SQLite WAL (`synchronous=FULL` 关键提交) + 本地 CAS + 幂等账本   │
  └───────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 六条工程下限不变量（P0 风险封堵）

1. **规范化不可变产物与可验证封存发布**：
   - 每轮隔离构建产出规范化 `manifest.json`（`entry`、相对路径、字节数、逐文件 `sha256`、`serving_profile`），整份 manifest 的 `sha256` 为 `artifact_digest`。
   - 公开子域采用完整 SHA-256 的 **52 字符小写 Base32**（合法 RFC 1035 label ≤63B）+ **独立注册公开游玩域**（一级通配 TLS + 与控制面彻底跨站隔离）。
   - 上传先入私有 `uploadId`、服务端核验字节一致性后封存至只读发布区；私有预览统一授权整份 manifest 相对子资源；分享链接永久固定版本，回退只移项目指针。
2. **本机执行安全边界**：
   - 显式配对、短期可吊销细粒度凭据（云端仅存 SHA-256 哈希，吊销立断连接）；Stage 1 仅开放受限工作区读写与白名单构建命令；模型/媒体密钥隔离于本机独立凭据服务，不透传给构建子进程；Desktop 走窄 IPC + 动态 `RuntimeContext` 导航守卫。
3. **反向 SSE 确定性命令交付**：
   - 浏览器 `POST` 命令并订阅 SSE，worker 通过出站 SSE 拉命令并独立 `POST` 回 ACK/结果；Postgres 强制单写者校验 `(commandId, expectedRevision, workerEpoch)`，本机按 `commandId` 去重；大文件全走 R2 数据面。
4. **Pi SDK `1.3.0` 事务边界与崩溃恢复**：
   - 必须等待 `prompt()` 返回 + **`agent_settled`** + 工具/子进程退出后才判定提交（不以单次 `agent_end` 或 `message_end` 触发提交）。
   - 必须显式持久化并恢复 **`activeLeafId`**，杜绝 `SessionManager.inMemory()` 重建时复活失败分支。
   - 源码快照、产物包与试玩证据先落盘，再用一笔短 SQLite WAL 事务（`synchronous=FULL`）原子写入 `pi_header`、`native_entries`、`active_leaf_id`、`source_rev`、`artifact_digest`、`evidence_ref` 与指针 CAS；失败记录留存 `attempts` 表。
5. **共用 Playwright Runner + 差异化引擎验收**：
   - 证据绑定 `(artifact_digest, test_suite_version, browser_version, gpu_angle_backend, hw_or_sw_render, verification_level)`；缺诊断钩子标注「启动冒烟通过 / 玩法未验证」且必测断言缺失时禁止自动提升；核心门禁评测用例隔离在 Agent 可写工作区之外。
6. **资产「生成」与「采用」解耦**：
   - 异步生图/音频仅产不可变候选（带 `idempotency_key` 与 `unknown_outcome` 防重扣）；显式 `adopt_asset` 才绑定 `slot -> content_hash` 并校验尺寸比例、碰撞盒与锚点。

---

## 3. 冲击品类第一的三项「创作上限」机制（写入 Stage 1 底座）

1. **创作决定随版本持久化（`design-constraints.json`）**：
   - 随 `source_rev` 版本化记录核心玩法循环、玩家关键选择、创作者锁定的操控/规则、视觉风格与层级、声音方向；素材槽位附带参考图、来源与授权元数据。Agent 每轮读取已锁定约束，改第 10–30 轮不改毁用户最满意的手感与画风。
2. **玩法事件驱动演出（Game Feel / Juice）+ 运行时热调**：
   - 规则与计分走固定步长（`1/60s` + seeded PRNG），表现层（回弹、粒子、变调音效、微镜头反馈，含减弱闪动/震动无障碍开关）由明确玩法事件驱动（如 `boost` / `near_miss` / `ring_pass` / `fail`）；`src/config.json` 参数贴着运行中的舞台实时热调（0 Token），确认后再提交验收。
3. **数据驱动关卡 + 稳定对象 ID + 同种子同起点 A/B 试玩**：
   - 路线、遭遇、成长选项走轻 schema 数据并为场景和对象分配稳定 ID；支持**「点中这里 → 改它 → 同段水路 A/B 试玩 → 保留这版」**主路径；游戏界面采用**「概念定调 → 去字安全区海报 → 真实 DOM/游戏字体叠加」**，并经横屏/手机双视口截图验收。

---

## 4. UI 信息架构：安静工作台（Quiet Workbench）

- **视觉克制**：纯中性灰（零蓝偏，支持暗色与暖白），靠微弱底色阶分区、取消冗余边框与彩色徽章，90% 视觉权重让给满铺可玩游戏画面；所有工程细节（版本对比、4 帧验收条、本机算力状态）平时收敛成静默单行或单图标，按需渐进浮出。
- **首发 60 秒无摩擦路径**：Creation Home 免账号免 Key 直接试玩标杆作品（*Sunlit Cove*）并点选对象亲手调改一处、当场对比生效，再无缝接本机算力/桌面端做自由 AI 创作。
- **桌面与手机**：桌面「极窄项目栏 + 静默对话流 + 边到边满铺舞台（`Game / Tuning / Assets / Code`）+ 顶栏 `v7` 版本浮层与 `Share`」；手机「试玩（全屏）/ 修改 / 版本」三标签，离线可试玩全部缓存版本。不做无限连线画布作为必经界面。

---

## 5. 方案 A 分阶段路线图与放行门槛

| 阶段 | 核心交付 | 放行下一阶段的硬门槛 |
| :--- | :--- | :--- |
| **Stage 1（W1–W3）**<br>硬核底座 + Phaser 2D 标杆 *Sunlit Cove* | `protocol`（Day 1 锁定全契约）+ `core`（SQLite WAL / CAS / 隔离 staging / 幂等账本 / 受限工具）+ `agent`（Pi `1.3.0` + `activeLeafId` + `agent_settled`）+ `playtest`（外置双视口 + 隔离评测）+ `engines/phaser-2d`（**真可玩 Sunlit Cove**：设计约束 + 玩法事件 Juice + 稳定对象 ID + 热调优 + 路线/升级数据）+ `cli`。<br>**W1 同步跑短探针**：R2 封存 + Base32 独立域 TLS；Three.js / Godot 单线程导出可行性验证。 | ① 4 条可靠性门禁全过（从零生成 / 重启后二轮修改 / 坏修复保旧版与旧 `activeLeafId` / 故障变体 100% 检出）+ 3 处崩溃边界测试；<br>② 带着 *Sunlit Cove* 跑通 **10 轮复合修改**（手感/美术/路线/成长+重启+回退）且陌生人愿再玩一局。 |
| **Stage 1.5–2 前半（W4–W6）**<br>安静工作台 + 分享反馈飞轮 | `apps/web` + `apps/desktop`（安静工作台 + Creation Home 免 Key 首开 60s 体验 + 真对象点选 + 同场景 A/B 对比 + 贴舞台调参 + 槽位采用）+ 固定版本分享页 + 轻反馈入口（「这一段太难」直连复现）+ 官方示例 Remix + itch.io HTML5 ZIP 导出。 | ① 12–15 位目标创作者无指导首开，≥70% 在 60s 内完成一次自选可试玩修改；<br>② **20–30 轮**复合压测与盲测（不标平台名，理解/再玩/愿分享三项至少两项优于基线）；<br>③ 验证分享反馈能促成有效修改。 |
| **Stage 2 后半（W7–W8）**<br>零算力云桥接 + 多引擎放行 | `cloud-relay` + `local-worker`（反向 SSE 配对/回连/网页与手机端修改 + 4 项断线并发演练）+ 沿已锁 `EngineAdapter` 正式交付 **`three-3d`** 与 **`godot-4`**（冷导出 + 独立分享域加载 + 真机触控/音频验收）。 | 桥接 4 项故障演练全过；Three.js 3D 与 Godot 4 零侵入 `core` 且真机试玩通过。 |
| **Stage 3（W9+）**<br>多 CLI 与分发扩展 | 沿 `CodingSession` 挂入 Claude Code / Codex / OpenCode；按真实数据排期微信小游戏、Steam Demo、授权社区 Remix 与按需只读派生图。 | 持续优于基线的二轮/十轮修改成功率与单成功链接全成本。 |
