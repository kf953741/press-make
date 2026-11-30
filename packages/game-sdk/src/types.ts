export const GAME_SDK_MAX_SAVE_BYTES = 64 * 1024;
export const GAME_SDK_MAX_SAVE_KEYS = 32;
export const GAME_SDK_MAX_ROOM_PLAYERS = 16;
export const GAME_SDK_DEFAULT_TIMEOUT_MS = 10_000;
export const GAME_SDK_MAX_LEADERBOARD_LIMIT = 100;

export type GameSdkMode = "offline" | "loopback-ws" | "remote";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export interface JsonObject {
  [key: string]: JsonValue;
}
export type JsonArray = JsonValue[];

export interface RoomPlayer {
  id: string;
  name: string;
  isHost: boolean;
  joinedAt: number;
  metadata?: JsonObject;
}

export interface RoomMessage<T extends JsonValue = JsonValue> {
  id: string;
  roomId: string;
  fromPlayerId: string;
  type: string;
  payload: T;
  seq: number;
  sentAt: number;
  toPlayerId?: string;
}

export interface RoomState {
  roomId: string;
  code: string;
  hostId: string;
  maxPlayers: number;
  createdAt: number;
  updatedAt: number;
  players: RoomPlayer[];
  metadata?: JsonObject;
}

export interface CreateRoomOptions {
  maxPlayers?: number;
  playerName?: string;
  metadata?: JsonObject;
}

export interface JoinRoomOptions {
  roomId?: string;
  code?: string;
  playerName?: string;
  metadata?: JsonObject;
}

export interface SendRoomMessageOptions {
  toPlayerId?: string;
}

export interface RoomClient {
  readonly currentRoom: RoomState | null;
  readonly localPlayerId: string;
  create(options?: CreateRoomOptions): Promise<RoomState>;
  join(options: JoinRoomOptions): Promise<RoomState>;
  leave(): Promise<void>;
  send<T extends JsonValue = JsonValue>(
    type: string,
    payload: T,
    options?: SendRoomMessageOptions,
  ): Promise<RoomMessage<T>>;
  onMessage<T extends JsonValue = JsonValue>(
    listener: (message: RoomMessage<T>) => void,
  ): () => void;
  onStateChange(listener: (state: RoomState | null) => void): () => void;
}

export interface CloudSaveRecord<T extends JsonValue = JsonValue> {
  key: string;
  value: T;
  version: number;
  updatedAt: number;
  byteLength: number;
}

export interface CloudSaveWriteOptions {
  /** Optimistic concurrency guard: 0 expects key not to exist; >0 expects exact current version. */
  expectedVersion?: number;
}

export interface CloudSaveStore {
  get<T extends JsonValue = JsonValue>(key: string): Promise<CloudSaveRecord<T> | null>;
  set<T extends JsonValue = JsonValue>(
    key: string,
    value: T,
    options?: CloudSaveWriteOptions,
  ): Promise<CloudSaveRecord<T>>;
  delete(key: string, options?: CloudSaveWriteOptions): Promise<boolean>;
  listKeys(): Promise<string[]>;
}

export type LeaderboardScoreMode = "best" | "latest" | "increment";

export interface LeaderboardEntry {
  rank: number;
  playerId: string;
  playerName: string;
  score: number;
  updatedAt: number;
  metadata?: JsonObject;
}

export interface LeaderboardSubmitOptions {
  playerName?: string;
  mode?: LeaderboardScoreMode;
  metadata?: JsonObject;
}

export interface LeaderboardQueryOptions {
  limit?: number;
}

export interface LeaderboardClient {
  submitScore(
    boardId: string,
    score: number,
    options?: LeaderboardSubmitOptions,
  ): Promise<LeaderboardEntry>;
  getTopScores(
    boardId: string,
    options?: LeaderboardQueryOptions,
  ): Promise<LeaderboardEntry[]>;
  getPlayerScore(boardId: string, playerId?: string): Promise<LeaderboardEntry | null>;
}

export interface GameSdkTransportAdapter {
  readonly mode: GameSdkMode;
  readonly connected: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  readonly rooms: RoomClient;
  readonly saves: CloudSaveStore;
  readonly leaderboards: LeaderboardClient;
}

export interface GameSdkClient extends GameSdkTransportAdapter {
  readonly gameId: string;
  readonly playerId: string;
  readonly playerName: string;
  dispose(): Promise<void>;
}

export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketCloseEventLike {
  code?: number;
  reason?: string;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  removeEventListener(type: "open", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  removeEventListener(type: "error", listener: (event: unknown) => void): void;
  removeEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
