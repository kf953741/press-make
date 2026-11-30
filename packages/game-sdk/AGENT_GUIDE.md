# @pressmake/game-sdk — AI Agent 1-Shot Integration Guide

Zero-dependency, browser-safe TypeScript SDK for Press Make games: real-time rooms, versioned cloud saves, leaderboards, entity interpolation, and deterministic multi-client testing.

## 1. Zero-Config Offline Default (Playable-Ad Safe)

```ts
import { createGameSdk, isGameSdkError } from "@pressmake/game-sdk";

// Default mode is "offline": ZERO fetch/WebSocket calls, safe in-memory fallback when localStorage is blocked.
const sdk = createGameSdk({ gameId: "sunlit-cove", playerName: "Captain" });
await sdk.connect();

// Optimistic versioned save (64 KiB JSON cap, 32 keys max)
const current = await sdk.saves.get<{ coins: number }>("progress");
const next = await sdk.saves.set(
  "progress",
  { coins: (current?.value.coins ?? 0) + 10 },
  { expectedVersion: current?.version ?? 0 },
);

// Leaderboard ("best" monotonic ranking by default)
await sdk.leaderboards.submitScore("daily", 1250);
const top = await sdk.leaderboards.getTopScores("daily", { limit: 10 });
```

## 2. Real-Time Dev Rooms (Loopback Broker) or Remote Backend

Enable **Local multiplayer and cloud saves** in Studio settings to use the local broker in the
current Desktop preview. Electron authenticates that preview's requests in Main.

```ts
import { createGameSdk, getPreviewGameServicesConfig } from "@pressmake/game-sdk";

const preview = getPreviewGameServicesConfig();
const devSdk = preview
  ? createGameSdk({ mode: "loopback-ws", gameId: "sunlit-cove", wsUrl: preview.wsUrl })
  : createGameSdk({ gameId: "sunlit-cove" });
await devSdk.connect();
const room = await devSdk.rooms.create({ maxPlayers: 4 });
const off = devSdk.rooms.onMessage((msg) => {
  if (msg.type === "pos") smoother.push(msg.payload as { x: number; y: number; timestampMs: number });
});
await devSdk.rooms.send("pos", { x: 120, y: 80, timestampMs: Date.now() });

// Production HTTPS/WSS backend (rejects non-HTTPS unless allowLoopback: true):
const prodSdk = createGameSdk({
  mode: "remote",
  gameId: "sunlit-cove",
  baseUrl: "https://api.example.com",
  token: bearerToken,
});
```

## 3. Multiplayer Interpolation & Deterministic Testing

```ts
import { Smoother } from "@pressmake/game-sdk/multiplayer";
import { simulateRoom } from "@pressmake/game-sdk/testing";

const smoother = new Smoother({ mode: "interpolate", interpolationDelayMs: 100, snapDistance: 200 });
smoother.push({ x: 0, y: 0, angle: 0, timestampMs: 1000 });
smoother.push({ x: 100, y: 50, angle: Math.PI / 2, timestampMs: 1100 });
const pose = smoother.sample(1150);

// Headless deterministic multi-client test:
const sim = await simulateRoom({ clientCount: 2, latencyMs: 40, seed: 42 });
await sim.clients[0]!.rooms.send("ping", { step: 1 });
await sim.clock.advance(40);
await sim.dispose();
```

## 4. Stable Error Handling

Always check errors with `isGameSdkError(err, code)`:
- `conflict`: optimistic save `expectedVersion` mismatch -> re-read and merge.
- `quota_exceeded`: save exceeds 64 KiB UTF-8 JSON or 32 keys.
- `rate_limited`: slow down leaderboard submissions.
- `unauthorized` / `not_connected` / `connection_closed` / `timeout` / `offline`.
