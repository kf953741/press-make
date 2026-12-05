# PressMake — 五层架构与系统不变量

> **状态：已批准，自 2026-12-05 起生效。** 本文定义当前有效的架构契约与三阶段实施门槛；契约生效不代表所有目标接口、性能指标和迁移已经完成。具体约束见 [ADR 索引](adr/README.md)，交付结论必须附对应版本与证据。
>
> **北极星**：让普通创作者做出自己愿意继续玩、敢发给朋友的原创游戏，并在第 10–30 轮修改后仍能保住已确认的手感、要求和画面。第一优先级是“选中 → 改变 → 即时玩 → 撤销 → 重启一致”。

## 1. 当前主线与文档权威

Three/Phaser 是默认 Web 创作主线；Godot 保留为可选插件，已有项目继续兼容。高频声明属性编辑离开完整 coding-agent 回合，以 `GameDocument`、`EditCommand` 和 `CreatorSession` 为核心；原创规则仍允许受控代码模块与明确标注的自由脚本。

本架构复用现有本地项目、SQLite/WAL、内容寻址存储（CAS）、隔离候选、不可变产物、媒体作业 journal 和试玩能力。先在原包内明确所有权，再按需要拆包；部署进程与领域责任不要求一一对应。普通创作不应以安装 Godot/Blender 等外部软件为前提。已有封存版本可离线试玩；远端模型与媒体服务依赖网络。

发生解释冲突时，具体决策以已接受的 [ADR](adr/README.md) 为准，总体边界与当前路线以本文为准。[旧阶段计划](STAGE-1.5-PLAN.md)及[创作复审](development/creator-architecture-review.md)保留历史验收与测量，不继续规定新系统的默认架构。修改已接受决策须新增替代 ADR，注明被替代条目、迁移与验收，不在实现中悄悄绕开。

## 2. 五层责任边界

```mermaid
flowchart TB
    SHELL["5. 产品外壳与系统能力"]
    SESSION["3. 创作会话与项目服务 · CreatorSession"]
    DOCUMENT["1. 作品与意图模型 · GameDocument / IntentRecord"]
    RUNTIME["2. 运行时与质量能力 · RuntimeSession"]
    JOBS["4. 异步生产服务 · Agent / 资产 / 验证 / 发布"]
    STORE[("复用底座 · SQLite/WAL + CAS + 隔离工作区")]
    SHELL -->|同一命令协议| SESSION
    SESSION -->|校验、应用、记账| DOCUMENT
    SESSION -->|已接受补丁 / 显式激活| RUNTIME
    SESSION -->|固定输入| JOBS
    JOBS -->|提案、候选、证据| SESSION
    RUNTIME -->|ACK / 观察 / 诊断| SESSION
    SESSION -->|唯一状态投影| SHELL
    DOCUMENT --> STORE
    SESSION --> STORE
    JOBS --> STORE
```

| 层 | 拥有的责任与契约 | 禁止越界 |
| --- | --- | --- |
| **1. 作品与意图模型** | `GameDocument`、`IntentRecord`、`Checkpoint`、`EditCommand` 的领域 schema；稳定实体 ID、组件、参数、资产槽位、行为依赖、原句与用户钉选 | 不理解 provider、Electron、DOM 或海岸/赛车专用初始化；不把 transcript 当作品历史 |
| **2. 运行时与质量能力** | `RuntimeSession.load/apply/step/snapshot/restore/diagnostics`；simulation、input、effects 与 Three/Phaser presenter；可组合手感与视觉能力 | presenter 不暗改 gameplay state；题材能力不进入通用内核；未知脚本不冒充可安全热换能力 |
| **3. 创作会话与项目服务** | `ProjectService` 管项目生命周期；`CreatorSession.dispatch/subscribe/checkpoint/activateCandidate` 是草稿、撤销、运行版、候选和恢复的唯一协调入口；`CandidateRegistry` 按内容身份登记候选 | UI、Agent、后台回调不能另养一套权威状态或直接移动活动指针 |
| **4. 异步生产服务** | Agent 产提案/代码候选；编译服务产 `CompilationReceipt`；项目级 `JobService` 产资产候选；Verification Scheduler 产有范围的证据；Publisher 发布固定内容 | 固定输入、幂等、可恢复；不直接写活动文档、抢占舞台或操作 UI |
| **5. 产品外壳与系统能力** | workbench 接收意图并展示会话投影；Desktop Main 只承载凭据、OS/native/browser broker；Worker 装配项目服务；客户端契约由 schema 生成 | 不在 Main/renderer 重写项目编排；凭据不进入作品、模型可读文件或构建子进程 |

SQLite/CAS 是复用基础设施，不是第六套业务编排。外部 Agent、平台、引擎和未来部署方式都通过上述契约适配。

## 3. 作品、运行与生产的核心契约

### 3.1 四指针分权

| 指针 | 含义与所有权 | 不得推导出的结论 |
| --- | --- | --- |
| `documentRevision` | `CreatorSession` 接受命令后持久化的创作内容历史，含 `GameDocument` 与关联意图 | 保存成功不等于舞台已应用或验证通过 |
| `activeRuntimeRevision` | 会话依据运行时 ACK 确认的当前可玩内容身份，可落后于草稿 | 新候选完成不等于已激活；不能抢占用户当局 |
| `checkpoint` | 显式冻结的作品、代码、资源、runtime 与 schema 依赖清单 | 是可复现输入，不是编译产物，也不是发布资格 |
| `artifactDigest` | 构建产物规范化 manifest 与逐文件字节的内容身份，由封存服务核验 | 存在产物不等于其需求、设备或偏好已验收 |

关系必须可追溯：`documentRevision → checkpoint → CompilationReceipt → artifactDigest`，运行版另有 ACK 与内容映射。Agent transcript 是可替换执行上下文；其恢复字段由 adapter 私有管理，不得成为保存、回退或跨 Agent 续作的权威根。详见 [ADR-001](adr/001-work-document-and-runtime-ownership.md)。

### 3.2 单一编辑与运行回路

聊天、滑条、对象检查器和资产采用统一提交 `EditCommand`：`operationId + projectSessionEpoch + expectedDocumentRevision + targetEntity/component + typed patch + applyPolicy`。命令服务校验权限、schema、值域与依赖，返回 accepted/rejected、规范化补丁、inverse、影响域与新 revision；运行时另回 applied revision ACK。UI 不得将“已发送”显示为“已生效”。

滑条拖动合并为一笔撤销；每项新编辑必须具备持久化、撤销、预览、重启一致与影响声明。参数/材质可声明立即生效，拓扑可声明下次重开，行为模块在 tick 边界迁移；迁移失败保留当前运行版。用户调参与资产生产可并发，Agent 提案必须注明基于哪个 revision；仅对可证明独立的 typed patches 自动 rebase，同字段、拓扑或未知依赖冲突进入候选比较，禁止最后写入覆盖。详见 [ADR-002](adr/002-edit-command-and-creator-session.md)、[ADR-003](adr/003-runtime-module-and-capabilities.md)。

### 3.3 编译、资产与验证复用

编译完整输入身份为 `documentHash + codeHash + runtimePackVersion + assetSetHash + compilerVersion`，输出不可变 `CompilationReceipt`。`play_session`、候选预览和正式验收引用同一 receipt；只在输入身份与所需覆盖匹配时复用。纯声明参数变化不重新打包 Three 或整套脚本；receipt 仍须绑定新的文档身份与可复用代码产物，不能把旧证据直接改标签。

资产生产是项目级持久作业，取消回合或一个 waiter 不等于取消已扣费远端 job。结果只是带来源/许可的不可变候选，显式采用走可撤销槽位命令；新模型不能暗改碰撞与手感。验证消费固定内容，按受控影响域选择检查，未知代码保守扩大覆盖。详见 [ADR-004](adr/004-verification-evidence-and-cache.md)、[ADR-005](adr/005-asset-jobs-and-adoption.md)。

## 4. 复用底座与系统不变量

- **可靠提交与恢复**：源码/文档、依赖、产物和证据先持久化，再以短 SQLite WAL 事务、关键提交 `synchronous=FULL`、预期 revision 与 epoch 的比较交换（CAS）更新账本和指针。未完成或失败尝试独立记录；崩溃后从已提交状态和 journal 恢复。这里的比较交换与内容寻址存储同缩写，含义不同。
- **不可变封存**：规范化 manifest 记录入口、相对路径、字节数和逐文件 SHA-256，核验 manifest 与实际字节后入 CAS。固定分享引用不可变产物；回退只移动允许移动的项目指针，不覆盖历史字节。引用中的源码、资源和依赖在恢复/发布前可核验。
- **隔离与最小权限**：作品、候选与构建工作区隔离；受限读写与白名单构建工具继续适用。门禁定义不在 Agent 可写作品工作区。宿主与不可信游戏跨权限边界，renderer 不持有系统凭据；loopback 按请求鉴权并校验 Origin，Desktop 保持窄 IPC 与导航守卫。
- **发布独立验权**：Publisher 自行核验 checkpoint、产物与所需证据，不接受模型“已通过”或 UI 布尔值作为唯一依据。上传/发布如涉及远端，先核验再封存，游玩内容与控制面隔离；不把尚未落地的无配置公网托管写成既有能力。
- **幂等与迟到结果**：命令按 `operationId` 去重，作业按输入和幂等键恢复。切项目、取消、重启后的结果按项目、epoch、基准 revision 和内容身份关联，不能写入另一个项目或活动世界。

## 5. 八条架构红线

1. core 领域不得包含 `three-3d + blank + lookPreset` 等专用初始化；现有专用逻辑迁入引擎或能力模块。
2. UI、Agent、媒体回调不得直接写活动权威文档，统一由命令服务验收。
3. 结构化 Spec 不承担所有玩法；自由脚本必须声明受控能力或 `opaque/unknown`，不能绕过能力边界。
4. 新编辑能力必须同时交付持久化、撤销、预览、重启一致与影响声明，不能只接一个能动的控件。
5. “自动测试通过”“手机通过”“视觉优秀”都必须说明覆盖；同机双视口不能证明真机性能。
6. 发布基于固定 checkpoint 与不可变产物；敏感凭据不进入作品、模型文件与构建进程。
7. 新平台、Agent、provider 是主线契约的 adapter，不得增加另一套主编排。
8. 运行时扩展须由三个差异样本证明；不得为假想通用性先造庞大 DSL、节点图编辑器、插件市场或跨引擎统一物理层。

## 6. 四层验证资格

| 资格 | 必须回答的问题与证据 | 不能替代 |
| --- | --- | --- |
| **工程可运行** | 构建、资源、崩溃、安全、输入、音频和恢复等确定性检查；缺诊断钩子只记启动冒烟/玩法未验证 | 显式要求、真实设备性能与审美 |
| **显式要求覆盖** | `IntentRecord` 的逐项要求关联可重放断言、输入 trace、结果或人工验收；推断/扩展建议与原始要求分开 | 用动作发生或截图漂亮代替核心结果、数量与内容要求 |
| **目标设备达标** | 在声明最低档真实 iOS Safari、Android Chrome、桌面分别核验触控、音频、加载、热态性能与中断恢复 | 同机模拟移动视口代替真机；LAN 代替公网 |
| **玩家与美术偏好** | 同状态配对画面与完整核心环节盲玩，记录理解、画面偏好、重玩行为、人数、分歧和预算 | 质量总分、bloom/对比度等代理量替代人类偏好 |

每项证据绑定内容身份、测试版本、种子/起点、输入 trace 和环境；缓存只能复用其已覆盖部分，未测、失败、通过分别展示。确定性硬缺陷继续拦截；低对比、无 bloom、极简等创作选择不自动判低质。四层分别达到预注册门槛后，才可扩大“高品质作品”的产品承诺。详见 [ADR-004](adr/004-verification-evidence-and-cache.md)。

<a id="freeze"></a>

## 7. 即日起冻结扩张

以下暂停新增投入，既有项目与已配置连接保兼容；修复、安全维护和落实当前契约不在冻结范围。解除冻结必须用替代/补充 ADR 记录真实需求、所有者、成本、主线无回退证据与退出条件，不能以一个新 adapter 为由扩大默认承诺。

| 冻结项 | 当前允许的边界 |
| --- | --- |
| 新整款模板与换皮数量扩张 | 优先三类 fixture 和可组合能力包；保留现有模板与示例 |
| 所有引擎等价的默认承诺 | Three/Phaser Web 主线；Godot 插件独立声明不支持项 |
| 独立 Agent 生命周期、provider 专属业务编排与 legacy 工具新增业务 | 嵌入式 BYOK 与现有 Codex 集成先符合统一 session/operation 契约；其余保兼容/实验；新增业务只注册一次 |
| 15 个导出 profile 的新增平台与主线化 | 九类广告、平台 scaffold、桌面启动包隔离高级扩展；默认固定 Web 链接/QR、HTML5 ZIP、可适配的单文件 HTML |
| 多玩家、偏门联网、插件市场、远程编辑/云控制面扩张 | 保兼容；核心心流达标且有真实作品需求后另行决策。最小静态分享可独立建设 |
| 通用内核的海岸/赛车/舰队补丁及题材专用质量门禁 | 移到能力包及场景断言；通用内核不识别题材 |
| 万能 DSL、节点编辑器、跨引擎统一物理层与“质量总分即放行” | 小型文档 + 受控自由模块；四层证据独立验收 |

冻结执行与 15 个目标清单见 [ADR 索引](adr/README.md#freeze)和 [ADR-006](adr/006-web-mainline-and-extension-policy.md)。

<a id="strangler"></a>

## 8. 五个巨型文件的绞杀者铁律

**严禁再往下列 5 个巨型文件末尾叠新功能，也不得在文件中部继续扩大其业务所有权。** 新功能须由明确的领域模块/服务拥有；旧文件只保留必要委托和装配，在兼容入口逐步接管后删除旧路径。

| 现有文件 | 抽取方向 |
| --- | --- |
| [`packages/core/src/orchestrator.ts`](../packages/core/src/orchestrator.ts) | 命令/会话与 build、verification、promotion 分权 |
| [`apps/desktop/src/main/ai-runtime.ts`](../apps/desktop/src/main/ai-runtime.ts) | 项目编排移入 Worker 服务；Main 留凭据与系统 broker，Agent 留 adapter |
| [`apps/workbench/src/assets-workshop.ts`](../apps/workbench/src/assets-workshop.ts) | 资产作业、候选、槽位采用及各自投影 |
| [`apps/workbench/src/settings-modal.ts`](../apps/workbench/src/settings-modal.ts) | 连接、系统配置、发布资格的独立责任 |
| [`apps/workbench/src/styles.css`](../apps/workbench/src/styles.css) | 随责任模块拆样式作用域，公共 token 留共享层 |

迁移变更必须说明新所有者、唯一写入口、旧入口委托关系、兼容 fixture 与退出条件。允许必要止血修复；不得借此添加产品分支。仅把几千行切成多个文件、保留共享可变状态与互调，不能算完成重构。规则同时约束新造的“大服务”；不以目录数或行数作为验收。

<a id="phase-gates"></a>

## 9. 三阶段实施与验收门槛

下列数字均为**待测验收目标**。每阶段独立交付可用增量；旧项目持续可玩，legacy adapter 必须定义读写边界、迁移版本与退出条件，不能长期存在双重权威数据。

### 阶段一：实时创作会话

范围：冻结赛车、静态陶艺/物件交互、非赛车解谜三份 fixture 与传统路径基线；从 `config.specs`、稳定 ID、`tuningKeys/assetSlotId` 演进最小文档，补声明的 camera/material/transform。聊天、滑条、对象检查器、草稿 journal、撤销、舞台 ACK 和 checkpoint 共用会话。编译 receipt 合并同输入 validate/build 与候选登记，保留安全检查。

放行门槛：

1. 冻结 30 条真实编辑任务，三类作品覆盖镜头、颜色/材质、已声明手感、对象属性和撤销，并保留同条件基线。
2. 同机热态声明属性输入到舞台 ACK 的 p95 <100 ms；自然语言到已知补丁 p95 <2 秒。需远端模型解析的任务独立计时、计 Token。
3. 草稿持久化确认 p95 <300 ms；checkpoint p95 <2 秒。后台验证等待独立显示与计时。
4. 完成 100 次混合操作及切项目、取消、重启、迟到回调故障注入；文档、撤销栈、舞台 ACK 与重新打开结果一致，既有可玩版不被候选抢占。
5. 已声明操作调用 coding agent **0 次**、整包代码构建 **0 次**；未知脚本明确走 legacy 路径，不得为指标伪装分类。

停机线：三份 fixture 的一致性未达标，停止扩大文档/玩法抽象；先修好这条回路。

### 阶段二：高品质能力组合

范围：提炼 simulation/input/effects/presenter 和三个可组合能力包，以三种差异玩法验证文档、快照和模块迁移。Director 保留自动导演质量步骤，先输出结构化 Intent、简短计划与视觉家族，长文档异步补齐；`ArtRecipe` 管实际机位与一致资产。模块增量编译、项目媒体异步采用，失败候选可恢复/比较，旧版持续可玩。

放行门槛：

1. 使用 [生成评测](../evals/generation/README.md) 的 dev/holdout 方案，固定模型、预算、机器，至少 12 个题材各重复 3 次；能力组合、混合新规则、全新规则三条 lane 分开报告。
2. 支持组合首次真实可操作 p50 ≤60 秒、p90 ≤120 秒；其余 lane 独立报告分布与失败率。首玩、完整提交、人类接受分别计时。
3. 样本完成核心动作、错误路径、结果、恢复和重玩；只动起来或截图漂亮不算成功。
4. 同预算盲评画面偏好、玩法理解、愿意再玩，事前登记阈值与样本量；媒体关闭/开启分组，不将供应商偶然好图归为内核提升。
5. 新游戏至少一项关键编辑可走阶段一；至少 80% 预定常见编辑任务不调用 coding agent，复杂规则仍可编写代码。

停机线：提速但偏好或完成率下降，保留阶段一，回退创作策略；不以追加门禁掩盖质量下降。

### 阶段三：作品质量与真实设备闭环

范围：Simulation 快回放与 Playwright/Electron 真输入后端共享测试定义；按影响调度，未知行为完整验证。bookmark、分享反馈关联作品状态；明确最低真实设备档及预算。完成简单 QR/固定版本分享；无配置公网托管如建设，单独验收最小 Publisher，不依赖远程编辑控制面。完成 legacy tools/旁路预览退出，扩展留插件。

放行门槛：

1. 同批作品经过 20–30 轮混合编辑，已确认要求、手感、画面回归可定位、可恢复。
2. 声明最低档真实 iOS Safari、Android Chrome、桌面各持续核心试玩 10 分钟；输入、音频、暂停恢复无阻断，内存不持续增长。暂以 60 Hz、rAF p95 ≤25 ms、>50 ms 比例 <1% 为待实测校准预算；rAF 间隔不是 GPU FPS 或端到端输入延迟，必要渲染/物理测量另记。
3. 12–15 位目标创作者免指导，≥80% 在首玩后 60 秒内完成一次自选修改；记录帮助次数、放弃点与时间。
4. 真实朋友扫码打开固定版本、完成核心目标、提交带状态反馈，作者从该状态完成一轮修改。LAN 与公网分别验收。
5. 工程、显式要求、设备、画面偏好与重玩行为分别达到预注册门槛，才升级高品质承诺。

停机线：缺少真实设备或玩家证据，保留“未验证”资格；本阶段不统一阻塞前两阶段交付，也不能提前宣称双端高品质已兑现。
