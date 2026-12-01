# Press Make

The jump is too long. Pause the game, circle the ledge, and ask AI to move it closer so you can try again. Press Make is a local-first desktop studio for making and playing your own games.

[Quick start](#quick-start) · [简体中文](./README.zh-CN.md)

![A runner misses a circled ledge, then lands after the ledge moves closer.](./docs/images/edit-a-jump.png)

*Workflow illustration of a stage edit and replay.*

## Keep a playable version

Press Make builds an AI edit in a separate copy and runs automated playtests in a desktop browser viewport and a simulated phone viewport with touch input. If a check fails, the last playable build stays on the stage while you fix the copy. Switch between two saved versions on the same stage from the same seed, or restore any saved version from history.

![The v1 rail stays live above a separate test track. The failed attempt loops back below, and the passing attempt joins the main rail at v2.](./docs/images/keep-a-build.png)

*Workflow illustration. Retry on the copy. A passing edit becomes v2.*

## What's inside the studio

- **Direct on the stage.** Pause and draw around what you want to change. Pick objects in the live scene tree or on the stage and tune movement or jump feel with live sliders. Use Plan Mode to review larger edits before they start, or scan a QR code to play on a phone on the same network.
- **Three engines.** Work in Phaser 2D, Three.js 3D, or Godot 4. Sync Godot projects with your local Godot editor (standard Godot 4.3+). Remix one of nine starter projects or start from a blank project.
- **Built-in asset workshop.** Cut out images, repair pixel art, and preview sprite animations. Generate `.glb` models with Tripo or Meshy, convert files with local Blender, and inspect models on a WebGL turntable. Make sound effects with the offline synth, use ElevenLabs for audio, or use Gemini TTS for voice. Keep a style bible for each game and reuse assets across projects.
- **Your own AI, your own machine.** Projects and version history live on your machine. Use your Codex CLI or Claude Code login, bring a key for OpenAI, Anthropic, Gemini, DeepSeek, or OpenRouter, or connect a compatible local server like Ollama or LM Studio. A remote provider receives the prompts, project context, or media sent with its request. External agents can work through the built-in local MCP server with 16 tools.
- **Publish and export.** Publish a web build to Cloudflare Pages, GitHub Pages, or S3/R2 and check the live deployment. Export an itch.io web ZIP, a desktop launcher that opens the web build in a local browser, a native Godot 4 desktop build with matching export templates, or clean project source. Record gameplay and export 30 fps trailers in the studio.

  Phaser and Three.js also export single-file offline HTML, WeChat and Douyin integration scaffolds, and nine playable-ad formats (MRAID 3.0, AppLovin, Unity Ads, Google Ads, Meta, TikTok/Pangle, Mintegral, Moloco, and Liftoff). Integration scaffolds are also available for Telegram and Discord. The optional multiplayer and saves SDK is off by default.

## Quick start

You’ll need **Node.js 22.19+** and **pnpm 10.x**. Playtests use a local Chromium-based browser.

```bash
git clone https://github.com/kf953741/press-make.git
cd press-make
pnpm install
pnpm build
pnpm --filter @pressmake/desktop start
```

Open a starter project and drag a tuning slider to feel the difference before connecting an AI key.

## External agents (MCP), CLI, and developer docs

In the app, open **Settings → External Agent (MCP)** to copy a client configuration.

<details>
<summary>CLI commands</summary>

```text
node cli/dist/index.js init <dir> [--name <title>] [--skeleton sunlit-cove]
node cli/dist/index.js status [dir]
node cli/dist/index.js build [dir]
node cli/dist/index.js playtest [dir] [--seed 42]
node cli/dist/index.js commit [dir] [--message <summary>]
node cli/dist/index.js tune [dir] <key=value>...
node cli/dist/index.js rollback [dir] <revision>
node cli/dist/index.js publish [dir] [revision] --target <target> [options]
node cli/dist/index.js mcp --workspace <dir>
```

Run `node cli/dist/index.js --help` for publish targets and their options.

</details>

<details>
<summary>16 local MCP tools</summary>

- **Project and skills** — `pressmake_project_info`, `pressmake_list_files`, `pressmake_read_file`, `pressmake_list_skills`
- **Editing and playtest** — `pressmake_write_and_verify`, `pressmake_playtest`, `pressmake_simulate_game`
- **History** — `pressmake_revision_history`, `pressmake_revision_diff`, `pressmake_rollback`
- **Assets** — `pressmake_check_pixel_art`, `pressmake_image_process`, `pressmake_generate_sfx`, `pressmake_generate_3d_prop`
- **Export** — `pressmake_export_zip`, `pressmake_export_html`

</details>

<details>
<summary>Workspace and testing</summary>

- `apps/` contains the Electron desktop app and workbench.
- `packages/` contains engine adapters, playtests, agent integrations, and shared studio services.
- `cli/` contains the CLI and local MCP server. `evals/` contains end-to-end checks.

To install Playwright Chromium for browser-backed tests and MCP playtests, run `pnpm --filter @pressmake/playtest exec playwright-core install chromium`.

```bash
pnpm build && pnpm typecheck && pnpm test
```

</details>

[Architecture](./docs/ARCHITECTURE-MVP.md) · [Release and signing](./docs/RELEASE-SIGNING.md) · [Contributing](./CONTRIBUTING.md)
