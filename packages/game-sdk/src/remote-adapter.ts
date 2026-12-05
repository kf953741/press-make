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
  assertRemoteBaseUrl,
  assertRemoteWsUrl,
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

export type RemoteFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RemoteGameSdkAdapterOptions {
  baseUrl: string;
  wsUrl?: string;
  token: string;
  gameId: string;
  playerId?: string;
  playerName?: string;
  allowLoopback?: boolean;
  timeoutMs?: number;
  maxSaveBytes?: number;
  fetchImpl?: RemoteFetchLike;
  wsFactory?: WebSocketFactory;
}

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: PressMakeGameSdkError) => void;
  timer: ReturnType<typeof setTimeout>;
}

function mapHttpStatusToErrorCode(status: number): GameSdkErrorCode {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 409) return "conflict";
  if (status === 413) return "quota_exceeded";
  if (status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status === 501) return "unsupported";
  if (status >= 400 && status < 500) return "invalid_option";
  return "offline";
}

function deriveWsUrl(baseUrl: URL): URL {
  const derived = new URL(baseUrl.toString());
  derived.protocol = baseUrl.protocol === "https:" ? "wss:" : "ws:";
  derived.pathname = derived.pathname.replace(/\/+$/, "") + "/ws";
  return derived;
}

export class RemoteGameSdkAdapter implements GameSdkTransportAdapter {
  readonly mode = "remote" as const;
  readonly gameId: string;
  readonly playerId: string;
  readonly playerName: string;

  private readonly baseUrl: URL;
  private readonly wsUrl: URL;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly maxSaveBytes: number;
  private readonly fetchImpl: RemoteFetchLike;
  private readonly wsFactory: WebSocketFactory | undefined;

  private _connected = false;
  private ws: WebSocketLike | null = null;
  private wsReadyPromise: Promise<WebSocketLike> | null = null;
  private abortPendingConnect: (() => void) | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingRpc>();
  private currentRoomState: RoomState | null = null;
  private readonly messageListeners = new Set<(message: RoomMessage<JsonValue>) => void>();
  private readonly stateListeners = new Set<(state: RoomState | null) => void>();

  readonly rooms: RoomClient;
  readonly saves: CloudSaveStore;
  readonly leaderboards: LeaderboardClient;

  constructor(options: RemoteGameSdkAdapterOptions) {
    const allowLoopback = options.allowLoopback === true;
    this.baseUrl = assertRemoteBaseUrl(options.baseUrl, allowLoopback);
    this.wsUrl = options.wsUrl
      ? assertRemoteWsUrl(options.wsUrl, allowLoopback)
      : deriveWsUrl(this.baseUrl);
    const trimmedToken = options.token.trim();
    if (!trimmedToken) {
      throw new PressMakeGameSdkError(
        "not_configured",
        "Remote adapter requires a non-empty Bearer token",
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
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        if (typeof globalThis.fetch !== "function") {
          return Promise.reject(
            new PressMakeGameSdkError("unsupported", "fetch is not available in this runtime"),
          );
        }
        return globalThis.fetch(input, init);
      });
    this.wsFactory = options.wsFactory;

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
        return adapter.requestRoom("create_room", {
          maxPlayers,
          playerName: validatePlayerName(opts?.playerName, adapter.playerName),
          ...(opts?.metadata !== undefined ? { metadata: opts.metadata } : {}),
        });
      },
      async join(opts: JoinRoomOptions): Promise<RoomState> {
        if (!opts.roomId && !opts.code) {
          throw new PressMakeGameSdkError("invalid_option", "join requires either roomId or code");
        }
        return adapter.requestRoom("join_room", {
          ...(opts.roomId !== undefined ? { roomId: opts.roomId } : {}),
          ...(opts.code !== undefined ? { code: opts.code.trim().toUpperCase() } : {}),
          playerName: validatePlayerName(opts.playerName, adapter.playerName),
          ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
        });
      },
      async leave(): Promise<void> {
        if (!adapter.currentRoomState) return;
        await adapter.wsRequest("leave_room", { roomId: adapter.currentRoomState.roomId });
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
        return (await adapter.wsRequest("room_msg", {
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
        const res = await adapter.httpJson<{ record: CloudSaveRecord<T> | null }>(
          "GET",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/saves/${encodeURIComponent(safeKey)}`,
        );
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
        const res = await adapter.httpJson<{ record: CloudSaveRecord<T> }>(
          "PUT",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/saves/${encodeURIComponent(safeKey)}`,
          {
            value: parsed,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          },
        );
        return res.record;
      },
      async delete(key: string, opts?: CloudSaveWriteOptions): Promise<boolean> {
        const safeKey = validateSaveKey(key);
        const expectedVersion = validateExpectedVersion(opts?.expectedVersion);
        const query =
          expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : "";
        const res = await adapter.httpJson<{ deleted: boolean }>(
          "DELETE",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/saves/${encodeURIComponent(safeKey)}${query}`,
        );
        return res.deleted;
      },
      async listKeys(): Promise<string[]> {
        const res = await adapter.httpJson<{ keys: string[] }>(
          "GET",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/saves`,
        );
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
        const res = await adapter.httpJson<{ entry: LeaderboardEntry }>(
          "POST",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/leaderboards/${encodeURIComponent(safeBoardId)}/scores`,
          {
            playerId: adapter.playerId,
            playerName: validatePlayerName(opts?.playerName, adapter.playerName),
            score: safeScore,
            mode: opts?.mode ?? "best",
            ...(opts?.metadata !== undefined ? { metadata: opts.metadata } : {}),
          },
        );
        return res.entry;
      },
      async getTopScores(
        boardId: string,
        opts?: LeaderboardQueryOptions,
      ): Promise<LeaderboardEntry[]> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const limit = validateLeaderboardLimit(opts?.limit);
        const res = await adapter.httpJson<{ entries: LeaderboardEntry[] }>(
          "GET",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/leaderboards/${encodeURIComponent(safeBoardId)}/scores?limit=${limit}`,
        );
        return res.entries;
      },
      async getPlayerScore(boardId: string, playerId?: string): Promise<LeaderboardEntry | null> {
        const safeBoardId = validateIdentifier(boardId, "boardId");
        const targetId = playerId ? validateIdentifier(playerId, "playerId") : adapter.playerId;
        const res = await adapter.httpJson<{ entry: LeaderboardEntry | null }>(
          "GET",
          `/v1/games/${encodeURIComponent(adapter.gameId)}/leaderboards/${encodeURIComponent(safeBoardId)}/players/${encodeURIComponent(targetId)}`,
        );
        return res.entry;
      },
    };
  }

  get connected(): boolean {
    return this._connected;
  }

  async connect(): Promise<void> {
    if (this.wsReadyPromise) {
      await this.wsReadyPromise;
      return;
    }
    this._connected = true;
  }

  async disconnect(): Promise<void> {
    this._connected = false;
    this.wsReadyPromise = null;
    const ws = this.ws;
    this.ws = null;
    this.abortPendingConnect?.();
    this.rejectAllPending(new PressMakeGameSdkError("cancelled", "Remote client disconnected"));
    if (ws) {
      ws.removeEventListener("message", this.handleWsMessage);
      ws.removeEventListener("close", this.handleWsClose);
      try {
        ws.close(1000, "client disconnect");
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.setCurrentRoom(null);
  }

  private buildEndpoint(relativePath: string): string {
    const base = this.baseUrl.toString().replace(/\/+$/, "");
    return `${base}${relativePath}`;
  }

  private redactText(text: string): string {
    if (!this.token || !text) return text;
    let out = text.split(this.token).join("[REDACTED]");
    const encoded = encodeURIComponent(this.token);
    if (encoded && encoded !== this.token) {
      out = out.split(encoded).join("[REDACTED]");
    }
    return out;
  }

  private redactCause(cause: unknown, depth = 0): unknown {
    if (cause === undefined || cause === null || depth > 5) return cause;
    if (typeof cause === "string") return this.redactText(cause);
    if (cause instanceof Error) {
      const redactedMsg = this.redactText(cause.message);
      const rawInner = "cause" in cause ? (cause as { cause?: unknown }).cause : undefined;
      const redactedInner = rawInner !== undefined ? this.redactCause(rawInner, depth + 1) : undefined;
      const encoded = encodeURIComponent(this.token);
      const stackLeaks =
        typeof cause.stack === "string" &&
        (cause.stack.includes(this.token) || (encoded !== this.token && cause.stack.includes(encoded)));
      if (redactedMsg === cause.message && redactedInner === rawInner && !stackLeaks) {
        return cause;
      }
      const safeErr = new Error(
        redactedMsg,
        redactedInner !== undefined ? { cause: redactedInner } : undefined,
      );
      safeErr.name = cause.name;
      if (typeof cause.stack === "string") {
        safeErr.stack = this.redactText(cause.stack);
      }
      return safeErr;
    }
    if (typeof cause === "object") {
      try {
        const serialized = JSON.stringify(cause);
        if (serialized) {
          const redacted = this.redactText(serialized);
          if (redacted !== serialized) {
            return JSON.parse(redacted) as unknown;
          }
        }
      } catch {
        return this.redactText(String(cause));
      }
    }
    return cause;
  }

  private redactDetails(
    details: Readonly<Record<string, unknown>> | undefined,
  ): Record<string, unknown> | undefined {
    if (!details) return undefined;
    try {
      const serialized = JSON.stringify(details);
      if (serialized) {
        const redacted = this.redactText(serialized);
        if (redacted !== serialized) {
          return JSON.parse(redacted) as Record<string, unknown>;
        }
      }
      return { ...details };
    } catch {
      return undefined;
    }
  }

  private createError(
    code: GameSdkErrorCode,
    message: string,
    opts?: { details?: Readonly<Record<string, unknown>>; cause?: unknown },
  ): PressMakeGameSdkError {
    const safeMsg = this.redactText(message);
    const safeDetails = this.redactDetails(opts?.details);
    const safeCause = opts?.cause !== undefined ? this.redactCause(opts.cause) : undefined;
    return new PressMakeGameSdkError(
      code,
      safeMsg,
      safeDetails !== undefined || safeCause !== undefined
        ? {
            ...(safeDetails !== undefined ? { details: safeDetails } : {}),
            ...(safeCause !== undefined ? { cause: safeCause } : {}),
          }
        : undefined,
    );
  }

  private async httpJson<T>(
    method: "GET" | "PUT" | "POST" | "DELETE",
    relativePath: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(this.buildEndpoint(relativePath), {
        method,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof PressMakeGameSdkError) {
        throw this.createError(err.code, err.message, {
          ...(err.details !== undefined ? { details: err.details } : {}),
          ...("cause" in err && err.cause !== undefined ? { cause: err.cause } : {}),
        });
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw this.createError("timeout", `Remote request ${method} ${relativePath} timed out`, {
          cause: err,
        });
      }
      throw this.createError("offline", `Remote request ${method} ${relativePath} failed`, {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      const detail = response.type === "opaqueredirect" ? "opaqueredirect" : String(response.status);
      throw this.createError(
        "invalid_option",
        `Remote server returned unexpected redirect (${detail}); redirects are blocked to protect credentials`,
      );
    }

    let parsed: unknown = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const errBody =
        parsed && typeof parsed === "object"
          ? (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown> }; message?: string; code?: string })
          : undefined;
      const bodyCode = errBody?.error?.code ?? errBody?.code;
      const code = isGameSdkErrorCode(bodyCode) ? bodyCode : mapHttpStatusToErrorCode(response.status);
      const message =
        errBody?.error?.message ??
        errBody?.message ??
        `Remote request failed with HTTP ${response.status}`;
      throw this.createError(
        code,
        message,
        errBody?.error?.details !== undefined ? { details: errBody.error.details } : undefined,
      );
    }

    return parsed as T;
  }

  private async requestRoom(op: "create_room" | "join_room", payload: Record<string, unknown>): Promise<RoomState> {
    const ws = await this.ensureWsConnected();
    const room = (await this.wsRequest(op, payload, ws)) as RoomState;
    if (this.ws !== ws) throw this.createError("cancelled", "Remote client disconnected during room request");
    this.setCurrentRoom(room);
    return room;
  }

  private async ensureWsConnected(): Promise<WebSocketLike> {
    if (this.wsReadyPromise) return this.wsReadyPromise;
    if (this.ws && this._connected) return this.ws;

    const factory: WebSocketFactory =
      this.wsFactory ??
      ((url: string) => {
        const Ctor = (globalThis as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
        if (!Ctor) {
          throw this.createError(
            "unsupported",
            "WebSocket is not available in this runtime; pass wsFactory",
          );
        }
        return new Ctor(url);
      });

    this._connected = false;
    const pendingReady = (async () => {
      const ws = factory(this.wsUrl.toString());
      this.ws = ws;
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
              ws.close(1000, "connect timeout");
            } catch {
              // Ignore close errors on failed connect.
            }
            reject(this.createError("timeout", "Timed out connecting to remote WebSocket"));
          }, this.timeoutMs);

          const onOpen = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            if (this.ws !== ws) {
              reject(this.createError("cancelled", "Remote client disconnected during connect"));
              return;
            }
            ws.addEventListener("message", this.handleWsMessage);
            ws.addEventListener("close", this.handleWsClose);
            resolve();
          };
          const onError = (err: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(this.createError("offline", "Remote WebSocket connection failed", { cause: err }));
          };
          const rejectHandshake = (error: PressMakeGameSdkError) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(error);
          };
          const onEarlyClose = (event: WebSocketCloseEventLike) => rejectHandshake(
            this.createError(event.code === 4001 ? "unauthorized" : "connection_closed", "Remote WebSocket closed before opening"),
          );
          const onDisconnect = () => rejectHandshake(this.createError("cancelled", "Remote client disconnected during connect"));
          const cleanup = () => {
            if (this.abortPendingConnect === onDisconnect) this.abortPendingConnect = null;
            ws.removeEventListener("open", onOpen);
            ws.removeEventListener("error", onError);
            ws.removeEventListener("close", onEarlyClose);
          };
          this.abortPendingConnect = onDisconnect;
          ws.addEventListener("open", onOpen);
          ws.addEventListener("error", onError);
          ws.addEventListener("close", onEarlyClose);
        });

        await this.wsRequest("auth", {
          token: this.token,
          gameId: this.gameId,
          playerId: this.playerId,
          playerName: this.playerName,
        }, ws);
        if (this.ws !== ws) {
          throw this.createError("cancelled", "Remote client disconnected during authentication");
        }
        this._connected = true;
        return ws;
      } catch (err) {
        if (this.ws === ws) {
          this._connected = false;
          this.ws = null;
          ws.removeEventListener("message", this.handleWsMessage);
          ws.removeEventListener("close", this.handleWsClose);
          try {
            ws.close(1000, "auth failed");
          } catch {
            // Ignore close errors.
          }
        }
        if (err instanceof PressMakeGameSdkError) {
          throw this.createError(err.code, err.message, {
            ...(err.details !== undefined ? { details: err.details } : {}),
            ...("cause" in err && err.cause !== undefined ? { cause: err.cause } : {}),
          });
        }
        throw this.createError("offline", "Remote WebSocket authentication failed", { cause: err });
      }
    })();

    this.wsReadyPromise = pendingReady;
    try {
      return await pendingReady;
    } finally {
      if (this.wsReadyPromise === pendingReady) {
        this.wsReadyPromise = null;
      }
    }
  }

  private readonly handleWsMessage = (event: WebSocketMessageEventLike): void => {
    if (typeof event.data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const frame = parsed as {
      kind?: string;
      id?: string;
      ok?: boolean;
      data?: unknown;
      event?: string;
      payload?: unknown;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    if (frame.kind === "res" && typeof frame.id === "string") {
      const entry = this.pending.get(frame.id);
      if (!entry) return;
      this.pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok) {
        entry.resolve(frame.data);
      } else {
        const code: GameSdkErrorCode = isGameSdkErrorCode(frame.error?.code)
          ? frame.error.code
          : "unsupported";
        entry.reject(
          this.createError(
            code,
            frame.error?.message || `Remote WS error (${code})`,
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

  private readonly handleWsClose = (event: WebSocketCloseEventLike): void => {
    this.ws?.removeEventListener("message", this.handleWsMessage);
    this.ws?.removeEventListener("close", this.handleWsClose);
    this._connected = false;
    this.ws = null;
    this.wsReadyPromise = null;
    const code: GameSdkErrorCode = event.code === 4001 ? "unauthorized" : "connection_closed";
    this.rejectAllPending(
      this.createError(code, event.reason || "Remote WebSocket connection closed"),
    );
    this.setCurrentRoom(null);
  };

  private wsRequest(op: string, payload: Record<string, unknown>, expectedSocket?: WebSocketLike): Promise<unknown> {
    const ws = this.ws;
    if (expectedSocket && ws !== expectedSocket) {
      return Promise.reject(this.createError("cancelled", "Remote client disconnected during request"));
    }
    if (!ws) {
      return Promise.reject(this.createError("not_connected", "Remote WebSocket is not connected"));
    }
    const id = `rem_${++this.reqCounter}`;
    const frame = JSON.stringify({ kind: "req", id, op, payload });
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.createError("timeout", `Remote WS request "${op}" timed out`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(frame);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(this.createError("connection_closed", `Failed to send "${op}"`, { cause: err }));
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
