import { PressMakeGameSdkError } from "./errors.js";
import {
  GAME_SDK_MAX_SAVE_BYTES,
  GAME_SDK_MAX_SAVE_KEYS,
  type CloudSaveRecord,
  type CloudSaveStore,
  type CloudSaveWriteOptions,
  type CreateRoomOptions,
  type GameSdkClient,
  type JoinRoomOptions,
  type JsonObject,
  type JsonValue,
  type LeaderboardClient,
  type LeaderboardEntry,
  type LeaderboardQueryOptions,
  type LeaderboardSubmitOptions,
  type RoomClient,
  type RoomMessage,
  type RoomPlayer,
  type RoomState,
  type SendRoomMessageOptions,
} from "./types.js";
import {
  cloneJson,
  serializeAndValidateSaveValue,
  validateExpectedVersion,
  validateIdentifier,
  validateLeaderboardLimit,
  validateMaxPlayers,
  validateMessageType,
  validatePlayerName,
  validateSaveKey,
  validateScore,
} from "./validation.js";

export interface SimulateRoomOptions {
  clientCount?: number;
  players?: readonly string[];
  gameId?: string;
  maxPlayers?: number;
  latencyMs?: number;
  jitterMs?: number;
  dropRate?: number;
  seed?: number;
  startTimeMs?: number;
  autoJoin?: boolean;
}

export interface SimulatedTranscriptEntry {
  message: RoomMessage<JsonValue>;
  toPlayerId: string;
  deliverAtMs: number;
  dropped: boolean;
}

export interface SimulatedClock {
  now(): number;
  advance(ms: number): Promise<void>;
  flush(): Promise<void>;
}

export interface SimulatedRoomHarness {
  readonly clients: readonly GameSdkClient[];
  readonly room: RoomState | null;
  readonly clock: SimulatedClock;
  readonly transcript: readonly SimulatedTranscriptEntry[];
  dispose(): Promise<void>;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ScheduledDelivery {
  deliverAtMs: number;
  order: number;
  run: () => void;
}

interface HubRoom {
  state: RoomState;
  seq: number;
}

interface HubSaveEntry {
  value: JsonValue;
  version: number;
  updatedAt: number;
  byteLength: number;
}

interface HubLeaderboardRow {
  playerId: string;
  playerName: string;
  score: number;
  updatedAt: number;
  metadata?: JsonObject;
}

class SimulatedHub {
  nowMs: number;
  private readonly rng: () => number;
  private readonly latencyMs: number;
  private readonly jitterMs: number;
  private readonly dropRate: number;
  private nextOrder = 0;
  private nextId = 0;
  private readonly queue: ScheduledDelivery[] = [];
  readonly transcript: SimulatedTranscriptEntry[] = [];

  readonly rooms = new Map<string, HubRoom>();
  readonly saves = new Map<string, HubSaveEntry>();
  readonly leaderboards = new Map<string, Map<string, HubLeaderboardRow>>();
  readonly messageSinks = new Map<string, Set<(msg: RoomMessage<JsonValue>) => void>>();
  readonly stateSinks = new Map<string, Set<(state: RoomState | null) => void>>();
  readonly playerRooms = new Map<string, string>();

  constructor(opts: {
    startTimeMs: number;
    seed: number;
    latencyMs: number;
    jitterMs: number;
    dropRate: number;
  }) {
    this.nowMs = opts.startTimeMs;
    this.rng = createMulberry32(opts.seed);
    this.latencyMs = opts.latencyMs;
    this.jitterMs = opts.jitterMs;
    this.dropRate = opts.dropRate;
  }

  nextToken(prefix: string): string {
    return `${prefix}_${++this.nextId}`;
  }

  nextRoomCode(): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let out = "";
    for (let i = 0; i < 6; i++) {
      out += alphabet[Math.floor(this.rng() * alphabet.length)]!;
    }
    return out;
  }

  cloneRoom(state: RoomState): RoomState {
    return {
      ...state,
      players: state.players.map((p) => ({
        ...p,
        ...(p.metadata !== undefined ? { metadata: cloneJson(p.metadata) } : {}),
      })),
      ...(state.metadata !== undefined ? { metadata: cloneJson(state.metadata) } : {}),
    };
  }

  broadcastRoomState(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const snap = this.cloneRoom(room.state);
    for (const player of room.state.players) {
      const sinks = this.stateSinks.get(player.id);
      if (!sinks) continue;
      for (const listener of [...sinks]) {
        listener(this.cloneRoom(snap));
      }
    }
  }

  scheduleMessage(message: RoomMessage<JsonValue>, toPlayerId: string): void {
    const dropped = this.dropRate > 0 && this.rng() < this.dropRate;
    const jitter = this.jitterMs > 0 ? Math.round((this.rng() * 2 - 1) * this.jitterMs) : 0;
    const delay = Math.max(0, this.latencyMs + jitter);
    const deliverAtMs = this.nowMs + delay;

    this.transcript.push({
      message: { ...message, payload: cloneJson(message.payload) },
      toPlayerId,
      deliverAtMs,
      dropped,
    });

    if (dropped) return;

    const deliver = () => {
      const sinks = this.messageSinks.get(toPlayerId);
      if (!sinks) return;
      const cloned: RoomMessage<JsonValue> = {
        ...message,
        payload: cloneJson(message.payload),
      };
      for (const listener of [...sinks]) {
        listener(cloned);
      }
    };

    if (delay === 0) {
      deliver();
      return;
    }

    this.queue.push({ deliverAtMs, order: ++this.nextOrder, run: deliver });
    this.queue.sort((a, b) => (a.deliverAtMs - b.deliverAtMs) || (a.order - b.order));
  }

  drainUpTo(targetMs: number): void {
    this.nowMs = Math.max(this.nowMs, targetMs);
    while (this.queue.length > 0 && this.queue[0]!.deliverAtMs <= this.nowMs) {
      const next = this.queue.shift()!;
      next.run();
    }
  }

  flushAll(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.nowMs = Math.max(this.nowMs, next.deliverAtMs);
      next.run();
    }
  }

  rankBoard(boardId: string): LeaderboardEntry[] {
    const board = this.leaderboards.get(boardId);
    if (!board) return [];
    const sorted = [...board.values()].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      return a.playerId.localeCompare(b.playerId);
    });
    return sorted.map((row, idx) => ({
      rank: idx + 1,
      playerId: row.playerId,
      playerName: row.playerName,
      score: row.score,
      updatedAt: row.updatedAt,
      ...(row.metadata !== undefined ? { metadata: cloneJson(row.metadata) } : {}),
    }));
  }
}

function createSimulatedClient(
  hub: SimulatedHub,
  gameId: string,
  playerId: string,
  playerName: string,
): GameSdkClient {
  let connected = true;
  const msgListeners = new Set<(msg: RoomMessage<JsonValue>) => void>();
  const stateListeners = new Set<(state: RoomState | null) => void>();
  hub.messageSinks.set(playerId, msgListeners);
  hub.stateSinks.set(playerId, stateListeners);

  const ensureConnected = () => {
    if (!connected) {
      throw new PressMakeGameSdkError("not_connected", "Simulated client is disconnected");
    }
  };

  const rooms: RoomClient = {
    get currentRoom(): RoomState | null {
      const roomId = hub.playerRooms.get(playerId);
      if (!roomId) return null;
      const room = hub.rooms.get(roomId);
      return room ? hub.cloneRoom(room.state) : null;
    },
    get localPlayerId(): string {
      return playerId;
    },
    async create(opts?: CreateRoomOptions): Promise<RoomState> {
      ensureConnected();
      const maxPlayers = validateMaxPlayers(opts?.maxPlayers);
      const roomId = hub.nextToken("room");
      const now = hub.nowMs;
      const player: RoomPlayer = {
        id: playerId,
        name: validatePlayerName(opts?.playerName, playerName),
        isHost: true,
        joinedAt: now,
      };
      const state: RoomState = {
        roomId,
        code: hub.nextRoomCode(),
        hostId: playerId,
        maxPlayers,
        createdAt: now,
        updatedAt: now,
        players: [player],
        ...(opts?.metadata !== undefined ? { metadata: cloneJson(opts.metadata) } : {}),
      };
      hub.rooms.set(roomId, { state, seq: 0 });
      hub.playerRooms.set(playerId, roomId);
      hub.broadcastRoomState(roomId);
      return hub.cloneRoom(state);
    },
    async join(opts: JoinRoomOptions): Promise<RoomState> {
      ensureConnected();
      let target: HubRoom | undefined;
      if (opts.roomId) {
        target = hub.rooms.get(opts.roomId);
      } else if (opts.code) {
        const needle = opts.code.trim().toUpperCase();
        for (const candidate of hub.rooms.values()) {
          if (candidate.state.code === needle) {
            target = candidate;
            break;
          }
        }
      }
      if (!target) {
        throw new PressMakeGameSdkError("invalid_option", "Room not found");
      }
      if (target.state.players.some((p) => p.id === playerId)) {
        return hub.cloneRoom(target.state);
      }
      if (target.state.players.length >= target.state.maxPlayers) {
        throw new PressMakeGameSdkError("room_limit", "Room is full");
      }
      target.state.players.push({
        id: playerId,
        name: validatePlayerName(opts.playerName, playerName),
        isHost: false,
        joinedAt: hub.nowMs,
        ...(opts.metadata !== undefined ? { metadata: cloneJson(opts.metadata) } : {}),
      });
      target.state.updatedAt = hub.nowMs;
      hub.playerRooms.set(playerId, target.state.roomId);
      hub.broadcastRoomState(target.state.roomId);
      return hub.cloneRoom(target.state);
    },
    async leave(): Promise<void> {
      const roomId = hub.playerRooms.get(playerId);
      if (!roomId) return;
      hub.playerRooms.delete(playerId);
      const room = hub.rooms.get(roomId);
      for (const listener of [...stateListeners]) {
        listener(null);
      }
      if (!room) return;
      room.state.players = room.state.players.filter((p) => p.id !== playerId);
      if (room.state.players.length === 0) {
        hub.rooms.delete(roomId);
        return;
      }
      if (room.state.hostId === playerId) {
        room.state.hostId = room.state.players[0]!.id;
        room.state.players[0]!.isHost = true;
      }
      room.state.updatedAt = hub.nowMs;
      hub.broadcastRoomState(roomId);
    },
    async send<T extends JsonValue = JsonValue>(
      type: string,
      payload: T,
      opts?: SendRoomMessageOptions,
    ): Promise<RoomMessage<T>> {
      ensureConnected();
      const roomId = hub.playerRooms.get(playerId);
      if (!roomId) {
        throw new PressMakeGameSdkError("not_connected", "Not in a room");
      }
      const room = hub.rooms.get(roomId);
      if (!room) {
        throw new PressMakeGameSdkError("not_connected", "Room no longer exists");
      }
      const safeType = validateMessageType(type);
      const message: RoomMessage<T> = {
        id: hub.nextToken("msg"),
        roomId,
        fromPlayerId: playerId,
        type: safeType,
        payload: cloneJson(payload),
        seq: ++room.seq,
        sentAt: hub.nowMs,
        ...(opts?.toPlayerId !== undefined ? { toPlayerId: opts.toPlayerId } : {}),
      };

      const targets = opts?.toPlayerId
        ? room.state.players.filter((p) => p.id === opts.toPlayerId)
        : room.state.players;
      for (const recipient of targets) {
        hub.scheduleMessage(message as RoomMessage<JsonValue>, recipient.id);
      }
      return message;
    },
    onMessage<T extends JsonValue = JsonValue>(
      listener: (message: RoomMessage<T>) => void,
    ): () => void {
      const wrapped = (msg: RoomMessage<JsonValue>) => listener(msg as RoomMessage<T>);
      msgListeners.add(wrapped);
      return () => {
        msgListeners.delete(wrapped);
      };
    },
    onStateChange(listener: (state: RoomState | null) => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };

  const saves: CloudSaveStore = {
    async get<T extends JsonValue = JsonValue>(key: string): Promise<CloudSaveRecord<T> | null> {
      ensureConnected();
      const safeKey = validateSaveKey(key);
      const entry = hub.saves.get(safeKey);
      if (!entry) return null;
      return {
        key: safeKey,
        value: cloneJson(entry.value) as T,
        version: entry.version,
        updatedAt: entry.updatedAt,
        byteLength: entry.byteLength,
      };
    },
    async set<T extends JsonValue = JsonValue>(
      key: string,
      value: T,
      opts?: CloudSaveWriteOptions,
    ): Promise<CloudSaveRecord<T>> {
      ensureConnected();
      const safeKey = validateSaveKey(key);
      const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
      const { parsed, byteLength } = serializeAndValidateSaveValue(value, GAME_SDK_MAX_SAVE_BYTES);
      const existing = hub.saves.get(safeKey);
      const actualVersion = existing?.version ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
        throw new PressMakeGameSdkError(
          "conflict",
          `Save conflict on key "${safeKey}": expected ${expectedVersion}, actual ${actualVersion}`,
          { details: { key: safeKey, expectedVersion, actualVersion } },
        );
      }
      if (!existing && hub.saves.size >= GAME_SDK_MAX_SAVE_KEYS) {
        throw new PressMakeGameSdkError("quota_exceeded", "Save key quota exceeded");
      }
      const next: HubSaveEntry = {
        value: parsed,
        version: actualVersion + 1,
        updatedAt: hub.nowMs,
        byteLength,
      };
      hub.saves.set(safeKey, next);
      return {
        key: safeKey,
        value: cloneJson(next.value) as T,
        version: next.version,
        updatedAt: next.updatedAt,
        byteLength: next.byteLength,
      };
    },
    async delete(key: string, opts?: CloudSaveWriteOptions): Promise<boolean> {
      ensureConnected();
      const safeKey = validateSaveKey(key);
      const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
      const existing = hub.saves.get(safeKey);
      const actualVersion = existing?.version ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
        throw new PressMakeGameSdkError("conflict", `Delete conflict on key "${safeKey}"`);
      }
      return hub.saves.delete(safeKey);
    },
    async listKeys(): Promise<string[]> {
      ensureConnected();
      return [...hub.saves.keys()].sort();
    },
  };

  const leaderboards: LeaderboardClient = {
    async submitScore(
      boardId: string,
      score: number,
      opts?: LeaderboardSubmitOptions,
    ): Promise<LeaderboardEntry> {
      ensureConnected();
      const safeBoardId = validateIdentifier(boardId, "boardId");
      const safeScore = validateScore(score);
      const mode = opts?.mode ?? "best";
      let board = hub.leaderboards.get(safeBoardId);
      if (!board) {
        board = new Map<string, HubLeaderboardRow>();
        hub.leaderboards.set(safeBoardId, board);
      }
      const prev = board.get(playerId);
      let nextScore = safeScore;
      let updatedAt = hub.nowMs;
      if (prev) {
        if (mode === "best") {
          if (safeScore <= prev.score) {
            nextScore = prev.score;
            updatedAt = prev.updatedAt;
          }
        } else if (mode === "increment") {
          nextScore = prev.score + safeScore;
        }
      }
      board.set(playerId, {
        playerId,
        playerName: validatePlayerName(opts?.playerName, playerName),
        score: nextScore,
        updatedAt,
        ...(opts?.metadata !== undefined ? { metadata: cloneJson(opts.metadata) } : {}),
      });
      return hub.rankBoard(safeBoardId).find((e) => e.playerId === playerId)!;
    },
    async getTopScores(
      boardId: string,
      opts?: LeaderboardQueryOptions,
    ): Promise<LeaderboardEntry[]> {
      ensureConnected();
      const safeBoardId = validateIdentifier(boardId, "boardId");
      const limit = validateLeaderboardLimit(opts?.limit);
      return hub.rankBoard(safeBoardId).slice(0, limit);
    },
    async getPlayerScore(boardId: string, targetPlayerId?: string): Promise<LeaderboardEntry | null> {
      ensureConnected();
      const safeBoardId = validateIdentifier(boardId, "boardId");
      const target = targetPlayerId ? validateIdentifier(targetPlayerId, "playerId") : playerId;
      return hub.rankBoard(safeBoardId).find((e) => e.playerId === target) ?? null;
    },
  };

  return {
    mode: "offline",
    gameId,
    playerId,
    playerName,
    get connected(): boolean {
      return connected;
    },
    async connect(): Promise<void> {
      connected = true;
    },
    async disconnect(): Promise<void> {
      await rooms.leave();
      connected = false;
    },
    async dispose(): Promise<void> {
      await rooms.leave();
      connected = false;
      msgListeners.clear();
      stateListeners.clear();
      hub.messageSinks.delete(playerId);
      hub.stateSinks.delete(playerId);
    },
    rooms,
    saves,
    leaderboards,
  };
}

export async function simulateRoom(options?: SimulateRoomOptions): Promise<SimulatedRoomHarness> {
  const playerNames =
    options?.players && options.players.length > 0
      ? [...options.players]
      : Array.from({ length: options?.clientCount ?? 2 }, (_, idx) => `Player ${idx + 1}`);

  if (playerNames.length < 1 || playerNames.length > 16) {
    throw new PressMakeGameSdkError("invalid_option", "simulateRoom requires between 1 and 16 clients");
  }

  const gameId = validateIdentifier(options?.gameId ?? "sim-game", "gameId");
  const latencyMs = options?.latencyMs ?? 0;
  const jitterMs = options?.jitterMs ?? 0;
  const dropRate = options?.dropRate ?? 0;
  if (latencyMs < 0 || jitterMs < 0 || dropRate < 0 || dropRate > 1) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      "latencyMs/jitterMs must be >= 0 and dropRate must be within [0, 1]",
    );
  }

  const hub = new SimulatedHub({
    startTimeMs: options?.startTimeMs ?? 1_700_000_000_000,
    seed: options?.seed ?? 1337,
    latencyMs,
    jitterMs,
    dropRate,
  });

  const clients = playerNames.map((name, idx) =>
    createSimulatedClient(hub, gameId, `sim_p${idx + 1}`, name),
  );

  let initialRoom: RoomState | null = null;
  if (options?.autoJoin !== false) {
    const maxPlayers = Math.max(options?.maxPlayers ?? playerNames.length, playerNames.length);
    initialRoom = await clients[0]!.rooms.create({ maxPlayers });
    for (let i = 1; i < clients.length; i++) {
      initialRoom = await clients[i]!.rooms.join({ code: initialRoom.code });
    }
  }

  const clock: SimulatedClock = {
    now(): number {
      return hub.nowMs;
    },
    async advance(ms: number): Promise<void> {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new PressMakeGameSdkError("invalid_option", "clock.advance(ms) requires ms >= 0");
      }
      hub.drainUpTo(hub.nowMs + ms);
    },
    async flush(): Promise<void> {
      hub.flushAll();
    },
  };

  return {
    clients,
    get room(): RoomState | null {
      return clients[0]?.rooms.currentRoom ?? initialRoom;
    },
    clock,
    transcript: hub.transcript,
    async dispose(): Promise<void> {
      for (const client of clients) {
        await client.dispose();
      }
    },
  };
}
