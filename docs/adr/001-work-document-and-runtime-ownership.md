# ADR-001：作品文档与运行状态所有权

- 状态：已接受
- 生效日期：2026-12-05
- 范围：作品/意图 schema、持久化、版本指针、恢复与发布输入
- 关联：[ADR-002](002-edit-command-and-creator-session.md)、[ADR-003](003-runtime-module-and-capabilities.md)、[ADR-004](004-verification-evidence-and-cache.md)

## 背景

将 Agent transcript、源码版本、当前试玩与发布产物混为一个版本，使切项目、回退、并发调参和跨 Agent 恢复依赖执行过程。创作者的权威单位应是作品及已确认意图。

## 决策

`GameDocument` 定义最小通用作品模型，至少可表示：

- identity、schema/runtime 版本、scene、稳定 entity ID 与 component data。
- behavior module 的代码 digest、版本和 state schema；semantic input action 及键鼠/触控/手柄绑定。
- camera、material、lighting、UI layout、audio cue、目标/进程与 replay bookmark。
- asset slot 的 content hash、角色、bounds/rig/material contract；参数的 owner component、类型、单位、值域、依赖与 apply policy。

`IntentRecord` 单独记录原句、显式要求、推断及置信度、首版范围、扩展建议与用户钉选，随作品 revision 保持关联。推断不是用户要求；用户指定数量、核心动作或题材不可被静默缩减。浏览器类型与校验器从同一 schema 生成，不手抄第二套契约。

### 四指针必须独立

| 指针 | 写入责任与推进条件 |
| --- | --- |
| `documentRevision` | `CreatorSession` 接受命令后，将文档、关联意图、命令/inverse 与修订关系持久化；不能由 UI/Agent 直接推进 |
| `activeRuntimeRevision` | `CreatorSession` 根据 runtime 的 applied revision ACK 记录实际可玩身份；可以落后于草稿，不能以“发送成功”提前推进 |
| `checkpoint` | 项目服务显式冻结的不可变依赖闭包：文档/意图引用、代码、资源、schema、runtime 与构建依赖版本；不随草稿继续漂移 |
| `artifactDigest` | 编译/封存服务对规范化 manifest 和实际文件字节核验所得；通过 receipt 关联固定 checkpoint，Publisher 只选择合格产物，不重写其字节 |

四者之间保存显式映射。checkpoint 是输入闭包，artifact 是输出，验证资格是绑定它们的证据；任何一项存在均不自动证明其他项完成。运行时 mutable state 属于对应运行实例，其 snapshot 必须带内容身份与 state schema，不以运行快照覆盖作品文档。

### 权威状态与执行上下文

- Agent 原生 transcript、会话 ID 和 provider 恢复字段只属于 adapter，可用于继续推理，但不是作品历史或提交成功的权威状态。
- Agent 提交基于固定 revision 的提案/候选，活动文档由统一命令入口决定；换 Agent 不改变作品版本语义。
- SQLite/WAL 与 CAS 继续复用：引用内容先持久化，短事务校验 expected revision/epoch 并原子记录权威指针；失败尝试独立保留。不得把模型生成、编译或浏览器等待放进长数据库事务。
- 回退创建可追溯的指针/修订变更，保留历史内容和证据；草稿保存不隐含运行切换、checkpoint、验证或发布。

## 边界与迁移

不要求先将全部任意脚本逆向为实体或重建通用 ECS。阶段一从三份 fixture 的 `config.specs`、稳定 ID 和槽位建立最小文档视图。legacy adapter 必须声明可编辑字段、权威数据位置、schema 版本与退出条件；旧项目未迁移时保持可玩，新旧格式不能同时写同一事实。

core 不得包含 `three-3d + blank + lookPreset` 专用初始化。引擎/能力包负责专用数据，领域模型不依赖 Electron、DOM 或某个 provider。

## 验收与拒绝条件

1. 同一作品经编辑、保存、候选失败、重启和回退，四指针与依赖映射均可解释、可核验，旧运行版可继续玩。
2. 删除或替换 Agent 执行上下文后，仍可从作品历史读取、比较、恢复和继续编辑；adapter 的续聊能力另行验收。
3. 构建或激活失败不移动对应成功指针；伪造 artifact 字节、缺依赖或过期 epoch 被拒绝。
4. 任一入口绕过命令写权威文档、将保存等同于发布、或以 transcript 作为唯一恢复来源，均不符合本 ADR。
