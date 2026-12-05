# PressMake 核心 ADR

> **状态：已接受，自 2026-12-05 起约束新增实现与迁移。** ADR 接受表示决策生效，不表示全部代码已迁移或验收通过。总体架构、系统不变量与当前三阶段门槛见 [五层架构](../ARCHITECTURE-MVP.md)。

## 决策索引与状态

| ADR | 决策 | 状态 | 主要实施边界 |
| --- | --- | --- | --- |
| [001](001-work-document-and-runtime-ownership.md) | 作品文档、意图与四指针分权 | 已接受 | 作品历史、运行版、checkpoint、不可变产物 |
| [002](002-edit-command-and-creator-session.md) | 统一编辑命令、单一创作会话与编译 receipt | 已接受 | 所有编辑入口、恢复、并发、构建复用 |
| [003](003-runtime-module-and-capabilities.md) | 结构化实体与受控自由行为模块 | 已接受 | runtime、能力包、状态迁移与未知代码 |
| [004](004-verification-evidence-and-cache.md) | 四层验证资格与内容寻址证据缓存 | 已接受 | 缺陷检查、要求、设备、偏好与发布资格 |
| [005](005-asset-jobs-and-adoption.md) | 项目级资产作业与可撤销槽位采用 | 已接受 | 媒体生产、恢复、候选、采用与回退 |
| [006](006-web-mainline-and-extension-policy.md) | Web 主线与扩展资格 | 已接受 | 引擎、Agent、操作注册、15 导出目标 |

“已接受 / 已替代 / 已撤回”描述决策状态；实现进度与验收证据须另附提交、fixture 和测量，不把“已接受”改写成“已实现”。变更既有边界须新增 ADR，链接被替代条目，说明动机、兼容迁移、验收与退出条件；历史 ADR 保留。具体约束以对应 ADR 为准，整体路线以 [三阶段门槛](../ARCHITECTURE-MVP.md#phase-gates)为准；已归档路线图仅作历史记录。

## 共同执行约束

八条架构红线见 [架构主文档](../ARCHITECTURE-MVP.md)。每项新增编辑必须同时具备持久化、撤销、预览、重启一致与影响声明；UI、Agent 和后台回调不得绕过 `CreatorSession` 写活动权威文档。新引擎、平台、provider 只做契约适配，不再建立一套主编排。

<a id="freeze"></a>

## 冻结扩张清单

下列冻结即日生效。保留既有项目、已配置连接与兼容能力，允许安全/缺陷修复及契约迁移；冻结不自动解除。恢复投入前须通过补充/替代 ADR 写明真实作品需求、所有者、成本、主线无回退证据与退出条件。

| 冻结项 | 当前投入方向 |
| --- | --- |
| 新整款模板、换皮数量扩张 | 三类 fixture、可组合玩法与视觉能力包 |
| 所有引擎等价的默认创作承诺 | Three/Phaser Web 主线，Godot 可选插件独立验收 |
| 独立 Agent 生命周期、provider 专属业务编排、legacy 工具新增业务 | 共用 `OperationRegistry` 与 session conformance；嵌入式 BYOK/现有 Codex 主线，其他兼容/实验 |
| 15 个导出 profile 的新增平台与主线化 | 高级扩展隔离；默认固定 Web 链接/QR、HTML5 ZIP、可适配单文件 HTML，清单见 [ADR-006](006-web-mainline-and-extension-policy.md) |
| 多玩家、偏门联网、插件市场、远程编辑/云控制面扩张 | 保兼容；核心心流达标、有真实需求后再决策；最小静态分享独立验收 |
| 通用内核的海岸/赛车/舰队补丁、题材专用质量门禁 | 移入能力包与作品/场景断言 |
| 万能 DSL、节点编辑器、跨引擎统一物理层、“质量总分即放行” | 小型结构化文档、受控自由模块、四层证据 |

<a id="strangler"></a>

## 巨型文件止血红线

**严禁再往以下 5 个巨型文件末尾叠新功能，也不得改在文件中部叠加业务。** 按绞杀者方式逐步接管旧入口：新功能由新责任模块拥有，旧文件仅做必要委托/装配；旧路径有明确退役条件。

| 文件 | 接管责任 |
| --- | --- |
| [`orchestrator.ts`](../../packages/core/src/orchestrator.ts) | 编辑会话、编译/验证/提升分权 |
| [`ai-runtime.ts`](../../apps/desktop/src/main/ai-runtime.ts) | Worker 项目服务、Agent adapter；Main 留系统 broker |
| [`assets-workshop.ts`](../../apps/workbench/src/assets-workshop.ts) | 项目资产作业、候选与采用投影 |
| [`settings-modal.ts`](../../apps/workbench/src/settings-modal.ts) | 连接配置、系统配置、发布资格各自所有权 |
| [`styles.css`](../../apps/workbench/src/styles.css) | 随责任模块收敛样式作用域，共享 token 单独保留 |

必要止血修复可以触及旧文件，但不得借修复新增产品分支。仅拆文件而保留共享可变状态、跨模块互调或双重权威状态，不算架构迁移；新建同等规模的总控模块也不算完成。

## 变更的最小审查材料

- 标明适用 ADR、领域所有者、唯一写入口、输入/输出身份、影响域及不支持项。
- 迁移旧入口时给出委托关系、兼容 fixture、恢复/冲突路径与旧路径退出条件。
- 附与改动匹配的验收证据；性能目标用同条件基线，工程、显式要求、真实设备、玩家/美术偏好分别报告。

历史测量入口：[创作架构复审](../development/creator-architecture-review.md)。它保留样本原文，中心判断与旧阶段目标由当前 ADR/架构主文档更新。
