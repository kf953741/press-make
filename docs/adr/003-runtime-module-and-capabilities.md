# ADR-003：结构化实体与受控自由行为模块

- 状态：已接受
- 生效日期：2026-12-05
- 范围：实体、参数、行为生命周期、能力声明、热换与 legacy runtime
- 关联：[ADR-001](001-work-document-and-runtime-ownership.md)、[ADR-002](002-edit-command-and-creator-session.md)、[ADR-004](004-verification-evidence-and-cache.md)

## 背景

全部玩法塞进 JSON/节点 DSL 会限制原创规则；任意脚本读写全局又无法承诺直操、状态恢复和安全热换。采用小型结构化作品与受控自由代码并存的模型。

## 决策

`GameDocument` 用稳定 entity ID、component、semantic input action、参数和资产槽位表达可编辑结构。组件声明参数归属、类型、单位、范围、依赖、影响域和 apply policy；能力包积累输入缓冲、镜头阻尼、漂移/抓地、碰撞反馈、音效/粒子、结束/重玩等质量经验。能力包不是完整游戏换皮模板。

`RuntimeSession` 提供 load、apply、step、snapshot、restore 与 diagnostics。simulation 拥有 gameplay state；input 将真实设备输入转为带 tick 的语义 action；effects 消费玩法事件；Three/Phaser presenter 负责视图。受控行为模块至少遵守：

```ts
init(context, document): State
step(state, actionsAtTick, fixedDt): { state, events }
snapshot(state): VersionedState
restore(snapshot): State
migrate(oldState, oldSchemaVersion): State | RestartRequired
present(readonlyState, interpolation, viewContext): void
```

这是契约签名，具体语言类型可随实施细化，不能删掉所有权与迁移语义。

### 受控能力的硬边界

- `step` 不读 DOM、墙钟、renderer 或网络；随机源来自明示、可快照的状态，输入按 tick 记录，固定步长由 runtime contract 决定。
- `present` 只能消费只读 gameplay state 与 view context，不能暗中改变规则、计分、碰撞或随机序列；视觉/音频副作用与权威 simulation 分开。
- snapshot 携带内容身份、模块/state schema 版本及恢复所需状态。restore 校验身份；代码迁移在 tick 边界原子应用，失败保留当前实例与状态，不留下半迁移世界。
- 参数/材质可声明立即生效，拓扑可声明下次重开；迁移返回 `RestartRequired` 时由会话显示待激活候选，不强制抢占当局。
- 能力与依赖由受信组件/模块注册和校验。生成脚本不能只写“无风险”就获得增量验证或热换资格。

同 snapshot、action trace、种子与受支持 runtime/version 范围内应可重放；跨浏览器浮点、物理与 GPU 差异需限定支持范围，不承诺任意设备位级一致。

### `opaque/unknown` 逃生舱

高级自由脚本与旧 hooks 可以保留，但无法证明上述约束时必须显式声明 `opaque/unknown` 能力、边界与不支持项。该路径采用保守构建/完整验证与重启策略，不自动获准热迁移、影响域裁剪或确定性回放；缺诊断只给出“启动冒烟/玩法未验证”。

未知不等于禁止创作，也不解除宿主安全隔离。不得为达到低延迟指标将未知代码错误归类为受控模块。不能强行把每个原创规则转成通用组件。

## 迁移与扩展门槛

先以赛车/动作、静态陶艺或物件交互、非赛车解谜三类差异 fixture 磨合契约，保留原版回归。通过 legacy adapter 兼容旧作品，明确支持能力、权威状态、读写适配和退出条件，不要求第一天完成全量转换。

现有相机、接触、输入、手感和渲染算法继续复用；驾驶员/对手、海洋散布等归入能力包。通用 core/runtime 不识别 coastal/kart/fleet，通用 quality gate 不增加题材专用断言。新增通用 runtime 能力须说明三个差异样本如何复用；不得先造万能 ECS/DSL、节点图、插件市场或跨引擎物理层。

## 验收与拒绝条件

1. 三类 fixture 在声明支持范围内完成 snapshot → restore 与同输入回放；事件、目标与关键 simulation 状态符合断言，视觉与设备误差单独记录。
2. 参数热调、下次重开、成功迁移、迁移失败四条路径均可解释；失败不损害当前可玩版，ACK 与文档 revision 一致。
3. 一个新原创规则可作为小模块接入；受控与 unknown 路径分别报告构建/验证覆盖，不以 unknown 冒充安全热换。
4. presenter 暗改 gameplay state、模块自报无影响而绕过校验、或题材逻辑侵入通用内核，均不符合本 ADR。
