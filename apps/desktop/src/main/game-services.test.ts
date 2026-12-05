import { request } from "node:http";
import { chmod, lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GameServicesBroker } from "./game-services.js";

const tempDirs: string[] = [];
const activeBrokers: GameServicesBroker[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-game-services-"));
  tempDirs.push(dir);
  return dir;
}

interface WsClientHelper {
  ws: WebSocket;
  events: Array<{ event: string; payload: unknown }>;
  rpc<T = unknown>(op: string, payload?: Record<string, unknown>): Promise<T>;
  waitForEvent(eventName: string, predicate?: (payload: unknown) => boolean): Promise<unknown>;
  close(): Promise<void>;
}

async function openWsClient(url: string): Promise<WsClientHelper> {
  const ws = new WebSocket(url);
  const events: Array<{ event: string; payload: unknown }> = [];
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const eventWaiters: Array<{
    eventName: string;
    predicate?: (payload: unknown) => boolean;
    resolve: (payload: unknown) => void;
  }> = [];
  let seq = 0;

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
    ws.addEventListener("close", (ev) => reject(new Error(`WebSocket closed early: ${ev.code}`)), {
      once: true,
    });
  });

  ws.addEventListener("message", (ev) => {
    const parsed = JSON.parse(String(ev.data)) as {
      kind: string;
      id?: string;
      ok?: boolean;
      data?: unknown;
      error?: { code?: string; message?: string };
      event?: string;
      payload?: unknown;
    };
    if (parsed.kind === "res" && parsed.id) {
      const waiter = pending.get(parsed.id);
      if (!waiter) return;
      pending.delete(parsed.id);
      if (parsed.ok) {
        waiter.resolve(parsed.data);
      } else {
        const err = new Error(parsed.error?.message || "RPC failed") as Error & { code?: string };
        err.code = parsed.error?.code ?? "unknown";
        waiter.reject(err);
      }
      return;
    }
    if (parsed.kind === "event" && parsed.event) {
      events.push({ event: parsed.event, payload: parsed.payload });
      for (let i = eventWaiters.length - 1; i >= 0; i--) {
        const w = eventWaiters[i]!;
        if (w.eventName === parsed.event && (!w.predicate || w.predicate(parsed.payload))) {
          eventWaiters.splice(i, 1);
          w.resolve(parsed.payload);
        }
      }
    }
  });

  return {
    ws,
    events,
    rpc<T = unknown>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
      const id = `c_${++seq}`;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: (v) => resolve(v as T), reject });
        ws.send(JSON.stringify({ kind: "req", id, op, payload }));
      });
    },
    waitForEvent(eventName: string, predicate?: (payload: unknown) => boolean): Promise<unknown> {
      const existing = events.find(
        (e) => e.event === eventName && (!predicate || predicate(e.payload)),
      );
      if (existing) return Promise.resolve(existing.payload);
      return new Promise((resolve) => {
        eventWaiters.push({
          eventName,
          ...(predicate ? { predicate } : {}),
          resolve,
        });
      });
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close(1000, "test done");
      });
    },
  };
}

afterEach(async () => {
  for (const broker of activeBrokers.splice(0)) {
    await broker.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("GameServicesBroker (zero-dep RFC 6455 WS + SQLite)", () => {
  it("rejects revoked generations after an HTTP upload body completes", async () => {
    const broker = new GameServicesBroker();
    activeBrokers.push(broker);
    await broker.start();
    const grant = broker.grantProjectAccess("game", "session");
    const body = JSON.stringify({ value: { score: 42 } });
    const pending = request(`${grant.baseUrl}/v1/saves/stale`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${grant.token}`, Expect: "100-continue", "Content-Length": Buffer.byteLength(body) },
    });
    const response = new Promise<number>((resolve, reject) => {
      pending.on("error", reject);
      pending.on("response", (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        pending.once("continue", resolve);
        pending.once("error", reject);
        pending.flushHeaders();
      });
      // Send half the body, wait for the server to start reading, then rotate the grant.
      pending.write(body.slice(0, 9));
      await fetch(`${grant.baseUrl}/health`);
      const rotated = broker.grantProjectAccess("game", "session", { token: grant.token });
      expect(rotated.grantGeneration).toBeGreaterThan(grant.grantGeneration);
      pending.end(body.slice(9));
      expect(await response).toBe(401);
      expect(await (await fetch(`${grant.baseUrl}/v1/saves`, {
        headers: { Authorization: `Bearer ${rotated.token}` },
      })).json()).toEqual({ keys: [] });
    } finally {
      pending.destroy();
    }
  });

  it("keeps saves and rooms scoped to each workspace copy of a portable project", async () => {
    const broker = new GameServicesBroker();
    activeBrokers.push(broker);
    await broker.start();
    const first = broker.grantProjectAccess("same-portable-id", "sess-a", { projectScope: "workspace-a" });
    const second = broker.grantProjectAccess("same-portable-id", "sess-b", { projectScope: "workspace-b" });
    const a = await openWsClient(`${first.wsUrl}?token=${first.token}`);
    const b = await openWsClient(`${second.wsUrl}?token=${second.token}`);
    await a.rpc("save_set", { key: "slot", value: 7 });
    expect(await b.rpc("save_get", { key: "slot" })).toEqual({ record: null });
    const room = await a.rpc<{ code: string }>("create_room");
    await expect(b.rpc("join_room", { code: room.code })).rejects.toThrow(/Room not found/);
    await a.close();
    await b.close();
  });

  it.skipIf(process.platform === "win32")("requires a private directory and regular SQLite database and sidecars", async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const root = await makeTempDir();
      const storageDir = await makeTempDir();
      const outside = path.join(root, "unrelated");
      await writeFile(outside, "untouched");
      await symlink(outside, path.join(storageDir, `game-services.sqlite${suffix}`));
      const broker = new GameServicesBroker({ storageDir });
      activeBrokers.push(broker);
      await expect(broker.start()).rejects.toThrow(/unsafe.*sqlite/i);
      expect(broker.address).toBeNull();
    }
    const storageDir = await makeTempDir();
    await chmod(storageDir, 0o755);
    const broker = new GameServicesBroker({ storageDir });
    activeBrokers.push(broker);
    await broker.start();
    expect((await lstat(storageDir)).mode & 0o777).toBe(0o700);
  });

  it("supports real multi-client rooms, broadcast, optimistic save 409 conflict, leaderboard ranking, and auth enforcement", async () => {
    const storageDir = await makeTempDir();
    const broker = new GameServicesBroker({
      storageDir,
      leaderboardRateLimitPerWindow: 3,
      leaderboardRateWindowMs: 60_000,
    });
    activeBrokers.push(broker);

    const addr = await broker.start();
    expect(addr.host).toBe("127.0.0.1");
    expect(addr.port).toBeGreaterThan(0);

    const grant = broker.grantProjectAccess("proj-sunlit", "sess-1");

    // 1. Unauthorized token rejected on both WebSocket upgrade and HTTP
    await expect(
      openWsClient(`${grant.wsUrl}?token=wrong-token-000000000000&playerId=intruder`),
    ).rejects.toThrow();

    const unauthRes = await fetch(`${grant.baseUrl}/v1/saves`, {
      headers: { Authorization: "Bearer wrong-token-000000000000" },
    });
    expect(unauthRes.status).toBe(401);

    // 2. Connect two real Node built-in WebSocket clients
    const alice = await openWsClient(
      `${grant.wsUrl}?token=${encodeURIComponent(grant.token)}&playerId=alice&playerName=Alice`,
    );
    const bob = await openWsClient(
      `${grant.wsUrl}?token=${encodeURIComponent(grant.token)}&playerId=bob&playerName=Bob`,
    );

    const createdRoom = await alice.rpc<{ roomId: string; code: string; players: Array<{ id: string }> }>(
      "create_room",
      { maxPlayers: 4 },
    );
    expect(createdRoom.players.map((p) => p.id)).toEqual(["alice"]);

    const aliceStatePromise = alice.waitForEvent(
      "room_state",
      (p) => (p as { players?: unknown[] }).players?.length === 2,
    );
    const joinedRoom = await bob.rpc<{ roomId: string; players: Array<{ id: string }> }>("join_room", {
      code: createdRoom.code,
    });
    expect(joinedRoom.roomId).toBe(createdRoom.roomId);
    expect(joinedRoom.players.map((p) => p.id)).toEqual(["alice", "bob"]);
    await aliceStatePromise;

    // Broadcast message from Alice -> received by Bob
    const bobMsgPromise = bob.waitForEvent("room_message");
    await alice.rpc("room_msg", {
      roomId: createdRoom.roomId,
      type: "pos",
      payload: { x: 42, y: 99 },
    });
    const delivered = (await bobMsgPromise) as { fromPlayerId: string; type: string; payload: unknown };
    expect(delivered.fromPlayerId).toBe("alice");
    expect(delivered.type).toBe("pos");
    expect(delivered.payload).toEqual({ x: 42, y: 99 });

    // 3. Optimistic cloud saves (WS + HTTP 409 conflict + 64 KiB cap)
    const v1 = await alice.rpc<{ record: { version: number; value: { coins: number } } }>("save_set", {
      key: "hero",
      value: { coins: 10 },
      expectedVersion: 0,
    });
    expect(v1.record.version).toBe(1);

    await expect(
      bob.rpc("save_set", { key: "hero", value: { coins: 20 }, expectedVersion: 0 }),
    ).rejects.toMatchObject({ code: "conflict" });

    const conflictHttp = await fetch(`${grant.baseUrl}/v1/saves/hero`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${grant.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ value: { coins: 999 }, expectedVersion: 0 }),
    });
    expect(conflictHttp.status).toBe(409);

    await expect(
      alice.rpc("save_set", { key: "huge", value: { data: "a".repeat(70_000) } }),
    ).rejects.toMatchObject({ code: "quota_exceeded" });

    // 4. Server-owned leaderboard ranking + monotonic best + rate limit
    await alice.rpc("lb_submit", { boardId: "daily", score: 250, mode: "best" });
    await alice.rpc("lb_submit", { boardId: "daily", score: 100, mode: "best" }); // ignored lower score
    await bob.rpc("lb_submit", { boardId: "daily", score: 400, mode: "best" });

    const top = await alice.rpc<{ entries: Array<{ playerId: string; score: number; rank: number }> }>(
      "lb_top",
      { boardId: "daily", limit: 10 },
    );
    expect(top.entries.map((e) => [e.rank, e.playerId, e.score])).toEqual([
      [1, "bob", 400],
      [2, "alice", 250],
    ]);

    // Exceed rate limit (3 per window for Alice: already did 2, 3rd succeeds, 4th fails)
    await alice.rpc("lb_submit", { boardId: "daily", score: 500, mode: "best" });
    await expect(
      alice.rpc("lb_submit", { boardId: "daily", score: 600, mode: "best" }),
    ).rejects.toMatchObject({ code: "rate_limited" });

    // 5. Revoking project access forcibly closes live WS clients
    const bobClosed = new Promise<number>((resolve) => {
      bob.ws.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });
    const aliceClosed = new Promise<number>((resolve) => {
      alice.ws.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });
    broker.revokeProjectAccess("sess-1");
    expect(await bobClosed).toBe(4001);
    expect(await aliceClosed).toBe(4001);

    await broker.stop();

    // 6. Verify SQLite persistence across broker restart
    const restarted = new GameServicesBroker({ storageDir });
    activeBrokers.push(restarted);
    await restarted.start();
    const grant2 = restarted.grantProjectAccess("proj-sunlit", "sess-2");
    const persistedRes = await fetch(`${grant2.baseUrl}/v1/saves/hero`, {
      headers: { Authorization: `Bearer ${grant2.token}` },
    });
    expect(persistedRes.status).toBe(200);
    const persistedJson = (await persistedRes.json()) as { record: { version: number; value: { coins: number } } };
    expect(persistedJson.record.version).toBe(1);
    expect(persistedJson.record.value).toEqual({ coins: 10 });
  });

  it("returns exact rank for 101st+ leaderboard players, validates DELETE expectedVersion strictly, and handles duplicate playerId WS sockets", async () => {
    const broker = new GameServicesBroker({
      leaderboardRateLimitPerWindow: 200,
      leaderboardRateWindowMs: 60_000,
    });
    activeBrokers.push(broker);
    await broker.start();
    const grant = broker.grantProjectAccess("proj-audit", "sess-audit");

    // 1. Submit 105 distinct players with descending scores; 101st-105th must NOT return HTTP 500
    for (let i = 1; i <= 105; i++) {
      const score = 1000 - i;
      const res = await fetch(`${grant.baseUrl}/v1/leaderboards/global/scores`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grant.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          playerId: `p_${String(i).padStart(3, "0")}`,
          playerName: `Player ${i}`,
          score,
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { entry: { rank: number; playerId: string; score: number } };
      expect(json.entry.rank).toBe(i);
    }

    const wsCheck = await openWsClient(
      `${grant.wsUrl}?token=${encodeURIComponent(grant.token)}&playerId=p_105&playerName=Player105`,
    );
    const player105 = await wsCheck.rpc<{ entry: { rank: number; score: number } | null }>("lb_player", {
      boardId: "global",
      playerId: "p_105",
    });
    expect(player105.entry?.rank).toBe(105);
    expect(player105.entry?.score).toBe(895);
    await wsCheck.close();

    // 2. DELETE ?expectedVersion=abc / empty / 0 / -1 / 1.5 must return HTTP 400 (not 409)
    const putRes = await fetch(`${grant.baseUrl}/v1/saves/slot1`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${grant.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ value: { stage: 1 }, expectedVersion: 0 }),
    });
    expect(putRes.status).toBe(200);

    for (const badEv of ["abc", "", "0", "-1", "1.5"]) {
      const badDel = await fetch(
        `${grant.baseUrl}/v1/saves/slot1?expectedVersion=${encodeURIComponent(badEv)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${grant.token}` } },
      );
      expect(badDel.status).toBe(400);
    }

    const goodDel = await fetch(`${grant.baseUrl}/v1/saves/slot1?expectedVersion=1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${grant.token}` },
    });
    expect(goodDel.status).toBe(200);
    expect(await goodDel.json()).toEqual({ deleted: true });

    // 3. Duplicate playerId WS connections in the same room replace cleanly without corrupting players[]
    const alice1 = await openWsClient(
      `${grant.wsUrl}?token=${encodeURIComponent(grant.token)}&playerId=alice&playerName=Alice1`,
    );
    const bob = await openWsClient(
      `${grant.wsUrl}?token=${encodeURIComponent(grant.token)}&playerId=bob&playerName=Bob`,
    );
    const room = await alice1.rpc<{ roomId: string; code: string }>("create_room", { maxPlayers: 2 });
    await bob.rpc("join_room", { code: room.code });

    const alice2 = await openWsClient(
      `${grant.wsUrl}?token=${encodeURIComponent(grant.token)}&playerId=alice&playerName=Alice2`,
    );
    const rejoined = await alice2.rpc<{ hostId: string; players: Array<{ id: string; isHost: boolean }> }>(
      "join_room",
      { roomId: room.roomId },
    );
    expect(rejoined.hostId).toBe("alice");
    expect(rejoined.players.map((p) => p.id)).toEqual(["alice", "bob"]);

    // Disconnecting stale alice1 must NOT remove alice or corrupt players[]
    await alice1.close();
    const bobMsgPromise = bob.waitForEvent("room_message");
    await alice2.rpc("room_msg", { roomId: room.roomId, type: "ping", payload: { ok: true } });
    const received = (await bobMsgPromise) as { fromPlayerId: string; type: string };
    expect(received.fromPlayerId).toBe("alice");
    expect(received.type).toBe("ping");

    // Disconnecting active alice2 cleanly transfers host to bob
    const hostTransferPromise = bob.waitForEvent(
      "room_state",
      (p) => (p as { hostId?: string }).hostId === "bob",
    );
    await alice2.close();
    const transferred = (await hostTransferPromise) as { hostId: string; players: Array<{ id: string; isHost: boolean }> };
    expect(transferred.players).toHaveLength(1);
    expect(transferred.players[0]?.id).toBe("bob");
    expect(transferred.players[0]?.isHost).toBe(true);
    await bob.close();
  });

  it("coalesces concurrent GameServicesBroker.start() calls onto a single bound server", async () => {
    const broker = new GameServicesBroker();
    try {
      const [info1, info2, info3] = await Promise.all([
        broker.start(),
        broker.start(),
        broker.start(),
      ]);
      expect(info1.port).toBeGreaterThan(0);
      expect(info2).toEqual(info1);
      expect(info3).toEqual(info1);
    } finally {
      await broker.stop();
    }
  });

  it("drains a pending broker start on stop and serializes a restart against database shutdown", async () => {
    const broker = new GameServicesBroker();
    try {
      const firstStart = broker.start();
      await broker.stop();
      const first = await firstStart;
      expect(broker.address).toBeNull();
      await expect(fetch(first.baseUrl)).rejects.toThrow();

      await broker.start();
      const stopping = broker.stop();
      const restarting = broker.start();
      await stopping;
      const active = await restarting;
      const grant = broker.grantProjectAccess("game", "session");
      const response = await fetch(active.baseUrl + "/v1/saves", {
        headers: { Authorization: "Bearer " + grant.token },
      });
      expect(response.status).toBe(200);
    } finally {
      await broker.stop();
    }
  });
});
