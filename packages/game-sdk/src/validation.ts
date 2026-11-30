import { PressMakeGameSdkError } from "./errors.js";
import {
  GAME_SDK_MAX_LEADERBOARD_LIMIT,
  GAME_SDK_MAX_ROOM_PLAYERS,
  GAME_SDK_MAX_SAVE_BYTES,
  type JsonValue,
} from "./types.js";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SAVE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MESSAGE_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function validateIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed)) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `Invalid ${label}: must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}`,
    );
  }
  return trimmed;
}

export function validateSaveKey(key: string): string {
  const trimmed = key.trim();
  if (!SAVE_KEY_RE.test(trimmed)) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `Invalid cloud save key "${key}": must be 1..64 safe identifier characters`,
    );
  }
  return trimmed;
}

export function validateMessageType(type: string): string {
  const trimmed = type.trim();
  if (!MESSAGE_TYPE_RE.test(trimmed)) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `Invalid room message type "${type}"`,
    );
  }
  return trimmed;
}

export function validatePlayerName(name: string | undefined, fallback: string): string {
  const raw = (name ?? fallback).trim();
  if (!raw) return fallback;
  return raw.slice(0, 48);
}

export function validateMaxPlayers(maxPlayers: number | undefined): number {
  const value = maxPlayers ?? 4;
  if (!Number.isInteger(value) || value < 1 || value > GAME_SDK_MAX_ROOM_PLAYERS) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `maxPlayers must be an integer between 1 and ${GAME_SDK_MAX_ROOM_PLAYERS}`,
    );
  }
  return value;
}

export function validateExpectedVersion(expectedVersion: number | undefined): number | undefined {
  if (expectedVersion === undefined) return undefined;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      "expectedVersion must be a non-negative safe integer",
    );
  }
  return expectedVersion;
}

export function serializeAndValidateSaveValue<T extends JsonValue>(
  value: T,
  maxBytes = GAME_SDK_MAX_SAVE_BYTES,
): { serialized: string; parsed: T; byteLength: number } {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    throw new PressMakeGameSdkError("invalid_option", "Cloud save value must be JSON-serializable", {
      cause: err,
    });
  }
  if (serialized === undefined) {
    throw new PressMakeGameSdkError("invalid_option", "Cloud save value cannot be undefined");
  }
  const byteLength = utf8ByteLength(serialized);
  if (byteLength > maxBytes) {
    throw new PressMakeGameSdkError(
      "quota_exceeded",
      `Cloud save payload (${byteLength} bytes) exceeds ${maxBytes}-byte limit`,
      { details: { byteLength, maxBytes } },
    );
  }
  const parsed = JSON.parse(serialized) as T;
  return { serialized, parsed, byteLength };
}

export function validateScore(score: number): number {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    throw new PressMakeGameSdkError("invalid_option", "Leaderboard score must be a finite number");
  }
  return score;
}

export function validateLeaderboardLimit(limit: number | undefined): number {
  const value = limit ?? 20;
  if (!Number.isInteger(value) || value < 1 || value > GAME_SDK_MAX_LEADERBOARD_LIMIT) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `Leaderboard limit must be an integer between 1 and ${GAME_SDK_MAX_LEADERBOARD_LIMIT}`,
    );
  }
  return value;
}

export function assertLoopbackWsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new PressMakeGameSdkError("invalid_option", `Invalid loopback WebSocket URL: ${rawUrl}`, {
      cause: err,
    });
  }
  if (parsed.protocol !== "ws:") {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `Loopback WS adapter requires ws:// protocol, got ${parsed.protocol}`,
    );
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new PressMakeGameSdkError(
      "invalid_option",
      `Loopback WS adapter strictly connects to 127.0.0.1, got ${parsed.hostname}`,
    );
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PressMakeGameSdkError(
      "invalid_option",
      "Loopback WS adapter requires an explicit valid port on 127.0.0.1",
    );
  }
  return parsed;
}

export function assertRemoteBaseUrl(rawUrl: string, allowLoopback = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new PressMakeGameSdkError("invalid_option", `Invalid remote baseUrl: ${rawUrl}`, {
      cause: err,
    });
  }
  if (parsed.username || parsed.password) {
    throw new PressMakeGameSdkError("invalid_option", "Remote URL must not embed credentials");
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:" && allowLoopback && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return parsed;
  }
  throw new PressMakeGameSdkError(
    "invalid_option",
    `Remote adapter requires https:// (got ${parsed.protocol}//${parsed.hostname})`,
  );
}

export function assertRemoteWsUrl(rawUrl: string, allowLoopback = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new PressMakeGameSdkError("invalid_option", `Invalid remote wsUrl: ${rawUrl}`, {
      cause: err,
    });
  }
  if (parsed.username || parsed.password) {
    throw new PressMakeGameSdkError("invalid_option", "Remote WebSocket URL must not embed credentials");
  }
  if (parsed.protocol === "wss:") {
    return parsed;
  }
  if (parsed.protocol === "ws:" && allowLoopback && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return parsed;
  }
  throw new PressMakeGameSdkError(
    "invalid_option",
    `Remote WebSocket requires wss:// (got ${parsed.protocol}//${parsed.hostname})`,
  );
}

export function cloneJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createRandomId(prefix: string): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `${prefix}_${cryptoObj.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}
