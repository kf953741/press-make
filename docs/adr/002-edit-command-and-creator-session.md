# ADR-002：统一编辑命令与单一创作会话

- 状态：已接受
- 生效日期：2026-12-05
- 范围：编辑入口、会话状态机、撤销/恢复、并发与编译复用
- 关联：[ADR-001](001-work-document-and-runtime-ownership.md)、[ADR-003](003-runtime-module-and-capabilities.md)、[ADR-004](004-verification-evidence-and-cache.md)

## 背景

聊天、热调、对象直改、预览和资产采用分别维护状态，会产生“画面改了但重启丢失”、迟到回调污染、候选抢占与重复构建。高频编辑应离开完整 coding 回合，而非仅缩短同一回合。

## 决策

### 统一 `EditCommand`

所有编辑入口提交同一领域命令，至少包含：

```text
operationId + projectSessionEpoch + expectedDocumentRevision
targetEntity/component + typed patch + applyPolicy
```

会话先校验项目/epoch、幂等键、预期 revision、schema、权限、值域与依赖，再规范化 patch，计算 inverse 与可信影响域，持久化修订/撤销 journal。返回 accepted/rejected、规范化补丁、inverse、影响域与新 `documentRevision`。runtime 接收已接受变更，另回 applied revision ACK，只有 ACK 才推进 `activeRuntimeRevision`。错误说明具体字段/冲突，不由 UI 猜测成功。

参数归属由组件 schema 注册，对象使用稳定 ID；禁止按显示名称猜 tuning key。滑条的一次拖动有明确手势边界，合并为一笔撤销。撤销/重做仍是受校验的新命令，不删除历史，不绕过 schema 或影响判定；inverse 必须包含恢复旧槽位/属性所需身份。

### `CreatorSession` 是单一状态机

每个项目活动会话由同一状态机拥有 revision、epoch、undo/redo、草稿 journal、候选与运行状态；`ProjectService` 管打开/关闭与生命周期。workbench、Main、preview manager 和 Agent 只消费投影，不各自维护可写“当前版本”。

| 事件 | 唯一状态机的处理 |
| --- | --- |
| 打开/恢复 | 进入 recovering，读取已提交 journal 和四指针；建立新 epoch，完成一致性校验后进入 ready |
| 编辑 | ready 接受并串行记账；记录 pending apply，按 apply policy 发送运行时；ACK/失败归入同一状态投影 |
| 异步生产 | 登记基准 revision 与输入身份，作业在后台独立进行；完成只登记候选/证据，不抢占 ready 编辑 |
| 激活候选 | 显式请求，检查当前 revision、依赖、能力与迁移；成功 ACK 后切运行身份，失败保留可玩版 |
| 切项目/关闭/取消 | 使旧订阅/请求失效；按 project、epoch、revision 和内容身份处理迟到结果，不将其写入新活动会话 |

这些是同一状态机的状态/子状态，不是将所有后台工作串成一个全局 busy。取消一个调用方只取消其等待；已持久化命令不会被当成未发生，远端作业停止遵循 [ADR-005](005-asset-jobs-and-adoption.md)。

### 并发与运行应用

Agent 提案必须注明 base revision。只对目标不重叠且可证明依赖独立的 typed patches 自动 rebase；同字段、实体删除、拓扑或未知依赖冲突进入候选比较，不能最后写入覆盖。命令影响由可信组件契约推导，不只相信生成脚本的自报。

参数/材质可立即应用；拓扑可声明下一次重开；行为代码按 tick 边界与 state schema 迁移。迁移失败保留当前实例，展示待重开候选；用户当局不被后台新版本强制重启。任何新编辑必须同时支持持久化、撤销、预览、重启一致与影响声明。

### `CompilationReceipt` 合并编译

编译服务用完整输入元组 `documentHash + codeHash + runtimePackVersion + assetSetHash + compilerVersion` 寻址，其他影响输出的配置/工具链选项也须进入身份。同输入并发请求合并执行，输出不可变 receipt，记录输入、输出 digest、诊断及编译器身份；候选注册、`play_session`、预览、正式验收共用该 receipt。

validate/build 的共有编译步骤只能执行一次；schema/安全检查与试玩资格仍各自执行或按 [ADR-004](004-verification-evidence-and-cache.md) 复用。参数文档变化可复用代码子产物，生成绑定新文档的 receipt，不重新打包 Three/整套脚本；不能沿用旧完整输入身份，或把旧测试报告重标为新文档通过。未知代码依赖保守扩大构建与验证。

## 迁移与验收

先将 stage bridge、滑条、聊天的已声明属性与资产采用汇入同一入口，再逐步接管 legacy turn/preview 协调；每个旧入口只委托，迁移时声明退出条件。不得在 `orchestrator.ts` 或 `ai-runtime.ts` 中另叠状态机，详见 [止血红线](README.md#strangler)。

按 [阶段一门槛](../ARCHITECTURE-MVP.md#phase-gates)验收 30 条任务、三类 fixture、100 次混合/故障操作及延迟分布。必须证明一次命令的 journal、inverse、ACK、重启结果一致，重复 operation 不双写，过期 epoch/冲突不覆盖，已声明操作调用 coding agent/整包构建均为 0。同输入的多消费者只编译一次，输入改变不会错误命中 receipt；这是实施目标，尚未由 ADR 状态证明达成。
