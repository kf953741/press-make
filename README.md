<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./brand/pressmake-lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./brand/pressmake-lockup-light.svg" />
    <img alt="Press Make" src="./brand/pressmake-lockup-dark.svg" width="340" />
  </picture>
</p>

<p align="center">
  <strong>Local-first desktop AI game studio</strong> for building, playtesting, and shipping <strong>Phaser 2D</strong>, <strong>Three.js 3D</strong>, and optional <strong>Godot 4</strong> games in one window — using your choice of AI tools.
</p>

<p align="center">
  <a href="#why-press-make">Why Press Make</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="#whats-inside-the-studio">What's inside</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md">简体中文</a>
</p>

![Your game plays now — a moonlit floating island and a caped game hero leaping toward a glowing star.](./docs/images/showcase-en.jpg)

*Direct on the stage · Automated playtesting · 2D, 3D & audio workshop · Publish & export*

## Why Press Make

- **Edit on the stage.** Pause any frame to circle what needs changing, pick objects from the live scene tree, or tune movement with live feel sliders.
- **Keep the last playable build.** AI edits build and run automated desktop and simulated phone checks in a separate copy first, so failed updates never overwrite your game.
- **Keep projects local and bring your own AI.** Projects stay on your computer, work across Phaser 2D, Three.js 3D, and optional Godot 4, and connect to Codex CLI, Claude Code, Antigravity (ACP) CLI, API keys, or local models.

## How it works

### Edit directly on the stage

The jump is too long? Pause the game, circle the ledge, and ask AI to move it closer — then try the jump again.

![A runner misses a circled ledge, then lands after the ledge moves closer.](./docs/images/edit-a-jump.png)

*Workflow illustration of pausing the stage, circling a ledge, and replaying the edit.*

### Keep a playable version

Press Make builds an AI edit in a separate copy and runs automated playtests in a desktop browser viewport and a simulated phone viewport with touch input. If a check fails, the last playable build stays on the stage while you fix the copy. Switch between two saved versions on the same stage from the same seed, or restore any saved version from history.

![The v1 rail stays live above a separate test track. The failed attempt loops back below, and the passing attempt joins the main rail at v2.](./docs/images/keep-a-build.png)

*Workflow illustration. Retry on the copy; only a passing edit becomes v2.*

## What's inside the studio

- **Creator Mode, Developer Mode, and phone testing.** Start in a quiet Creator Mode focused on playing, live feel tuning, assets, and sharing, or switch to Developer Mode (`⌘⇧D` / `Ctrl+Shift+D`) for code explorer, revision diffs, Plan Mode, and advanced export targets. Scan a QR code to playtest on a phone on the same network.
- **Engines and templates.** Phaser 2D and Three.js 3D work out of the box; Godot 4 is an optional engine plugin (off by default in **Settings → Plugins**, auto-enabled for existing Godot projects, and synced with local standard Godot 4.3+ / 4.7+). Remix one of **13 curated starter projects** (5 Phaser 2D, 5 Three.js 3D, and 3 Godot 4) or start from **3 blank templates**.
- **Built-in asset workshop.** Cut out images, repair pixel art, and preview sprite animations. Generate `.glb` models in the background with Voxa3D, Tripo, or Meshy, convert files with local Blender, and inspect models on a WebGL turntable. Make sound effects with the offline synth, use ElevenLabs for audio, or use Gemini TTS for voice. Keep a style bible for each game and reuse assets across projects.
- **Your own AI, your own machine.** Projects and version history live on your machine. Use your Codex CLI, Claude Code, or Antigravity (ACP) CLI login, bring a key for OpenAI, Anthropic, Gemini, DeepSeek, or OpenRouter, or connect a compatible local server like Ollama or LM Studio. A remote provider receives the prompts, project context, or media sent with its request. External agents can work through the built-in local MCP server with 16 tools.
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

## License

Licensed under the [Apache License, Version 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution details.
