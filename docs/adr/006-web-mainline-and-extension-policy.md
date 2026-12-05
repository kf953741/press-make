# ADR-006：Web 主线与扩展资格

- 状态：已接受
- 生效日期：2026-12-05
- 范围：引擎、Agent、统一操作、导出/分享及冻结解除条件
- 关联：[ADR 索引与冻结清单](README.md#freeze)、[五层架构](../ARCHITECTURE-MVP.md)、[ADR-002](002-edit-command-and-creator-session.md)

## 背景

默认多引擎等价、独立 Agent 生命周期和大量平台脚手架同时扩张，会让安装/导出差异反向决定创作内核。优先可实时编辑、可试玩、可恢复的 Web 产品主线，扩展通过契约适配。

## 决策

### Three/Phaser Web 主线

Three/Phaser 共用作品、会话、Web 编译服务、验证身份与能力声明，分别实现 presenter/引擎差异。默认创作不要求安装外部引擎；不承诺全部能力在所有引擎等价。阶段一优先既有原创 Three fixture，同时保留 Phaser 兼容回归。

Godot 作为可选插件隔离于 `engines/godot-4`、`host/godot-ops.ts`、`desktop/main/godot-service.ts` 等适配边界，保留既有项目与导入/导出。其 native/export 安装、运行和重开语义不得成为新编辑模型的统一前提。不支持即时 patch/状态迁移时明确报告，不伪造支持，不删除已有 Godot 项目。

### Agent 与 `OperationRegistry`

嵌入式 BYOK 与现有 Codex 集成先做主线标准；Claude Code、ACP 和新增连接维持兼容/实验资格，通过同一 operation/session conformance 后才升级。这是维护投入选择，不是模型能力优劣结论；已配置连接不被无声移除。

每项业务在 canonical `OperationRegistry` 只注册一次：输入/输出 schema、权限、影响声明、执行器、结果/错误与幂等语义。Pi/Codex/MCP/ACP 等只投影 transport 与 provider 生命周期；不得各写业务 dispatch、项目状态机或发布资格。Agent 仅请求操作、提交基于固定 revision 的提案，不拥有文档/运行指针。

session adapter 必须规范化 run、cancel、settled 与 restore 等语义：取消后仍按协议收敛工具/子进程，迟到结果有身份校验；执行结束不能直接当成作品提交。provider 内部 transcript/恢复字段留在 adapter，不成为系统中心。

`PRESSMAKE_TOOL_SURFACE=legacy` 与 `LEGACY_TO_UNIFIED_TOOL_MAP` 只留兼容层，新增业务不得双写。退役条件：统一注册覆盖旧能力，旧 fixture/已存会话有迁移/兼容路径，主线 conformance 与恢复回归通过；满足后移除 legacy 实现。顶层工具从 30 改成 7 不等于完成去重。

### 15 个导出目标冻结策略

现有 [export profiles](../../packages/studio-host/src/export-targets/profiles.ts) 的 15 个 ID 是兼容面，不是 15 个已完成平台集成，也不是继续扩张的路线承诺：

| 类别 | 现有 ID | 政策 |
| --- | --- | --- |
| 九类广告出口 | `mraid`、`applovin`、`unity-ads`、`google-ads`、`meta`、`tiktok-pangle`、`mintegral`、`moloco`、`liftoff` | 冻结新增投入并隔离高级扩展；保兼容与缺陷修复，不主导默认创作/验收 |
| 四类平台 scaffold | `wechat-minigame`、`douyin-minigame`、`telegram-miniapp`、`discord-activity` | 如实标注 scaffold；未完成平台运行、输入/音频、包体与审核验证前不宣称可直接上架 |
| 桌面启动包 | `desktop-launcher-zip` | 高级扩展，不将启动包等同原生发行完成 |
| 标准 HTML5 ZIP | `itch-zip` | 保留标准 Web ZIP 能力；平台账户发布/审核不由 ZIP 成功推导 |

冻结 profile 数量增长及广告/平台扩展的主线化；现有 formatter 可为默认 Web 导出复用，无需复制一套 exporter。默认交付聚焦固定 Web 链接/QR、标准 HTML5 ZIP、适用引擎的单文件 HTML；单文件不支持的资源/引擎须明确拒绝或给其他格式，不为统一界面伪造支持。

固定链接由 checkpoint/不可变产物生成，实际可用才显示成功。LAN、自有静态托管、公网分别验收；LAN 不能冒充异地分享。无配置公网托管若建设，单独实现最小 Publisher 并验证权限、封存与固定版本；不依赖远程 SSE 编辑或完整云工作室。

## 冻结与扩展资格

立即冻结新整款模板、独立 Agent 生命周期、广告/平台出口扩张，以及多玩家、偏门联网、插件市场、远程编辑控制面；完整范围见 [冻结清单](README.md#freeze)。既有连接和作品保兼容，安全/缺陷修复继续进行。

解除冻结需通过补充/替代 ADR 提供真实作品需求、所有者、维护成本、支持/不支持项、退出条件与主线无回退证据。扩展必须满足同一作品/命令/会话与证据契约，进入受限 adapter/plugin，不能再造主编排。新增通用 runtime 能力还须由三个差异样本证明，不能以扩展为由预造万能 DSL 或统一物理层。

## 验收与拒绝条件

1. 默认 Web 创作、编辑、保存、恢复、固定导出可独立于 Godot/其他可选插件验收；旧引擎项目有兼容 fixture。
2. 同一操作经各主线 Agent transport 执行，schema、权限、幂等、错误与影响语义一致；cancel/settled/restore、迟到结果与旧会话迁移有证据。
3. 15 个 profile 的实际能力与 scaffold 状态如实展示，扩展不侵入默认编排；固定版本分享内容可核验，LAN/公网各有独立证据。
4. 新 Agent/provider 复制业务编排、Godot 安装决定默认编辑语义、或将 scaffold/未落地托管宣传为完成，均不符合本 ADR。
