import { PressMakeGameSdkError } from "./errors.js";
import {
  LoopbackWsGameSdkAdapter,
  type LoopbackWsGameSdkAdapterOptions,
} from "./loopback-ws-adapter.js";
import {
  OfflineGameSdkAdapter,
  type OfflineGameSdkAdapterOptions,
} from "./offline-adapter.js";
import {
  RemoteGameSdkAdapter,
  type RemoteFetchLike,
  type RemoteGameSdkAdapterOptions,
} from "./remote-adapter.js";
import type { GameSdkClient, GameSdkTransportAdapter } from "./types.js";

export {
  GAME_SDK_ERROR_CODES,
  PressMakeGameSdkError,
  isGameSdkError,
  isGameSdkErrorCode,
  type GameSdkErrorCode,
  type PressMakeGameSdkErrorOptions,
} from "./errors.js";

export {
  GAME_SDK_DEFAULT_TIMEOUT_MS,
  GAME_SDK_MAX_LEADERBOARD_LIMIT,
  GAME_SDK_MAX_ROOM_PLAYERS,
  GAME_SDK_MAX_SAVE_BYTES,
  GAME_SDK_MAX_SAVE_KEYS,
  type CloudSaveRecord,
  type CloudSaveStore,
  type CloudSaveWriteOptions,
  type CreateRoomOptions,
  type GameSdkClient,
  type GameSdkMode,
  type GameSdkTransportAdapter,
  type JoinRoomOptions,
  type JsonArray,
  type JsonObject,
  type JsonPrimitive,
  type JsonValue,
  type LeaderboardClient,
  type LeaderboardEntry,
  type LeaderboardQueryOptions,
  type LeaderboardScoreMode,
  type LeaderboardSubmitOptions,
  type RoomClient,
  type RoomMessage,
  type RoomPlayer,
  type RoomState,
  type SendRoomMessageOptions,
  type StorageLike,
  type WebSocketCloseEventLike,
  type WebSocketFactory,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from "./types.js";

export {
  OfflineGameSdkAdapter,
  type OfflineGameSdkAdapterOptions,
} from "./offline-adapter.js";

export { getPreviewGameServicesConfig, type PreviewGameServicesConfig } from "./preview-config.js";
export { createCheckpointRetryNotice, type CheckpointRetryMessage } from "./retry-notice.js";
export { createGameUndoHistory } from "./action-undo.js";

export {
  LoopbackWsGameSdkAdapter,
  type LoopbackWsGameSdkAdapterOptions,
} from "./loopback-ws-adapter.js";

export {
  RemoteGameSdkAdapter,
  type RemoteFetchLike,
  type RemoteGameSdkAdapterOptions,
} from "./remote-adapter.js";

export type CreateOfflineGameSdkOptions = {
  mode?: "offline";
  gameId?: string;
} & Omit<OfflineGameSdkAdapterOptions, "gameId">;

export type CreateLoopbackGameSdkOptions = {
  mode: "loopback-ws";
} & LoopbackWsGameSdkAdapterOptions;

export type CreateRemoteGameSdkOptions = {
  mode: "remote";
} & RemoteGameSdkAdapterOptions;

export type CreateGameSdkOptions =
  | CreateOfflineGameSdkOptions
  | CreateLoopbackGameSdkOptions
  | CreateRemoteGameSdkOptions;

function wrapClient(
  adapter: GameSdkTransportAdapter & { gameId: string; playerId: string; playerName: string },
): GameSdkClient {
  return {
    get mode() {
      return adapter.mode;
    },
    get connected() {
      return adapter.connected;
    },
    get gameId() {
      return adapter.gameId;
    },
    get playerId() {
      return adapter.playerId;
    },
    get playerName() {
      return adapter.playerName;
    },
    connect: () => adapter.connect(),
    disconnect: () => adapter.disconnect(),
    dispose: () => adapter.disconnect(),
    rooms: adapter.rooms,
    saves: adapter.saves,
    leaderboards: adapter.leaderboards,
  };
}

/**
 * Creates a Press Make Game SDK client.
 * Defaults strictly to "offline" mode with zero network requests and safe in-memory fallback.
 */
export function createGameSdk(options?: CreateGameSdkOptions): GameSdkClient {
  const mode = options?.mode ?? "offline";
  if (mode === "offline") {
    const opts = (options ?? {}) as CreateOfflineGameSdkOptions;
    const adapter = new OfflineGameSdkAdapter({
      gameId: opts.gameId ?? "pressmake-game",
      ...(opts.playerId !== undefined ? { playerId: opts.playerId } : {}),
      ...(opts.playerName !== undefined ? { playerName: opts.playerName } : {}),
      ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
      ...(opts.preferMemoryStorage !== undefined
        ? { preferMemoryStorage: opts.preferMemoryStorage }
        : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
      ...(opts.maxSaveBytes !== undefined ? { maxSaveBytes: opts.maxSaveBytes } : {}),
      ...(opts.maxSaveKeys !== undefined ? { maxSaveKeys: opts.maxSaveKeys } : {}),
    });
    return wrapClient(adapter);
  }
  if (mode === "loopback-ws") {
    const opts = options as CreateLoopbackGameSdkOptions;
    return wrapClient(new LoopbackWsGameSdkAdapter(opts));
  }
  if (mode === "remote") {
    const opts = options as CreateRemoteGameSdkOptions;
    return wrapClient(new RemoteGameSdkAdapter(opts));
  }
  throw new PressMakeGameSdkError("invalid_option", `Unsupported Game SDK mode: ${String(mode)}`);
}

export {
  createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue,
  type FixedStepPresentation,
} from "./fixed-step-presentation.js";

export { samplePlaytestSimulationTick } from "./playtest-capture.js";
