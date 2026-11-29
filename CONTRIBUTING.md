# Contributing to Press Make

Thank you for helping build Press Make! This guide explains the workspace layout, architectural invariants, and verification workflow.

## Development Setup

- **Node.js**: `>= 22.19.0` (built-in `node:sqlite` is required)
- **pnpm**: `10.x`

```bash
pnpm install
pnpm --filter @pressmake/playtest exec playwright-core install chromium
pnpm build
pnpm typecheck
pnpm test
```

MCP playtests, verified MCP edits, and browser-backed tests need a local Chromium browser. The install command above adds the Playwright-managed build.

## Architectural & Security Invariants

Please preserve these core invariants in every contribution:

1. **No Unverified Stage Overwrites**: Every mutation to a project's game files must execute in an isolated candidate workspace, pass engine build + dual-viewport playtest validation, and commit atomically through `TurnOrchestrator` + `LocalLedger` + `LocalCasStore`.
2. **Browser-Safe `@pressmake/protocol`**: Never import `node:*` modules inside `@pressmake/protocol`'s browser entry (`packages/protocol/src/*.ts` except `node-hash.ts`).
3. **Strict Electron Boundary**:
   - Keep `apps/desktop/src/main/index.ts` CSP locked down (`connect-src 'none'`, `object-src 'none'`, sandboxed preview iframes).
   - Every IPC handler in `apps/desktop/src/main/ipc.ts` must validate arguments with strict Zod schemas and enforce top-level `pressmake://workbench` sender checks.
   - Keep `@pressmake/studio-host/main` free of `esbuild` and `playwright-core` so packaged `app.asar` never ships unbundled build tooling.
4. **Vendor-Agnostic Providers & Secret Redaction**:
   - Never hardcode vendor-specific UI assumptions; register providers and capabilities through `packages/agent/src/provider-registry.ts` and `media-adapters.ts`.
   - Never log, persist in plaintext, or leak API keys or tokens into diagnostics, error cards, or session snapshots.
5. **Cross-Platform Path Safety (macOS + Windows + Linux)**:
   - Use POSIX-normalized relative paths (`assertSafeRelativePosixPath`), reject symlinks (`assertNoSymlinkPath`), and handle case-insensitive filesystems and UNC/network paths carefully.

## Verification Checklist Before Opening a PR

1. `pnpm build` — all workspace packages compile cleanly.
2. `pnpm typecheck` — zero TypeScript errors (`exactOptionalPropertyTypes` enabled).
3. `pnpm test` — all Vitest suites pass with zero regressions.
4. For Electron desktop/preload/IPC/workbench changes, also run:
   ```bash
   pnpm build
   pnpm --filter @pressmake/desktop pack:dir
   pnpm --filter @pressmake/desktop smoke:packaged
   ```
