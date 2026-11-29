# Press Make

[简体中文](./README.zh-CN.md)

**Press Make** is a local-first, zero-cloud-compute, multi-engine AI game studio for **Phaser 2D**, **Three.js 3D**, and **Godot 4**.

Every change—whether authored by an AI agent, live parameter slider, asset import, pixel-art repair, or direct CodeMirror 6 edit—runs inside an isolated candidate workspace, passes deterministic build and **dual-viewport real-input automated playtesting** (desktop 16:9 + mobile 9:16), and commits as an immutable content-addressed (CAS) revision backed by SQLite WAL. Rolling back to any previous verified version takes milliseconds and never corrupts your playable stage.

## Why Press Make

- **Zero-Cloud Local-First Architecture**: Runs 100% on your machine with strict Electron CSP, sandboxed preview frames, encrypted per-provider Keychain/DPAPI secret storage, and zero telemetry or cloud lock-in.
- **Immutable CAS Revisions & Instant Rollback**: Every verified version seals its source snapshot, built artifact, session history, and playtest evidence into `.pressmake/cas` + SQLite WAL. Inspect file-level unified diffs across any two revisions and roll back cleanly at any time.
- **Dual-Viewport Playtest Gate**: Rejects broken builds, uncaught runtime exceptions, unresponsive controls, or broken restarts *before* touching the live stage—and surfaces Chinese/structured diagnostic summaries with screenshots and one-click targeted AI repair from the failed candidate snapshot.
- **Native Multi-Engine Support**:
  - **Phaser 2D** (built-in, instant offline builds)
  - **Three.js 3D** (built-in, `.glb` inspection & optional local Blender `.blend` → `.glb` conversion)
  - **Godot 4** (reuses local Godot 4.3+ + lightweight ~17 MB single-threaded Web export template)
- **Open, Capability-Driven AI Provider Registry**:
  - Local CLI engines: **Codex CLI** and **Claude Code CLI** (reuses your existing local login; Press Make never reads or copies CLI credentials)
  - BYOK API providers: **OpenAI**, **Anthropic**, **Google Gemini**, **OpenRouter**, **DeepSeek**, plus any **Custom OpenAI/Gemini/Anthropic-compatible gateway** (including keyless local `http://127.0.0.1` servers such as Ollama / vLLM / LM Studio / Kokoro)
  - Capability-based default routing for LLM, Image Generation, and Speech/TTS, with independent per-provider key storage
- **All-in-One Creator Workbench**:
  - Persistent chat history across restarts & rollbacks, context compaction, image/screenshot attachments, Plan Mode with structured questionnaires, and global + per-project custom AI instructions
  - Built-in CodeMirror 6 code editor, live tuning sliders, pinned design guardrails, live stage telemetry & console error drawer, fullscreen playtest, LAN QR-code mobile testing, stage cover capture & WebM clip recording
  - Pure-Node zero-dependency Asset Workshop: visual background removal, trim, resize, sprite-sheet slicing, pixel-art grid repair & quality inspection, sprite-sheet frame animation player, and a 0-cost procedural 16-bit PCM WAV SFX/BGM synthesizer
- **Distribution & External Agent Interoperability**:
  - One-click verified **itch.io HTML5 ZIP**, **single-file offline `.html`** (double-clickable with embedded assets), and **clean source ZIP** exports
  - Built-in **local stdio MCP Server** (`pressmake mcp`) so external tools like Claude Code, Codex, or Cursor can inspect, edit, playtest, roll back, process sprites, synthesize audio, and export Press Make projects through the same safety gates

## Repository Architecture

```text
packages/
  protocol/           # Browser-safe Zod schemas, error diagnostics, hashing & contracts
  core/               # CAS store, SQLite WAL ledger, TurnOrchestrator, sandbox, pure-Node media workshop
  engines/
    phaser-2d/        # Phaser 2D engine adapter, templates & skills
    three-3d/         # Three.js 3D engine adapter, templates & skills
    godot-4/          # Godot 4 engine adapter, headless check & Web export template manager
  playtest/           # Dual-viewport real-input Playwright/Electron playtest kernel & runner
  agent/              # Provider registry, media adapters, Pi BYOK / Codex / Claude Code sessions & host tools
  studio-host/        # Authoritative StudioHost RPCs, CAS diffing, ZIP & single-file HTML exporters
apps/
  workbench/          # Renderer UI (CodeMirror 6, live stage, tuning, assets workshop, diff viewer)
  desktop/            # Electron shell (Main, Preload, UtilityProcess Worker, IPC security & packaging)
cli/                  # `pressmake` CLI & zero-dependency stdio MCP server (`pressmake mcp`)
evals/                # Stage 1 reliability gates & compound multi-turn soak tests
```

## Quick Start (Development)

### Prerequisites

- **Node.js** `>= 22.19.0` (uses built-in `node:sqlite`)
- **pnpm** `10.x` (`corepack enable`)

### Install, Build, Typecheck & Test

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### Run the Desktop App Locally

```bash
pnpm --filter @pressmake/desktop start
```

### Package & Run Installed Smoke Verification

```bash
pnpm build
pnpm --filter @pressmake/desktop pack:dir
pnpm --filter @pressmake/desktop smoke:packaged
```

### Connect External AI Agents via Local MCP Server

After building the workspace (`pnpm build`), you can expose any local Press Make project over stdio MCP:

```bash
node cli/dist/index.js mcp --workspace '/path/to/your Press Make project'
```

MCP playtests and tools that commit verified edits need a local Chromium browser. This command installs the Playwright-managed build.

```bash
pnpm --filter @pressmake/playtest exec playwright-core install chromium
```

In the desktop app, open **Settings → 外部 Agent (MCP)** to copy `claude mcp add`, `codex mcp add`, or generic `mcp.json` configurations. The packaged app requires a separate Press Make CLI. Build this repository with Node.js 22.19+ and point the MCP client at `node` with the absolute path to `cli/dist/index.js`, or use `pressmake` if it is already available on your PATH.

#### Local Studio MCP Tools (`pressmake mcp`)

| Category | Tools |
| :--- | :--- |
| **Project & Files** | `pressmake_project_info`, `pressmake_list_files`, `pressmake_read_file` |
| **Verified Edits & QA** | `pressmake_write_and_verify` (build + dual-viewport playtest gate), `pressmake_playtest` |
| **CAS Versioning** | `pressmake_revision_history`, `pressmake_revision_diff`, `pressmake_rollback` |
| **Asset Workshop** | `pressmake_check_pixel_art`, `pressmake_image_process` (`bg_remove`/`trim`/`crop`/`resize`/`grid_split`/`fix_pixel_art`), `pressmake_generate_sfx` (10 presets) |
| **Export (`.pressmake/exports/`)** | `pressmake_export_zip` (itch.io HTML5 ZIP), `pressmake_export_html` (single-file offline `.html`) |

### CLI Commands

```bash
node cli/dist/index.js init <dir> [--name <title>] [--skeleton sunlit-cove]
node cli/dist/index.js status [dir]
node cli/dist/index.js build [dir]
node cli/dist/index.js playtest [dir] [--seed 42]
node cli/dist/index.js commit [dir] [--message <summary>]
node cli/dist/index.js tune [dir] <key=value>...
node cli/dist/index.js rollback [dir] <targetRevision>
node cli/dist/index.js publish [dir] [revision] [--domain pmplay.gg]
node cli/dist/index.js mcp --workspace '<project directory>'
```

## Documentation & Contributing

- Architecture Overview: [docs/ARCHITECTURE-MVP.md](./docs/ARCHITECTURE-MVP.md)
- Stage 2 Roadmap (M6–M8): [docs/STAGE-2-ROADMAP.md](./docs/STAGE-2-ROADMAP.md)
- Release & Signing Guide: [docs/RELEASE-SIGNING.md](./docs/RELEASE-SIGNING.md)
- Contribution Guide: [CONTRIBUTING.md](./CONTRIBUTING.md)
