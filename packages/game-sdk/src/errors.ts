export const GAME_SDK_ERROR_CODES = [
  "not_configured",
  "invalid_option",
  "not_connected",
  "conflict",
  "quota_exceeded",
  "rate_limited",
  "unsupported",
  "timeout",
  "room_limit",
  "connection_closed",
  "cancelled",
  "offline",
  "unauthorized",
] as const;

export type GameSdkErrorCode = (typeof GAME_SDK_ERROR_CODES)[number];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(GAME_SDK_ERROR_CODES);

export function isGameSdkErrorCode(value: unknown): value is GameSdkErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}

export interface PressMakeGameSdkErrorOptions {
  details?: Readonly<Record<string, unknown>>;
  cause?: unknown;
}

export class PressMakeGameSdkError extends Error {
  readonly code: GameSdkErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: GameSdkErrorCode, message: string, options?: PressMakeGameSdkErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PressMakeGameSdkError";
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isGameSdkError(
  value: unknown,
  code?: GameSdkErrorCode,
): value is PressMakeGameSdkError {
  if (!(value instanceof PressMakeGameSdkError)) return false;
  return code === undefined ? true : value.code === code;
}
