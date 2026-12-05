> **历史交付记录｜自 2026-12-05 起归档**
>
> 本文保留原始计划、历史交付与验收证据；其中“定稿”“完成”“签发”等仅适用于记录中的版本，不再作为当前路线或新增实现的约束。当前有效架构与路线请看 [docs/ARCHITECTURE-MVP.md](ARCHITECTURE-MVP.md) 与 [docs/adr/README.md](adr/README.md)。

# Press Make — Stage 3 自我迭代路线图（M9 · M10 · M11）

> 在 Stage 2（M6 / M7 / M8，commit `17c3210`）完成持久化对话、CAS 代码级 Diff、纯 Node 素材工坊、单文件离线 HTML 导出与本地 stdio MCP Server 之后，基于对 **OhMyGame**、**OpenGame**、**Makko AI**、**Rosebud AI** 与 **Ludo.ai** 的进一步深度对比分析，制定 Stage 3 三大超越里程碑。

---

## 一、Stage 3 竞品差距分析与超越策略

| 维度 | 竞品亮点 | 竞品痛点 | Press Make Stage 3 超越方案 |
| :--- | :--- | :--- | :--- |
| **多题材开箱模板库** | OpenGame 内置多题材 2D/3D/9:16 模板一键 Remix | 原始 HTML 文件，无实时热调桥、无种子确定性试玩门禁、无 CAS 零冲突回退 | **M9**：新增 4 款精品零 Key 即玩模板（弹幕肉鸽、横版像素跑酷、9:16 竖屏算术门、3D 体素晶核防卫），全部接入 `PreviewBridge` 热调滑条、对象点选、双视口自动试玩门禁与单文件离线 HTML 导出 |
| **Skill 调度与画风一致性** | OhMyGame `$skill` 提及语法；Makko AI 画风锁死防跑偏；OpenGame 细分工程手册 | OhMyGame 强依赖守护进程与插件包；Makko AI 锁死窄题材、无源码掌控 | **M10**：新增 4 份硬核玩法工程 Skill + 创作流 `$skill` 自动补全提及引擎 + 项目本地自定义 `.pressmake/skills/` + **画风圣经（Art Style Bible）**（统一注入代码 Agent 与 AI 生图管线，全引擎画风零漂移） |
| **3D 资产工坊、视觉验收与试玩广告** | OhMyGame 3D 生成（依赖收费 API/外部工具）；OpenGame 9:16 试玩广告 | 无零成本内置 3D 资产生成与交互预览；版本历史缺少前后试玩截图可视化对照 | **M11**：纯 Node 零成本低模 `.glb` 3D 道具工坊（6 类游戏道具）+ 素材 Lightbox 交互式 Three.js 3D 轨道预览 + 「变更」页双版本 **试玩证据胶片（Playtest Filmstrip）** + 单文件 HTML **MRAID 试玩广告模式与 2MB/5MB 预算体检** + 15 工具 MCP 升级 |

---

## 二、Stage 3 里程碑规划（每版强制执行 GPT-6.2-Sol `max` 深度审计与直接修复闭环）

### M9 · 多题材精品可玩模板画廊（2D 肉鸽 · 像素跑酷 · 9:16 竖屏休闲 · 3D 体素防卫）
1. **统一模板目录契约（`STUDIO_TEMPLATE_CATALOG`）**：
   - 在 `@pressmake/studio-host` 扩展引擎目录，提供结构化多题材模板元数据（题材标签、16:9 / 9:16 方向、主题色板、核心玩法亮点、默认场景 ID 与一键二创 Prompt 配方），100% 向后兼容旧 API。
2. **新增 4 款零 Key 精品即玩游戏模板**（全部通过真实 Playwright 桌面 + 移动双视口试玩验收）：
   - `phaser-2d / neon-survivor`（**霓虹幸存者** · 16:9 俯视角弹幕肉鸽：自动瞄准双联光束、经验晶石磁吸、3 种敌兵、升级三选一、受击顿帧与震屏、实时调参）
   - `phaser-2d / pixel-dash`（**像素屋檐跑酷** · 16:9 横版平台跳跃：土狼时间、输入缓冲、二段跳、冲刺突进、月夜视差屋檐与灯笼连击、实时调参）
   - `phaser-2d / gate-rush`（**算术门军团** · 9:16 竖屏休闲 / 试玩广告就绪：左右滑控穿越 `+10` / `×2` 算术门倍增军团、齐射破障与终点 Boss 战、实时调参）
   - `three-3d / voxel-arena`（**体素晶核防卫** · 16:9 3D 动作防御：低多边形体素浮空要塞、晶核护盾、自动激光与超载突刺、波次升级与 3D 对象点选）
3. **工作台新建项目模板画廊与一键二创体验**：
   - 新建项目弹窗在「演示模板」模式下呈现按引擎筛选的可视化模板卡片画廊（含 16:9 / 9:16 标签、色板点与玩法简介）；
   - 打开 9:16 模板自动适配手机竖屏视口提示，并在创作流空状态提供按模板定制的一键二创 Prompt 胶囊。

### M10 · `$skill` 创作技能工坊与画风圣经（Art Style Bible）
1. **4 份专业游戏工艺 Skill 扩容**：
   - `roguelike-balance`（肉鸽成长曲线与波次节奏）
   - `platformer-3c`（平台跳跃 3C 手感与土狼时间/输入缓冲）
   - `playable-ad-9x16`（9:16 竖屏试玩广告首帧吸睛与 <5MB 体积规范）
   - `visual-juice-vfx`（顿帧、震屏、粒子与程序化音效同步反馈）
2. **`$skill` 提及引擎、输入框自动补全与项目自定义 Skill**：
   - 协议层纯函数 `parseSkillMentions`（忽略 `$5` / `a$b`，精确提取合法 Skill 列表），自动扫描内置 + 引擎 + 项目 `.pressmake/skills/<slug>/SKILL.md`（严防符号链接与超大文件）；
   - 输入框键入 `$` 弹出键盘可导航的 Skill 补全菜单（`↑/↓/Enter/Tab/Esc`），并在 Pi BYOK / Codex CLI / Claude Code 的 Plan 与 Execute 轮次中显式优先执行被提及的 Skill；
   - 支持在工作台浏览、新建和编辑项目级自定义 Skill。
3. **项目画风圣经（`artDirection` 视觉一致性锁）**：
   - 在 `design-constraints.json` 扩展结构化画风圣经配置（风格预设、主色调色板、构图/笔触指引、视觉禁用词），素材页提供可视化一键预设与色板编辑卡片；
   - **同时自动注入** AI 代码对话系统提示词与 AI 生图提示词增强器（`generateAndAdoptAsset` / `pressmake_generate_image`），彻底杜绝多轮创作中的美术风格漂移。

### M11 · 3D `.glb` 资产工坊、试玩证据视觉时间线与试玩广告分发升级
1. **纯 Node 低模 3D `.glb` 道具工坊 + Lightbox 交互式 3D 预览器**：
   - 在 `@pressmake/core` 实现零依赖 glTF 2.0 二进制几何生成器（支持 `crate` / `crystal` / `tree` / `spaceship` / `tower` / `coin` 6 类带顶点色/法线/材质的合规 `.glb` 道具），开放给素材页 UI、Agent 工具 `pressmake_generate_3d_prop` 与 MCP Server；
   - 素材页全面展示 `.glb` 3D 模型清单（面数/顶点/动画/包围盒/体检警告），Lightbox 内置零外网依赖 Three.js 轨道旋转 3D 检视器（拖拽旋转、缩放、线框切换、自动旋转）。
2. **「变更」页双版本试玩证据胶片（Playtest Evidence Filmstrip）**：
   - 复用每个 CAS 版本沉淀的真实桌面 + 移动双视口试玩截图，在「变更」Diff 页展示 `vA ↔ vB` 关键帧视觉对照胶片（含通过/失败断言徽章与点击放大），代码变化与画面变化一屏同看。
3. **试玩广告（Playable Ad）导出模式、体积预算体检与 15 工具 MCP**：
   - 单文件离线 HTML 导出支持可选 **MRAID / 试玩广告模式**（自动注入离线安全无害的 `mraid.open` / `FbPlayableAd.onCTAClick` CTA 钩子），返回原始体积与 gzip 估算体积并对照 2 MiB / 5 MiB 投放预算给出分级提示；
   - MCP Server 升级至 **15 项验证工具**（新增 `pressmake_list_skills` 与 `pressmake_generate_3d_prop`），同步更新 `README.md` 与 `README.zh-CN.md`。
