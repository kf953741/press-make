import { getPreviewGameServicesConfig } from "./preview-config.js";
import { PressMakeGameSdkError, isGameSdkErrorCode, type GameSdkErrorCode } from "./errors.js";
import {
  GAME_SDK_DEFAULT_TIMEOUT_MS,
  GAME_SDK_MAX_SAVE_BYTES,
  type CloudSaveRecord,
  type CloudSaveStore,
  type CloudSaveWriteOptions,
  type CreateRoomOptions,
  type GameSdkTransportAdapter,
  type JoinRoomOptions,
  type JsonValue,
  type LeaderboardClient,
  type LeaderboardEntry,
  type LeaderboardQueryOptions,
  type LeaderboardSubmitOptions,
  type RoomClient,
  type RoomMessage,
  type RoomState,
  type SendRoomMessageOptions,
  type WebSocketCloseEventLike,
  type WebSocketFactory,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from "./types.js";
import {
  assertLoopbackWsUrl,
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

export interface LoopbackWsGameSdkAdapterOptions {
  wsUrl: string;
  token?: string;
  gameId: string;
  playerId?: string;
  playerName?: string;
  timeoutMs?: number;
  maxSaveBytes?: number;
  wsFactory?: WebSocketFactory;
}

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: PressMakeGameSdkError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WireResponseFrame {
  kind: "res";
  id: string;
  ok: boolean;
  data?: unknown;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

interface WireEventFrame {
  kind: "event";
  event: string;
  payload?: unknown;
}

function defaultWsFactory(url: string): WebSocketLike {
  const Ctor = (globalThis as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
  if (!Ctor) {
    throw new PressMakeGameSdkError(
      "unsupported",
      "WebSocket is not available in this runtime; pass a custom wsFactory",
    );
  }
  return new Ctor(url);
}

export class LoopbackWsGameSdkAdapter implements GameSdkTransportAdapter {
  readonly mode = "loopback-ws" as const;
  readonly gameId: string;
  readonly playerId: string;
  readonly playerName: string;

  private readonly validatedUrl: URL;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxSaveBytes: number;
  private readonly wsFactory: WebSocketFactory;

  private ws: WebSocketLike | null = null;
  private _connected = false;
  private connectPromise: Promise<void> | null = null;
  private abortPendingConnect: (() => void) | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingRpc>();
  private currentRoomState: RoomState | null = null;
  private readonly messageListeners = new Set<(message: RoomMessage<JsonValue>) => void>();
  private readonly stateListeners = new Set<(state: RoomState | null) => void>();

  readonly rooms: RoomClient;
  readonly saves: CloudSaveStore;
  readonly leaderboards: LeaderboardClient;

  constructor(options: LoopbackWsGameSdkAdapterOptions) {
    this.validatedUrl = assertLoopbackWsUrl(options.wsUrl);
    const trimmedToken = options.token?.trim();
    if (!trimmedToken && getPreviewGameServicesConfig()?.wsUrl !== this.validatedUrl.href) {
      throw new PressMakeGameSdkError(
        "not_configured",
        "Loopback WS adapter requires a non-empty per-session token",
      );
    }
    this.token = trimmedToken;
    this.gameId = validateIdentifier(options.gameId, "gameId");
    this.playerId = options.playerId
      ? validateIdentifier(options.playerId, "playerId")
      : createRandomId("player");
    this.playerName = validatePlayerName(options.playerName, "Player");
    this.timeoutMs = options.timeoutMs ?? GAME_SDK_DEFAULT_TIMEOUT_MS;
    this.maxSaveBytes = options.maxSaveBytes ?? GAME_SDK_MAX_SAVE_BYTES;
    this.wsFactory = options.wsFactory ?? defaultWsFactory;

    const adapter = this;

    this.rooms = {
      get currentRoom(): RoomState | null {
        return adapter.currentRoomState;
      },
      get localPlayerId(): string {
        return adapter.playerId;
      },
      async create(opts?: CreateRoomOptions): Promise<RoomState> {
        const maxPlayers = validateMaxPlayers(opts?.maxPlayers);
        const playerName = validatePlayerName(opts?.playerName, adapter.playerName);
        const room = (await adapter.request("create_room", {
          maxPlayers,
          playerName,
          ...(opts?.metadata !== undefined ? { metadata: opts.metadata } : {}),
        })) as RoomState;
        adapter.setCurrentRoom(room);
        return room;
      },
      async join(opts: JoinRoomOptions): Promise<RoomState> {
        if (!opts.roomId && !opts.code) {
          throw new PressMakeGameSdkError("invalid_option", "join requires either roomId or code");
        }
        const playerName = validatePlayerName(opts.playerName, adapter.playerName);
        const room = (await adapter.request("join_room", {
          ...(opts.roomId !== undefined ? { roomId: opts.roomId } : {}),
          ...(opts.code !== undefined ? { code: opts.code.trim().toUpperCase() } : {}),
          playerName,
          ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
        })) as RoomState;
        adapter.setCurrentRoom(room);
        return room;
      },
      async leave(): Promise<void> {
        if (!adapter.currentRoomState) return;
        await adapter.request("leave_room", { roomId: adapter.currentRoomState.roomId });
        adapter.setCurrentRoom(null);
      },
      async send<T extends JsonValue = JsonValue>(
        type: string,
        payload: T,
        opts?: SendRoomMessageOptions,
      ): Promise<RoomMessage<T>> {
        if (!adapter.currentRoomState) {
          throw new PressMakeGameSdkError("not_connected", "Join or create a room before sending");
        }
        const safeType = validateMessageType(type);
        return (await adapter.request("room_msg", {
          roomId: adapter.currentRoomState.roomId,
          type: safeType,
          payload,
          ...(opts?.toPlayerId !== undefined ? { toPlayerId: opts.toPlayerId } : {}),
        })) as RoomMessage<T>;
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
        const res = (await adapter.request("save_get", { key: safeKey })) as {
          record: CloudSaveRecord<T> | null;
        };
        return res.record;
      },
      async set<T extends JsonValue = JsonValue>(
        key: string,
        value: T,
        opts?: CloudSaveWriteOptions,
      ): Promise<CloudSaveRecord<T>> {
        const safeKey = validateSaveKey(key);
        const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
        const { parsed } = serializeAndValidateSaveValue(value, adapter.maxSaveBytes);
        const res = (await adapter.request("save_set", {
          key: safeKey,
          value: parsed,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        })) as { record: CloudSaveRecord<T> };
        return res.record;
      },
      async delete(key: string, opts?: CloudSaveWriteOptions): Promise<boolean> {
        const safeKey = validateSaveKey(key);
        const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
        const res = (await adapter.request("save_delete", {
          key: safeKey,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        })) as { deleted: boolean };
        return res.deleted;
      },
      async listKeys(): Promise<string[]> {
        const res = (await adapter.request("save_list", {})) as { keys: string[] };
        return res.keys;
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
        const res = (await adapter.request("lb_submit", {
          boardId: safeBoardId,
          score: safeScore,
          mode: opts?.mode ?? "best",
          playerName: validatePlayerName(opts?.playerName, adapter.playerName),
          ...(opts?.metadata !== undefined ? { metadata: opts.metadata } : {}),
        })) as { entry: LeaderboardEntry };
        return res.entry;
      },
      async getTopScores(
        boardId: string,
        opts?: LeaderboardQueryOptions,
      ): Promise<LeaderboardEntry[]> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const limit = validateLeaderboardLimit(opts?.limit);
        const res = (await adapter.request("lb_top", {
          boardId: safeBoardId,
          limit,
        })) as { entries: LeaderboardEntry[] };
        return res.entries;
      },
      async getPlayerScore(boardId: string, playerId?: string): Promise<LeaderboardEntry | null> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const targetId = playerId ? validateIdentifier(playerId, "playerId") : adapter.playerId;
        const res = (await adapter.request("lb_player", {
          boardId: safeBoardId,
          playerId: targetId,
        })) as { entry: LeaderboardEntry | null };
        return res.entry;
      },
    };
  }

  get connected(): boolean {
    return this._connected;
  }

  async connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    if (this._connected && this.ws) return;
    const connectUrl = new URL(this.validatedUrl.toString());
    if (this.token) connectUrl.searchParams.set("token", this.token);
    connectUrl.searchParams.set("gameId", this.gameId);
    connectUrl.searchParams.set("playerId", this.playerId);
    connectUrl.searchParams.set("playerName", this.playerName);

    const ws = this.wsFactory(connectUrl.toString());
    this.ws = ws;

    const pending = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        if (this.ws === ws) this.ws = null;
        try {
          ws.close(1000, "connect timeout");
        } catch {
          // Ignore close errors on timeout.
        }
        reject(new PressMakeGameSdkError("timeout", "Timed out connecting to loopback WebSocket"));
      }, this.timeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHandshake();
        if (this.ws !== ws) {
          try {
            ws.close(1000, "stale connect");
          } catch {
            // Ignore close errors on stale socket.
          }
          reject(
            new PressMakeGameSdkError("cancelled", "Loopback WebSocket client disconnected during connect"),
          );
          return;
        }
        this._connected = true;
        ws.addEventListener("message", this.handleMessage);
        ws.addEventListener("close", this.handleClose);
        resolve();
      };

      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHandshake();
        if (this.ws === ws) this.ws = null;
        try {
          ws.close(1000, "connection failed");
        } catch {
          // The transport may already have closed.
        }
        reject(
          new PressMakeGameSdkError("connection_closed", "Failed to connect to loopback WebSocket", {
            cause: err,
          }),
        );
      };

      const onEarlyClose = (ev: WebSocketCloseEventLike) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHandshake();
        if (this.ws === ws) this.ws = null;
        const code: GameSdkErrorCode = ev.code === 4001 ? "unauthorized" : "connection_closed";
        reject(
          new PressMakeGameSdkError(
            code,
            ev.reason || "Loopback WebSocket closed before opening",
          ),
        );
      };

      const onDisconnectAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHandshake();
        reject(new PressMakeGameSdkError("cancelled", "Loopback WebSocket client disconnected"));
      };

      const cleanupHandshake = () => {
        if (this.abortPendingConnect === onDisconnectAbort) {
          this.abortPendingConnect = null;
        }
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onEarlyClose);
      };

      this.abortPendingConnect = onDisconnectAbort;
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onEarlyClose);
    }).then(() => {
      if (this.ws !== ws) {
        throw new PressMakeGameSdkError("cancelled", "Loopback WebSocket client disconnected during connect");
      }
    });

    this.connectPromise = pending;
    try {
      await pending;
    } finally {
      if (this.connectPromise === pending) {
        this.connectPromise = null;
      }
    }
  }

  async disconnect(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    this._connected = false;
    this.connectPromise = null;
    const abortConnect = this.abortPendingConnect;
    this.abortPendingConnect = null;
    abortConnect?.();
    this.rejectAllPending(
      new PressMakeGameSdkError("cancelled", "Loopback WebSocket client disconnected"),
    );
    if (ws) {
      ws.removeEventListener("message", this.handleMessage);
      ws.removeEventListener("close", this.handleClose);
      try {
        ws.close(1000, "client disconnect");
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.setCurrentRoom(null);
  }

  private readonly handleMessage = (event: WebSocketMessageEventLike): void => {
    if (typeof event.data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const frame = parsed as WireResponseFrame | WireEventFrame;

    if (frame.kind === "res" && typeof frame.id === "string") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.ok) {
        pending.resolve(frame.data);
      } else {
        const rawCode = frame.error?.code;
        const code: GameSdkErrorCode = isGameSdkErrorCode(rawCode) ? rawCode : "unsupported";
        const message = frame.error?.message || `Loopback service error (${code})`;
        pending.reject(
          new PressMakeGameSdkError(
            code,
            message,
            frame.error?.details !== undefined ? { details: frame.error.details } : undefined,
          ),
        );
      }
      return;
    }

    if (frame.kind === "event" && typeof frame.event === "string") {
      if (frame.event === "room_state") {
        this.setCurrentRoom((frame.payload as RoomState | null) ?? null);
      } else if (frame.event === "room_closed") {
        this.setCurrentRoom(null);
      } else if (frame.event === "room_message" && frame.payload && typeof frame.payload === "object") {
        const msg = frame.payload as RoomMessage<JsonValue>;
        for (const listener of [...this.messageListeners]) {
          listener(msg);
        }
      }
    }
  };

  private readonly handleClose = (event: WebSocketCloseEventLike): void => {
    this.ws?.removeEventListener("message", this.handleMessage);
    this.ws?.removeEventListener("close", this.handleClose);
    this._connected = false;
    this.ws = null;
    const code: GameSdkErrorCode = event.code === 4001 ? "unauthorized" : "connection_closed";
    this.rejectAllPending(
      new PressMakeGameSdkError(code, event.reason || "Loopback WebSocket connection closed"),
    );
    this.setCurrentRoom(null);
  };

  private request(op: string, payload: Record<string, unknown>): Promise<unknown> {
    if (!this._connected || !this.ws) {
      return Promise.reject(
        new PressMakeGameSdkError("not_connected", "Call connect() before invoking loopback services"),
      );
    }
    const id = `req_${++this.reqCounter}`;
    const frame = JSON.stringify({ kind: "req", id, op, payload });

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PressMakeGameSdkError("timeout", `Loopback request "${op}" timed out`));
      }, this.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(frame);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new PressMakeGameSdkError("connection_closed", `Failed to send "${op}" frame`, {
            cause: err,
          }),
        );
      }
    });
  }

  private rejectAllPending(error: PressMakeGameSdkError): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private setCurrentRoom(room: RoomState | null): void {
    this.currentRoomState = room;
    for (const listener of [...this.stateListeners]) {
      listener(room);
    }
  }
}
