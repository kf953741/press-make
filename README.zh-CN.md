<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./brand/pressmake-lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./brand/pressmake-lockup-light.svg" />
    <img alt="Press Make" src="./brand/pressmake-lockup-dark.svg" width="340" />
  </picture>
</p>

<p align="center">
  <strong>本地优先的桌面 AI 游戏工作室</strong>——在同一个窗口里，用你自己的 AI 创作、自动试玩并发布 <strong>Phaser 2D</strong>、<strong>Three.js 3D</strong> 与可选的 <strong>Godot 4</strong> 游戏。
</p>

<p align="center">
  <a href="#为什么选择-press-make">核心优势</a> &nbsp;·&nbsp;
  <a href="#如何工作">工作方式</a> &nbsp;·&nbsp;
  <a href="#工作室里有什么">功能一览</a> &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a> &nbsp;·&nbsp;
  <a href="./README.md">English</a>
</p>

![你的游戏，即刻开玩——月光浮空灯塔岛下，披风小主角从发光石台跃向星光。](./docs/images/showcase-zh.jpg)

*舞台直改 · 自动试玩保护 · 2D / 3D / 音频工坊 · 发布与导出*

## 为什么选择 Press Make

- **在舞台上圈选修改。** 暂停任意画面圈出想改的地方、点场景树选对象，或边玩边拖滑条调整手感。
- **检查失败时保留上一版。** AI 改动先在独立副本构建并跑桌面与模拟手机自动试玩，没通过不会覆盖当前舞台。
- **项目留在本机，AI 自己选。** 文件保存在自己电脑上，内置 Phaser 2D 与 Three.js 3D（按需启用 Godot 4 插件），可接 Codex CLI、Claude Code、Antigravity（ACP）CLI、自有密钥或本地模型。

## 如何工作

### 直接在画面上圈着改

跳不到对面的平台？暂停游戏，在画面上圈出那块平台，让 AI 把它挪近一点，然后再跳一次。

![角色没能跳上圈出的平台；平台移近后，角色落在了上面。](./docs/images/edit-a-jump.png)

*暂停画面、圈选目标并重玩验证的工作流示意。*

### 手上始终有一版能玩

Press Make 先在独立副本里构建 AI 的改动，再用浏览器自动试玩桌面视口和带模拟触控的手机视口。检查失败时，舞台会保留上一个可玩版本，你可以在副本里接着修。想比较手感，可以在同一舞台用相同的随机种子切换两个已保存版本，也可以从历史记录恢复任意已保存版本。

![上方是可玩的 v1，下方是独立测试的副本。失败的尝试在下方重试，通过后汇入上方的 v2。](./docs/images/keep-a-build.png)

*工作流示意。在副本里重试，通过试玩的改动才会成为 v2。*

## 工作室里有什么

- **创作者 / 开发者双模式与手机试玩。** 默认进入简洁的创作者模式，专注试玩、手感滑条、素材与分享；按 `⌘⇧D` / `Ctrl+Shift+D` 可随时切换开发者模式，打开代码浏览、版本差异、规划模式与专业投放渠道。支持同一局域网里的手机扫码试玩。
- **引擎与起步模板。** Phaser 2D 与 Three.js 3D 开箱即用；Godot 4 已调整为默认关闭的可选引擎插件（可在 **设置 → 插件** 按需开启，打开已有 Godot 项目时自动呈现，支持与本机标准版 Godot 4.3+ / 4.7+ 双向同步）。内置 **6 款官方旗舰模板**（Three.js 3D 4 款、Phaser 2D 2 款；开启 Godot 4 插件后额外提供 3 款 Godot 4 模板）与 **3 个空白模板**。
- **内置素材工坊。** 抠图、修像素图、预览精灵动画。用 Voxa3D、Tripo 或 Meshy 后台异步生成 `.glb` 模型，用本机 Blender 转换文件，或在 WebGL 转台上查看模型。用离线合成器做音效，用 ElevenLabs 生成音频，或用 Gemini TTS 配音。每个项目都能保存美术风格指南，素材也可以跨项目复用。
- **用自己的 AI，项目存在本机。** 项目文件和版本历史保存在你的电脑上。可以沿用 Codex CLI、Claude Code 或 Antigravity（ACP）CLI 的登录，也可以接入 OpenAI、Anthropic、Gemini、DeepSeek、OpenRouter 的密钥，或连接 Ollama、LM Studio 等兼容的本地服务。使用远程服务时，随请求发送的提示词、项目上下文或素材会交给该服务处理。外部 Agent 可以通过内置的本地 MCP 服务使用 16 项工具。
- **发布与导出。** 可以将网页构建发布到 Cloudflare Pages、GitHub Pages 或 S3/R2，并检查上线结果。可以导出 itch.io 网页 ZIP、在本地浏览器运行网页构建的桌面启动器、使用匹配导出模板的 Godot 4 原生桌面构建，或干净的项目源码。也可以录制游戏画面，在工作室里导出 30 fps 预告片。

  Phaser 和 Three.js 还支持导出离线单文件 HTML、微信和抖音接入脚手架，以及九种试玩广告格式（MRAID 3.0、AppLovin、Unity Ads、Google Ads、Meta、TikTok/Pangle、Mintegral、Moloco、Liftoff）。也提供 Telegram 和 Discord 接入脚手架。联机与存档 SDK 默认关闭，可按项目启用。

## 快速开始

需要 **Node.js 22.19+** 和 **pnpm 10.x**。自动试玩使用本机的 Chromium 系浏览器。

```bash
git clone https://github.com/kf953741/press-make.git
cd press-make
pnpm install
pnpm build
pnpm --filter @pressmake/desktop start
```

先打开一个起步项目，拖一拖手感滑条。接入 AI 密钥之前，就能边玩边试。

## 外部 Agent（MCP）、CLI 与开发文档

在应用的 **设置 → 外部 Agent (MCP)** 中复制客户端配置。

<details>
<summary>CLI 命令</summary>

```text
node cli/dist/index.js init <dir> [--name <title>] [--skeleton pixel-dash]
node cli/dist/index.js status [dir]
node cli/dist/index.js build [dir]
node cli/dist/index.js playtest [dir] [--seed 42]
node cli/dist/index.js commit [dir] [--message <summary>]
node cli/dist/index.js tune [dir] <key=value>...
node cli/dist/index.js rollback [dir] <revision>
node cli/dist/index.js publish [dir] [revision] --target <target> [options]
node cli/dist/index.js mcp --workspace <dir>
```

运行 `node cli/dist/index.js --help` 查看发布目标和对应参数。

</details>

<details>
<summary>16 项本地 MCP 工具</summary>

- **项目与技能** · `pressmake_project_info`、`pressmake_list_files`、`pressmake_read_file`、`pressmake_list_skills`
- **编辑与试玩** · `pressmake_write_and_verify`、`pressmake_playtest`、`pressmake_simulate_game`
- **版本历史** · `pressmake_revision_history`、`pressmake_revision_diff`、`pressmake_rollback`
- **素材** · `pressmake_check_pixel_art`、`pressmake_image_process`、`pressmake_generate_sfx`、`pressmake_generate_3d_prop`
- **导出** · `pressmake_export_zip`、`pressmake_export_html`

</details>

<details>
<summary>仓库结构与测试</summary>

- `apps/` 包含 Electron 桌面应用和工作台。
- `packages/` 包含引擎适配、自动试玩、AI 接入和工作室共用服务。
- `cli/` 包含命令行工具和本地 MCP 服务。`evals/` 包含端到端检查。

运行 `pnpm --filter @pressmake/playtest exec playwright-core install chromium`，为需要浏览器的测试和 MCP 自动试玩安装 Playwright Chromium。

```bash
pnpm build && pnpm typecheck && pnpm test
```

</details>

[架构设计](./docs/ARCHITECTURE-MVP.md) · [签名与发布](./docs/RELEASE-SIGNING.md) · [参与贡献](./CONTRIBUTING.md)

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源，版权与归属信息见 [NOTICE](./NOTICE)。
