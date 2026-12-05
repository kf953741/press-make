import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GAME_SDK_MAX_SAVE_BYTES,
  type GameSdkErrorCode,
  GAME_SDK_MAX_SAVE_KEYS,
  LoopbackWsGameSdkAdapter,
  OfflineGameSdkAdapter,
  RemoteGameSdkAdapter,
  createGameSdk,
  isGameSdkError,
  type RoomMessage,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from "./index.js";
import { Smoother, lerpAngle, wrapAngle } from "./multiplayer.js";
import { simulateRoom } from "./testing.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  readonly url: string;
  private readonly openListeners = new Set<() => void>();
  private readonly messageListeners = new Set<(event: WebSocketMessageEventLike) => void>();
  private readonly errorListeners = new Set<(event: unknown) => void>();
  private readonly closeListeners = new Set<(event: WebSocketCloseEventLike) => void>();

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    const ev: WebSocketCloseEventLike = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
    for (const fn of [...this.closeListeners]) fn(ev);
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of [...this.openListeners]) fn();
  }

  emitJson(payload: unknown): void {
    const data = JSON.stringify(payload);
    for (const fn of [...this.messageListeners]) fn({ data });
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === "open") this.openListeners.add(listener as () => void);
    if (type === "message") this.messageListeners.add(listener as (e: WebSocketMessageEventLike) => void);
    if (type === "error") this.errorListeners.add(listener as (e: unknown) => void);
    if (type === "close") this.closeListeners.add(listener as (e: WebSocketCloseEventLike) => void);
  }

  removeEventListener(type: "open", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  removeEventListener(type: "error", listener: (event: unknown) => void): void;
  removeEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  removeEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === "open") this.openListeners.delete(listener as () => void);
    if (type === "message") this.messageListeners.delete(listener as (e: WebSocketMessageEventLike) => void);
    if (type === "error") this.errorListeners.delete(listener as (e: unknown) => void);
    if (type === "close") this.closeListeners.delete(listener as (e: WebSocketCloseEventLike) => void);
  }
}

async function expectGameSdkError(promise: Promise<unknown>, code: GameSdkErrorCode): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(isGameSdkError(err, code)).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("@pressmake/game-sdk OfflineGameSdkAdapter", () => {
  it("defaults to zero-fetch offline mode and safely falls back to memory when localStorage throws", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: localStorage disabled in playable ad iframe");
      },
    });

    try {
      const adapter = new OfflineGameSdkAdapter({ gameId: "playable-demo", playerName: "Hero" });
      expect(adapter.storageBackend).toBe("memory");
      await adapter.connect();

      const saved = await adapter.saves.set("slot1", { level: 3, coins: 42 }, { expectedVersion: 0 });
      expect(saved.version).toBe(1);
      const loaded = await adapter.saves.get<{ level: number; coins: number }>("slot1");
      expect(loaded?.value).toEqual({ level: 3, coins: 42 });

      const room = await adapter.rooms.create({ maxPlayers: 2 });
      const received: RoomMessage[] = [];
      adapter.rooms.onMessage((msg) => received.push(msg));
      await adapter.rooms.send("emote", { kind: "wave" });
      expect(received).toHaveLength(1);
      expect(received[0]!.roomId).toBe(room.roomId);

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "localStorage", originalDescriptor);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });

  it("enforces optimistic save version conflicts, 64 KiB payload cap, and 32-key cap", async () => {
    const sdk = createGameSdk({ gameId: "save-rules", preferMemoryStorage: true });
    await sdk.connect();

    const v1 = await sdk.saves.set("profile", { hp: 100 }, { expectedVersion: 0 });
    expect(v1.version).toBe(1);

    await expectGameSdkError(
      sdk.saves.set("profile", { hp: 90 }, { expectedVersion: 0 }),
      "conflict",
    );

    const v2 = await sdk.saves.set("profile", { hp: 85 }, { expectedVersion: 1 });
    expect(v2.version).toBe(2);

    await expectGameSdkError(
      sdk.saves.delete("profile", { expectedVersion: 1 }),
      "conflict",
    );
    expect(await sdk.saves.delete("profile", { expectedVersion: 2 })).toBe(true);

    // 64 KiB JSON cap
    const oversized = "x".repeat(GAME_SDK_MAX_SAVE_BYTES);
    await expectGameSdkError(sdk.saves.set("too-big", { blob: oversized }), "quota_exceeded");

    // 32-key cap
    for (let i = 0; i < GAME_SDK_MAX_SAVE_KEYS; i++) {
      await sdk.saves.set(`k_${i}`, i);
    }
    await expectGameSdkError(sdk.saves.set("k_overflow", 999), "quota_exceeded");
  });

  it("ranks leaderboards with monotonic best, latest, and increment modes", async () => {
    const sdk = createGameSdk({ gameId: "lb-demo", playerId: "p1", playerName: "A", preferMemoryStorage: true });
    await sdk.connect();

    const first = await sdk.leaderboards.submitScore("arcade", 500);
    expect(first.score).toBe(500);
    expect(first.rank).toBe(1);

    // Lower score does not overwrite "best"
    const kept = await sdk.leaderboards.submitScore("arcade", 200, { mode: "best" });
    expect(kept.score).toBe(500);

    const inc = await sdk.leaderboards.submitScore("arcade", 150, { mode: "increment" });
    expect(inc.score).toBe(650);

    const latest = await sdk.leaderboards.submitScore("arcade", 100, { mode: "latest" });
    expect(latest.score).toBe(100);

    await expectGameSdkError(sdk.leaderboards.submitScore("arcade", Number.NaN), "invalid_option");
  });
});

describe("@pressmake/game-sdk/multiplayer Smoother", () => {
  it("interpolates positions and wraps angles across -PI/+PI along shortest arc", () => {
    const smoother = new Smoother({ mode: "interpolate", interpolationDelayMs: 100, snapDistance: 500 });
    smoother.push({ x: 0, y: 0, angle: Math.PI - 0.1, timestampMs: 1000 });
    smoother.push({ x: 100, y: 200, angle: -Math.PI + 0.1, timestampMs: 1200 });

    const mid = smoother.sample(1200); // renderTime = 1100 (midpoint t=0.5)
    expect(mid).not.toBeNull();
    expect(mid!.x).toBeCloseTo(50, 5);
    expect(mid!.y).toBeCloseTo(100, 5);
    expect(Math.abs(wrapAngle(mid!.angle! - Math.PI))).toBeLessThan(1e-5);
    expect(lerpAngle(Math.PI - 0.2, -Math.PI + 0.2, 0.5)).toBeCloseTo(Math.PI, 5);
  });

  it("snaps immediately when jump exceeds snapDistance and supports damped mode", () => {
    const interp = new Smoother({ mode: "interpolate", interpolationDelayMs: 50, snapDistance: 100 });
    interp.push({ x: 0, y: 0, timestampMs: 1000 });
    interp.push({ x: 300, y: 0, timestampMs: 1100 });
    const snapped = interp.sample(1150);
    expect(snapped?.x).toBe(300);
    expect(snapped?.snapped).toBe(true);

    const damped = new Smoother({ mode: "damped", halfLifeMs: 100, snapDistance: 500 });
    damped.push({ x: 0, y: 0, timestampMs: 1000 });
    damped.push({ x: 100, y: 0, timestampMs: 1000 });
    const afterOneHalfLife = damped.sample(1100);
    expect(afterOneHalfLife?.x).toBeCloseTo(50, 4);
  });
});

describe("@pressmake/game-sdk/testing simulateRoom", () => {
  it("delivers messages deterministically across virtual latency and seeded packet drops", async () => {
    const sim = await simulateRoom({
      players: ["Host", "Guest"],
      latencyMs: 50,
      seed: 99,
    });
    expect(sim.room?.players).toHaveLength(2);

    const guestInbox: RoomMessage[] = [];
    sim.clients[1]!.rooms.onMessage((msg) => guestInbox.push(msg));

    await sim.clients[0]!.rooms.send("move", { x: 12, y: 34 });
    expect(guestInbox).toHaveLength(0);

    await sim.clock.advance(49);
    expect(guestInbox).toHaveLength(0);

    await sim.clock.advance(1);
    expect(guestInbox).toHaveLength(1);
    expect(guestInbox[0]!.payload).toEqual({ x: 12, y: 34 });

    await sim.clients[1]!.leaderboards.submitScore("coop", 900);
    const top = await sim.clients[0]!.leaderboards.getTopScores("coop");
    expect(top[0]?.score).toBe(900);

    await sim.dispose();
  });
});

describe("LoopbackWsGameSdkAdapter & RemoteGameSdkAdapter security and framing", () => {
  it("enforces ws://127.0.0.1:<port> strictly and speaks JSON WS RPC + push events", async () => {
    expect(
      () =>
        new LoopbackWsGameSdkAdapter({
          wsUrl: "ws://example.com:8080/ws",
          token: "tok",
          gameId: "g1",
        }),
    ).toThrow(/127\.0\.0\.1/);

    expect(
      () =>
        new LoopbackWsGameSdkAdapter({
          wsUrl: "wss://127.0.0.1:8080/ws",
          token: "tok",
          gameId: "g1",
        }),
    ).toThrow(/ws:\/\//);

    let mockWs!: MockWebSocket;
    const adapter = new LoopbackWsGameSdkAdapter({
      wsUrl: "ws://127.0.0.1:45123/ws",
      token: "secret-tok",
      gameId: "arena",
      playerId: "p1",
      wsFactory: (url) => {
        mockWs = new MockWebSocket(url);
        queueMicrotask(() => mockWs.emitOpen());
        return mockWs;
      },
    });
    await adapter.connect();
    expect(mockWs.url).toContain("token=secret-tok");

    const createPromise = adapter.rooms.create({ maxPlayers: 4 });
    const req = JSON.parse(mockWs.sent[0]!) as { id: string; op: string; payload: { maxPlayers: number } };
    expect(req.op).toBe("create_room");
    expect(req.payload.maxPlayers).toBe(4);
    mockWs.emitJson({
      kind: "res",
      id: req.id,
      ok: true,
      data: {
        roomId: "r1",
        code: "ABC123",
        hostId: "p1",
        maxPlayers: 4,
        createdAt: 1,
        updatedAt: 1,
        players: [{ id: "p1", name: "Player", isHost: true, joinedAt: 1 }],
      },
    });
    const room = await createPromise;
    expect(room.code).toBe("ABC123");

    const pushed: RoomMessage[] = [];
    adapter.rooms.onMessage((m) => pushed.push(m));
    mockWs.emitJson({
      kind: "event",
      event: "room_message",
      payload: {
        id: "m1",
        roomId: "r1",
        fromPlayerId: "p2",
        type: "chat",
        payload: { text: "hi" },
        seq: 1,
        sentAt: 2,
      },
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.payload).toEqual({ text: "hi" });

    await adapter.disconnect();
  });

  it("enforces HTTPS-only on RemoteGameSdkAdapter unless allowLoopback is set and maps HTTP errors", async () => {
    expect(
      () =>
        new RemoteGameSdkAdapter({
          baseUrl: "http://api.example.com",
          token: "bearer-123",
          gameId: "g1",
        }),
    ).toThrow(/https:\/\//);

    expect(
      () =>
        new RemoteGameSdkAdapter({
          baseUrl: "http://127.0.0.1:9000",
          token: "bearer-123",
          gameId: "g1",
        }),
    ).toThrow(/https:\/\//);

    const calls: Array<{ url: string; auth: string | null; redirect: string | undefined }> = [];
    const remote = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: "bearer-123",
      gameId: "g1",
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ url, auth: headers.get("Authorization"), redirect: init?.redirect });
        if (url.includes("/saves/conflict")) {
          return new Response(
            JSON.stringify({ error: { code: "conflict", message: "Version mismatch" } }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            record: { key: "k1", value: { ok: true }, version: 1, updatedAt: 10, byteLength: 11 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const rec = await remote.saves.set("k1", { ok: true }, { expectedVersion: 0 });
    expect(rec.version).toBe(1);
    expect(calls[0]?.auth).toBe("Bearer bearer-123");
    expect(calls[0]?.redirect).toBe("manual");

    await expectGameSdkError(
      remote.saves.set("conflict", { ok: false }, { expectedVersion: 0 }),
      "conflict",
    );

    const loopbackRemote = new RemoteGameSdkAdapter({
      baseUrl: "http://127.0.0.1:9000",
      token: "dev-tok",
      gameId: "g1",
      allowLoopback: true,
    });
    expect(loopbackRemote.mode).toBe("remote");
  });

  it("redacts token from HTTP/WS errors and causes, blocks opaqueredirect, and gates _connected on WS auth success", async () => {
    const secretToken = "pm_super_secret_bearer_token_42";

    // 1. HTTP body and cause token redaction
    const leakyBodyAdapter = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: secretToken,
      gameId: "g1",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "unauthorized",
              message: `Rejected token ${secretToken}`,
              details: { echoed: secretToken },
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
    });
    const bodyErr = await leakyBodyAdapter.saves.listKeys().then(() => null, (e: unknown) => e as Error & { details?: unknown });
    expect(isGameSdkError(bodyErr, "unauthorized")).toBe(true);
    expect(bodyErr?.message).toContain("[REDACTED]");
    expect(bodyErr?.message).not.toContain(secretToken);
    expect(JSON.stringify(bodyErr?.details)).not.toContain(secretToken);

    const leakyCauseAdapter = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: secretToken,
      gameId: "g1",
      fetchImpl: async () => {
        throw new Error(`Fetch failed with Authorization: Bearer ${secretToken}`);
      },
    });
    const causeErr = await leakyCauseAdapter.saves.listKeys().then(() => null, (e: unknown) => e as Error & { cause?: Error });
    expect(isGameSdkError(causeErr, "offline")).toBe(true);
    expect(causeErr?.message).not.toContain(secretToken);
    expect(causeErr?.cause?.message).toContain("[REDACTED]");
    expect(causeErr?.cause?.message).not.toContain(secretToken);

    // 2. Block both browser opaqueredirect (status 0) and Node 3xx redirects
    const opaqueRedirectAdapter = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: secretToken,
      gameId: "g1",
      fetchImpl: async () => ({ type: "opaqueredirect", status: 0, ok: false, text: async () => "" }) as unknown as Response,
    });
    await expectGameSdkError(opaqueRedirectAdapter.saves.listKeys(), "invalid_option");

    const nodeRedirectAdapter = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: secretToken,
      gameId: "g1",
      fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "https://evil.invalid" } }),
    });
    await expectGameSdkError(nodeRedirectAdapter.saves.listKeys(), "invalid_option");

    // 3. WS _connected only becomes true AFTER auth succeeds; rejected auth closes ws and redacts token
    let ws1!: MockWebSocket;
    let ws1Closed = false;
    const wsAdapter = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: secretToken,
      gameId: "g1",
      wsFactory: (url) => {
        ws1 = new MockWebSocket(url);
        const origClose = ws1.close.bind(ws1);
        ws1.close = (code?: number, reason?: string) => {
          ws1Closed = true;
          origClose(code, reason);
        };
        queueMicrotask(() => ws1.emitOpen());
        return ws1;
      },
    });

    const createFail = wsAdapter.rooms.create({ maxPlayers: 2 });
    await Promise.resolve();
    await Promise.resolve();
    // Socket is open and auth is in flight, so connected MUST still be false!
    expect(wsAdapter.connected).toBe(false);
    const authReq = JSON.parse(ws1.sent[0]!) as { id: string; op: string };
    expect(authReq.op).toBe("auth");
    ws1.emitJson({
      kind: "res",
      id: authReq.id,
      ok: false,
      error: { code: "unauthorized", message: `Bad WS token ${secretToken}` },
    });

    const wsAuthErr = await createFail.then(() => null, (e: unknown) => e as Error);
    expect(isGameSdkError(wsAuthErr, "unauthorized")).toBe(true);
    expect(wsAuthErr?.message).toContain("[REDACTED]");
    expect(wsAuthErr?.message).not.toContain(secretToken);
    expect(ws1Closed).toBe(true);
    expect(wsAdapter.connected).toBe(false);
  });

  it("coalesces concurrent LoopbackWsGameSdkAdapter connect() calls and cancels cleanly if disconnect() races handshake", async () => {
    const sockets: MockWebSocket[] = [];
    const adapter = new LoopbackWsGameSdkAdapter({
      wsUrl: "ws://127.0.0.1:43210/ws",
      token: "session-token-race-test",
      gameId: "g1",
      wsFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const p1 = adapter.connect();
    const p2 = adapter.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]!.emitOpen();
    await Promise.all([p1, p2]);
    expect(adapter.connected).toBe(true);
    await adapter.disconnect();
    expect(adapter.connected).toBe(false);

    // Disconnect during handshake settles immediately with "cancelled" and ignores late open
    const p3 = adapter.connect();
    expect(sockets).toHaveLength(2);
    await adapter.disconnect();
    await expectGameSdkError(p3, "cancelled");
    sockets[1]!.emitOpen();
    expect(adapter.connected).toBe(false);

    const beforeDisconnect = expectGameSdkError(adapter.connect(), "cancelled");
    const coalesced = expectGameSdkError(adapter.connect(), "cancelled");
    sockets[2]!.emitOpen();
    await adapter.disconnect();
    await Promise.all([beforeDisconnect, coalesced]);
  });

  it("cancels a remote handshake even without a close event and keeps auth on its original socket", async () => {
    const sockets: MockWebSocket[] = [];
    const adapter = new RemoteGameSdkAdapter({
      baseUrl: "https://games.pressmake.example",
      token: "fixture-token",
      gameId: "g1",
      timeoutMs: 1_000,
      wsFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    try {
      const cancelledBeforeOpen = expectGameSdkError(adapter.rooms.create(), "cancelled");
      vi.spyOn(sockets[0]!, "close").mockImplementation(() => {});
      await adapter.disconnect();
      await cancelledBeforeOpen;

      const staleRequest = expectGameSdkError(adapter.rooms.create(), "cancelled");
      sockets[1]!.emitOpen();
      const disconnect = adapter.disconnect();
      const ongoing = adapter.rooms.create();
      const connect = adapter.connect();
      const joined = adapter.rooms.join({ roomId: "room" });
      const completed = Promise.all([ongoing, connect, joined]);
      void completed.catch(() => {});
      expect(adapter.connected).toBe(false);
      expect(sockets).toHaveLength(3);
      const current = sockets[2]!;
      current.emitOpen();
      await disconnect;
      await staleRequest;
      expect(sockets[1]!.sent).toEqual([]);
      expect(current.sent).toHaveLength(1);
      const auth = JSON.parse(current.sent[0]!);
      expect(auth.op).toBe("auth");
      current.emitJson({ kind: "res", id: auth.id, ok: true });

      await vi.waitFor(() => expect(current.sent).toHaveLength(3));
      for (const raw of current.sent.slice(1)) {
        const { id, op } = JSON.parse(raw);
        expect(["create_room", "join_room"]).toContain(op);
        current.emitJson({ kind: "res", id, ok: true, data: { roomId: "room" } });
      }
      await completed;
      expect(adapter.connected).toBe(true);
    } finally {
      await adapter.disconnect();
    }
  });
});
