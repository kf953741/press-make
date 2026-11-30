import { PressMakeGameSdkError } from "./errors.js";
import {
  GAME_SDK_MAX_SAVE_BYTES,
  GAME_SDK_MAX_SAVE_KEYS,
  type CloudSaveRecord,
  type CloudSaveStore,
  type CloudSaveWriteOptions,
  type CreateRoomOptions,
  type GameSdkTransportAdapter,
  type JoinRoomOptions,
  type JsonObject,
  type JsonValue,
  type LeaderboardClient,
  type LeaderboardEntry,
  type LeaderboardQueryOptions,
  type LeaderboardSubmitOptions,
  type RoomClient,
  type RoomMessage,
  type RoomState,
  type SendRoomMessageOptions,
  type StorageLike,
} from "./types.js";
import {
  cloneJson,
  createRandomId,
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

export interface OfflineGameSdkAdapterOptions {
  gameId: string;
  playerId?: string;
  playerName?: string;
  storage?: StorageLike | null;
  preferMemoryStorage?: boolean;
  now?: () => number;
  maxSaveBytes?: number;
  maxSaveKeys?: number;
}

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function resolveSafeStorage(
  customStorage: StorageLike | null | undefined,
  preferMemory: boolean,
): { storage: StorageLike; backend: "localStorage" | "memory" | "custom" } {
  if (customStorage) {
    return { storage: customStorage, backend: "custom" };
  }
  if (preferMemory) {
    return { storage: new MemoryStorage(), backend: "memory" };
  }
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    if (!candidate) {
      return { storage: new MemoryStorage(), backend: "memory" };
    }
    const probeKey = "__pm_sdk_probe__";
    candidate.setItem(probeKey, "1");
    const roundTrip = candidate.getItem(probeKey);
    candidate.removeItem(probeKey);
    if (roundTrip === "1") {
      return { storage: candidate, backend: "localStorage" };
    }
  } catch {
    // Sandboxed iframes & playable-ad containers often disable localStorage.
  }
  return { storage: new MemoryStorage(), backend: "memory" };
}

interface StoredSaveEntry {
  value: JsonValue;
  version: number;
  updatedAt: number;
  byteLength: number;
}

interface StoredLeaderboardRow {
  playerId: string;
  playerName: string;
  score: number;
  updatedAt: number;
  metadata?: JsonObject;
}

function makeRoomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)]!;
  }
  return code;
}

export class OfflineGameSdkAdapter implements GameSdkTransportAdapter {
  readonly mode = "offline" as const;
  readonly gameId: string;
  readonly playerId: string;
  readonly playerName: string;
  readonly storageBackend: "localStorage" | "memory" | "custom";

  private _connected = false;
  private storage: StorageLike;
  private readonly fallbackMemory = new MemoryStorage();
  private readonly now: () => number;
  private readonly maxSaveBytes: number;
  private readonly maxSaveKeys: number;

  private currentRoomState: RoomState | null = null;
  private roomSeq = 0;
  private readonly messageListeners = new Set<(message: RoomMessage<JsonValue>) => void>();
  private readonly stateListeners = new Set<(state: RoomState | null) => void>();

  readonly rooms: RoomClient;
  readonly saves: CloudSaveStore;
  readonly leaderboards: LeaderboardClient;

  constructor(options: OfflineGameSdkAdapterOptions) {
    this.gameId = validateIdentifier(options.gameId, "gameId");
    this.playerId = options.playerId
      ? validateIdentifier(options.playerId, "playerId")
      : createRandomId("player");
    this.playerName = validatePlayerName(options.playerName, "Player");
    this.now = options.now ?? (() => Date.now());
    this.maxSaveBytes = options.maxSaveBytes ?? GAME_SDK_MAX_SAVE_BYTES;
    this.maxSaveKeys = options.maxSaveKeys ?? GAME_SDK_MAX_SAVE_KEYS;

    const resolved = resolveSafeStorage(options.storage, options.preferMemoryStorage === true);
    this.storage = resolved.storage;
    this.storageBackend = resolved.backend;

    const adapter = this;

    this.rooms = {
      get currentRoom(): RoomState | null {
        return adapter.currentRoomState ? adapter.cloneRoom(adapter.currentRoomState) : null;
      },
      get localPlayerId(): string {
        return adapter.playerId;
      },
      async create(opts?: CreateRoomOptions): Promise<RoomState> {
        adapter.ensureConnected();
        const maxPlayers = validateMaxPlayers(opts?.maxPlayers);
        const nowMs = adapter.now();
        const playerName = validatePlayerName(opts?.playerName, adapter.playerName);
        const room: RoomState = {
          roomId: createRandomId("room"),
          code: makeRoomCode(),
          hostId: adapter.playerId,
          maxPlayers,
          createdAt: nowMs,
          updatedAt: nowMs,
          players: [
            {
              id: adapter.playerId,
              name: playerName,
              isHost: true,
              joinedAt: nowMs,
            },
          ],
          ...(opts?.metadata !== undefined ? { metadata: cloneJson(opts.metadata) } : {}),
        };
        adapter.roomSeq = 0;
        adapter.currentRoomState = room;
        adapter.emitState(room);
        return adapter.cloneRoom(room);
      },
      async join(opts: JoinRoomOptions): Promise<RoomState> {
        adapter.ensureConnected();
        const existing = adapter.currentRoomState;
        if (
          existing &&
          ((opts.roomId && opts.roomId === existing.roomId) ||
            (opts.code && opts.code.trim().toUpperCase() === existing.code))
        ) {
          return adapter.cloneRoom(existing);
        }
        throw new PressMakeGameSdkError(
          "offline",
          "Offline mode only supports single-player local rooms; connect loopback-ws or remote to join another room",
        );
      },
      async leave(): Promise<void> {
        if (!adapter.currentRoomState) return;
        adapter.currentRoomState = null;
        adapter.emitState(null);
      },
      async send<T extends JsonValue = JsonValue>(
        type: string,
        payload: T,
        opts?: SendRoomMessageOptions,
      ): Promise<RoomMessage<T>> {
        adapter.ensureConnected();
        if (!adapter.currentRoomState) {
          throw new PressMakeGameSdkError("not_connected", "Join or create a room before sending messages");
        }
        const safeType = validateMessageType(type);
        const clonedPayload = cloneJson(payload);
        const msg: RoomMessage<T> = {
          id: createRandomId("msg"),
          roomId: adapter.currentRoomState.roomId,
          fromPlayerId: adapter.playerId,
          type: safeType,
          payload: clonedPayload,
          seq: ++adapter.roomSeq,
          sentAt: adapter.now(),
          ...(opts?.toPlayerId !== undefined ? { toPlayerId: opts.toPlayerId } : {}),
        };
        if (!opts?.toPlayerId || opts.toPlayerId === adapter.playerId) {
          for (const listener of [...adapter.messageListeners]) {
            listener(msg as RoomMessage<JsonValue>);
          }
        }
        return msg;
      },
      onMessage<T extends JsonValue = JsonValue>(
        listener: (message: RoomMessage<T>) => void,
      ): () => void {
        const wrapped = (msg: RoomMessage<JsonValue>) => {
          listener(msg as RoomMessage<T>);
        };
        adapter.messageListeners.add(wrapped);
        return () => {
          adapter.messageListeners.delete(wrapped);
        };
      },
      onStateChange(listener: (state: RoomState | null) => void): () => void {
        adapter.stateListeners.add(listener);
        return () => {
          adapter.stateListeners.delete(listener);
        };
      },
    };

    this.saves = {
      async get<T extends JsonValue = JsonValue>(key: string): Promise<CloudSaveRecord<T> | null> {
        const safeKey = validateSaveKey(key);
        const map = adapter.readSaveMap();
        const entry = map[safeKey];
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
        const safeKey = validateSaveKey(key);
        const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
        const { parsed, byteLength } = serializeAndValidateSaveValue(value, adapter.maxSaveBytes);
        const map = adapter.readSaveMap();
        const existing = map[safeKey];
        const actualVersion = existing?.version ?? 0;

        if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
          throw new PressMakeGameSdkError(
            "conflict",
            `Save conflict on key "${safeKey}": expected version ${expectedVersion}, found ${actualVersion}`,
            { details: { key: safeKey, expectedVersion, actualVersion } },
          );
        }

        if (!existing && Object.keys(map).length >= adapter.maxSaveKeys) {
          throw new PressMakeGameSdkError(
            "quota_exceeded",
            `Cloud save key limit (${adapter.maxSaveKeys}) exceeded`,
            { details: { key: safeKey, maxSaveKeys: adapter.maxSaveKeys } },
          );
        }

        const nextEntry: StoredSaveEntry = {
          value: parsed,
          version: actualVersion + 1,
          updatedAt: adapter.now(),
          byteLength,
        };
        map[safeKey] = nextEntry;
        adapter.writeSaveMap(map);

        return {
          key: safeKey,
          value: cloneJson(nextEntry.value) as T,
          version: nextEntry.version,
          updatedAt: nextEntry.updatedAt,
          byteLength: nextEntry.byteLength,
        };
      },
      async delete(key: string, opts?: CloudSaveWriteOptions): Promise<boolean> {
        const safeKey = validateSaveKey(key);
        const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
        const map = adapter.readSaveMap();
        const existing = map[safeKey];
        const actualVersion = existing?.version ?? 0;

        if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
          throw new PressMakeGameSdkError(
            "conflict",
            `Delete conflict on key "${safeKey}": expected version ${expectedVersion}, found ${actualVersion}`,
            { details: { key: safeKey, expectedVersion, actualVersion } },
          );
        }
        if (!existing) return false;
        delete map[safeKey];
        adapter.writeSaveMap(map);
        return true;
      },
      async listKeys(): Promise<string[]> {
        return Object.keys(adapter.readSaveMap()).sort();
      },
    };

    this.leaderboards = {
      async submitScore(
        boardId: string,
        score: number,
        opts?: LeaderboardSubmitOptions,
      ): Promise<LeaderboardEntry> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const safeScore = validateScore(score);
        const mode = opts?.mode ?? "best";
        const playerName = validatePlayerName(opts?.playerName, adapter.playerName);
        const boards = adapter.readLeaderboards();
        const rows = boards[safeBoardId] ?? {};
        const prev = rows[adapter.playerId];
        const nowMs = adapter.now();

        let nextScore = safeScore;
        let updatedAt = nowMs;
        if (prev) {
          if (mode === "best") {
            if (safeScore > prev.score) {
              nextScore = safeScore;
              updatedAt = nowMs;
            } else {
              nextScore = prev.score;
              updatedAt = prev.updatedAt;
            }
          } else if (mode === "increment") {
            nextScore = prev.score + safeScore;
            updatedAt = nowMs;
          }
        }

        const nextRow: StoredLeaderboardRow = {
          playerId: adapter.playerId,
          playerName,
          score: nextScore,
          updatedAt,
          ...(opts?.metadata !== undefined
            ? { metadata: cloneJson(opts.metadata) }
            : prev?.metadata !== undefined
              ? { metadata: prev.metadata }
              : {}),
        };
        rows[adapter.playerId] = nextRow;
        boards[safeBoardId] = rows;
        adapter.writeLeaderboards(boards);

        const ranked = adapter.rankRows(rows);
        const found = ranked.find((entry) => entry.playerId === adapter.playerId);
        if (!found) {
          throw new PressMakeGameSdkError("invalid_option", "Failed to rank submitted score");
        }
        return found;
      },
      async getTopScores(
        boardId: string,
        opts?: LeaderboardQueryOptions,
      ): Promise<LeaderboardEntry[]> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const limit = validateLeaderboardLimit(opts?.limit);
        const boards = adapter.readLeaderboards();
        const rows = boards[safeBoardId];
        if (!rows) return [];
        return adapter.rankRows(rows).slice(0, limit);
      },
      async getPlayerScore(boardId: string, playerId?: string): Promise<LeaderboardEntry | null> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const targetId = playerId ? validateIdentifier(playerId, "playerId") : adapter.playerId;
        const boards = adapter.readLeaderboards();
        const rows = boards[safeBoardId];
        if (!rows) return null;
        return adapter.rankRows(rows).find((entry) => entry.playerId === targetId) ?? null;
      },
    };
  }

  get connected(): boolean {
    return this._connected;
  }

  async connect(): Promise<void> {
    this._connected = true;
  }

  async disconnect(): Promise<void> {
    this._connected = false;
    if (this.currentRoomState) {
      this.currentRoomState = null;
      this.emitState(null);
    }
  }

  private ensureConnected(): void {
    if (!this._connected) {
      this._connected = true;
    }
  }

  private storageKey(section: "saves" | "leaderboards"): string {
    return `pm_sdk:${this.gameId}:${section}`;
  }

  private readStorageString(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      this.storage = this.fallbackMemory;
      return this.storage.getItem(key);
    }
  }

  private writeStorageString(key: string, value: string): void {
    try {
      this.storage.setItem(key, value);
    } catch {
      this.storage = this.fallbackMemory;
      this.storage.setItem(key, value);
    }
  }

  private readSaveMap(): Record<string, StoredSaveEntry> {
    const raw = this.readStorageString(this.storageKey("saves"));
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, StoredSaveEntry>;
      }
    } catch {
      // Ignore corrupt storage payloads and start clean.
    }
    return {};
  }

  private writeSaveMap(map: Record<string, StoredSaveEntry>): void {
    this.writeStorageString(this.storageKey("saves"), JSON.stringify(map));
  }

  private readLeaderboards(): Record<string, Record<string, StoredLeaderboardRow>> {
    const raw = this.readStorageString(this.storageKey("leaderboards"));
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, Record<string, StoredLeaderboardRow>>;
      }
    } catch {
      // Ignore corrupt storage payloads.
    }
    return {};
  }

  private writeLeaderboards(boards: Record<string, Record<string, StoredLeaderboardRow>>): void {
    this.writeStorageString(this.storageKey("leaderboards"), JSON.stringify(boards));
  }

  private rankRows(rows: Record<string, StoredLeaderboardRow>): LeaderboardEntry[] {
    const sorted = Object.values(rows).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      return a.playerId.localeCompare(b.playerId);
    });
    return sorted.map((row, index) => ({
      rank: index + 1,
      playerId: row.playerId,
      playerName: row.playerName,
      score: row.score,
      updatedAt: row.updatedAt,
      ...(row.metadata !== undefined ? { metadata: cloneJson(row.metadata) } : {}),
    }));
  }

  private cloneRoom(room: RoomState): RoomState {
    return {
      ...room,
      players: room.players.map((p) => ({
        ...p,
        ...(p.metadata !== undefined ? { metadata: cloneJson(p.metadata) } : {}),
      })),
      ...(room.metadata !== undefined ? { metadata: cloneJson(room.metadata) } : {}),
    };
  }

  private emitState(state: RoomState | null): void {
    const snapshot = state ? this.cloneRoom(state) : null;
    for (const listener of [...this.stateListeners]) {
      listener(snapshot);
    }
  }
}
