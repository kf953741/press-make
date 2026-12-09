import {
  scrubCredentialPatterns,
  scrubMediaProviderText,
  type AiSettings,
  type AudioAssetMediaType,
  type MediaCapabilitiesStatus,
  type MediaModelRef,
  type MusicAdapterProtocol,
  type ProviderCatalogEntry,
  type SfxAdapterProtocol,
} from "@pressmake/protocol";
import { probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";
import { redactSecrets } from "./redact.js";

export type AudioCapability = "sfx" | "music";

export type AudioIntentResolutionMode = "explicit_request" | "configured_default" | "auto";

export type AudioActualSource = "external" | "built-in";

export type AudioReceiptState =
  | "verified"
  | "pending"
  | "unknown_outcome"
  | "failed"
  | "fallback_preview";

export type AudioIntentReasonCode =
  | "ok_external"
  | "ok_builtin_explicit"
  | "ok_builtin_auto"
  | "ok_builtin_preview"
  | "ok_ambient_loop_fallback"
  | "provider_not_found"
  | "provider_disabled"
  | "capability_unsupported"
  | "credentials_missing"
  | "secret_store_unreadable"
  | "model_invalid"
  | "auth_failed"
  | "quota_or_rate_limited"
  | "validation_failed"
  | "timeout"
  | "network_error"
  | "provider_error"
  | "invalid_payload"
  | "remote_pending"
  | "remote_unknown_outcome"
  | "procedural_consent_required"
  | "procedural_consent_mismatch"
  | "operation_provider_conflict"
  | "playback_decode_failed"
  | "no_provider_available";

export const AUDIO_PROVIDER_ERROR_CODES = [
  "subscription_required",
  "feature_not_available",
  "model_access_denied",
  "insufficient_credits",
  "quota_exceeded",
  "rate_limit_exceeded",
  "concurrent_limit_exceeded",
] as const;

export type AudioProviderErrorCode = (typeof AUDIO_PROVIDER_ERROR_CODES)[number];

export const AUDIO_PROVIDER_ERROR_CATEGORIES = [
  "auth_or_plan",
  "model_unavailable",
  "credits_or_quota",
  "rate_or_concurrency",
  "payment_unknown",
  "validation",
  "server_or_network_unknown",
] as const;

export type AudioProviderErrorCategory = (typeof AUDIO_PROVIDER_ERROR_CATEGORIES)[number];

export type AudioFallbackKind = "model_fallback" | "ambient_loop" | "builtin_preview";

export interface AudioProvenanceReceipt {
  readonly projectId: string;
  readonly sessionId?: string;
  readonly attemptId?: string;
  readonly operationId: string;
  readonly capability: AudioCapability;
  readonly requestedProvider: string;
  readonly requestedModel?: string;
  readonly actualProvider: string;
  readonly actualModel?: string;
  readonly actualSource: AudioActualSource;
  readonly state: AudioReceiptState;
  readonly reasonCode: AudioIntentReasonCode;
  readonly artifactSha256?: string;
  readonly format?: AudioAssetMediaType | string;
  readonly durationSec?: number;
  readonly sanitizedRemoteJobId?: string;
  readonly userNotice?: string;
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
  readonly httpStatus?: number;
  readonly providerErrorCode?: AudioProviderErrorCode;
  readonly providerErrorCategory?: AudioProviderErrorCategory;
  readonly providerRequestId?: string;
  readonly safeDiagnostic?: string;
  readonly fallbackKind?: AudioFallbackKind;
  readonly firstFailureDiagnostic?: string;
  readonly firstFailureCode?: AudioProviderErrorCode;
  readonly firstFailureHttpStatus?: number;
}

export interface ProceduralAudioConsent {
  readonly grantedByUser: true;
  readonly source: "workbench_ui" | "user_turn_confirmation";
  readonly projectId: string;
  readonly sessionId?: string;
  readonly operationId: string;
  readonly capability: AudioCapability | "procedural";
  readonly alternativeKind?: "builtin_preview" | "ambient_loop";
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
  readonly issuedAtMs?: number;
}

export interface AudioIntentAllowedDecision {
  readonly allowed: true;
  readonly mode: AudioIntentResolutionMode;
  readonly capability: AudioCapability;
  readonly provider: ProviderCatalogEntry;
  readonly modelId: string;
  readonly protocol: SfxAdapterProtocol | MusicAdapterProtocol;
  readonly source: AudioActualSource;
  readonly requestedProvider: string;
  readonly requestedProviderName: string;
  readonly requestedModel?: string;
  readonly reasonCode:
    | "ok_external"
    | "ok_builtin_explicit"
    | "ok_builtin_auto"
    | "ok_builtin_preview";
  readonly badgeLabel: string;
  readonly statusCopy: string;
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
}

export interface AudioIntentBlockedDecision {
  readonly allowed: false;
  readonly mode: AudioIntentResolutionMode;
  readonly capability: AudioCapability;
  readonly requestedProvider: string;
  readonly requestedProviderName: string;
  readonly requestedModel?: string;
  readonly reasonCode: AudioIntentReasonCode;
  readonly userNotice: string;
  readonly detail: string;
  readonly canOfferBuiltinPreview: boolean;
}

export type AudioIntentDecision = AudioIntentAllowedDecision | AudioIntentBlockedDecision;

export interface AudioProviderErrorClassification {
  readonly reasonCode: AudioIntentReasonCode;
  readonly httpStatus?: number;
  readonly confirmedNotExecuted: boolean;
  readonly safeDiagnostic: string;
  readonly providerErrorCode?: AudioProviderErrorCode;
  readonly providerErrorCategory?: AudioProviderErrorCategory;
  readonly safeProviderReason?: string;
  readonly providerRequestId?: string;
  readonly retryAfterMs?: number;
}

export class AudioIntentPolicyError extends Error {
  readonly reasonCode: AudioIntentReasonCode;
  readonly capability: AudioCapability | "procedural";
  readonly userNotice: string;
  readonly requestedProvider?: string;
  readonly canOfferBuiltinPreview: boolean;

  constructor(params: {
    message: string;
    reasonCode: AudioIntentReasonCode;
    capability: AudioCapability | "procedural";
    userNotice: string;
    requestedProvider?: string;
    canOfferBuiltinPreview?: boolean;
  }) {
    super(params.message);
    this.name = "AudioIntentPolicyError";
    this.reasonCode = params.reasonCode;
    this.capability = params.capability;
    this.userNotice = params.userNotice;
    if (params.requestedProvider) this.requestedProvider = params.requestedProvider;
    this.canOfferBuiltinPreview = params.canOfferBuiltinPreview ?? true;
  }
}

export interface TaggedAudioProviderError extends Error {
  audioReasonCode?: AudioIntentReasonCode;
  httpStatus?: number;
  confirmedNotExecuted?: boolean;
  providerErrorCode?: AudioProviderErrorCode;
  providerErrorCategory?: AudioProviderErrorCategory;
  safeProviderReason?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
}

export const PROCEDURAL_AUDIO_PROVIDER_ID = "pressmake-procedural";
export const BUILTIN_AUDIO_LABEL_ZH = "内置音频";

const BUILTIN_PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  elevenlabs: "ElevenLabs",
  minimax: "MiniMax 音频",
  fal: "fal.ai 音效与音乐",
  "pressmake-procedural": BUILTIN_AUDIO_LABEL_ZH,
  openai: "OpenAI",
  google: "Google Gemini",
};

const DEFAULT_FALLBACK_MODELS: Readonly<Record<AudioCapability, Readonly<Record<string, string>>>> = {
  sfx: {
    "elevenlabs-sfx": "eleven_text_to_sound_v3",
    "fal-sfx": "fal-ai/stable-audio-25/text-to-audio",
    "openai-compat-sfx": "sfx-1",
    "procedural-wav": "procedural-sfx",
  },
  music: {
    "elevenlabs-music": "music_v2_5",
    "minimax-music": "music-3.0",
    "fal-music": "fal-ai/stable-audio-25/text-to-audio",
    "openai-compat-music": "music-1",
    "procedural-wav": "procedural-bgm",
  },
};

const EXTRA_QUERY_SECRET_RE =
  /([?&](?:token|access_token|api_key|apikey|key|secret|sig|signature|auth|credential|xi-api-key)=)[^&\s"'<>)}\]]+/gi;
const EXTRA_HEADER_SECRET_RE =
  /(\b(?:xi-api-key|x-api-key|authorization|proxy-authorization|api[_-]?key)["']?\s*[:=]\s*["']?(?:(?:Bearer|Key|Basic)\s+)?)[^\s,"';}\]>]+/gi;
const EXTRA_AUTH_SCHEME_RE = /(\b(?:Bearer|Key)\s+)(?:\[REDACTED_SECRET\]|[A-Za-z0-9._~+/=-]{4,})/gi;
const EXTRA_TOKEN_PREFIX_RE = /\b(?:(?:sk|tsk|msy)[_-]|xi_|xi-(?!api-key\b))[A-Za-z0-9._-]{6,}\b/gi;
const SAFE_REMOTE_JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_PROVIDER_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,95}$/;
const DIAGNOSTIC_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const DIAGNOSTIC_ACCOUNT_KV_RE =
  /\b(?:account|user|org|organization|workspace|customer|team|tenant|subscription)[_-]?id["']?\s*[:=]\s*["']?[^\s,;}"']+/gi;
const DIAGNOSTIC_LOCAL_PATH_RE =
  /(?:[A-Za-z]:\\[^\s"'<>)}\]]+|\\\\[^\s\\"'<>)}\]]+\\[^\s"'<>)}\]]+|(?:^|[\s("'`])\/(?:Users|home|var|tmp|private|etc|opt|Library|Applications|Volumes)\/[^\s"'<>)}\]]+)/gi;
const DIAGNOSTIC_HTML_TAG_RE = /<[^>]{1,200}>/g;
const AUDIO_PROVIDER_ERROR_CODE_SET: ReadonlySet<string> = new Set(AUDIO_PROVIDER_ERROR_CODES);
const AUDIO_PROVIDER_ERROR_CATEGORY_SET: ReadonlySet<string> = new Set(AUDIO_PROVIDER_ERROR_CATEGORIES);
const AUDIO_FALLBACK_KIND_SET: ReadonlySet<string> = new Set(["model_fallback", "ambient_loop", "builtin_preview"]);

export function isProceduralAudioProviderId(providerId: string | null | undefined): boolean {
  const normalized = providerId?.trim().toLowerCase();
  return normalized === PROCEDURAL_AUDIO_PROVIDER_ID;
}

export function isProceduralProtocol(protocol: string | null | undefined): boolean {
  return protocol === "procedural-wav";
}

export function audioCapabilityLabelZh(capability: AudioCapability): "音效" | "音乐" {
  return capability === "music" ? "音乐" : "音效";
}

export function resolveAudioProviderDisplayName(
  providerId: string | null | undefined,
  providers?: readonly ProviderCatalogEntry[],
): string {
  const cleanId = providerId?.trim() || "";
  if (!cleanId) return "音频服务商";
  if (isProceduralAudioProviderId(cleanId)) return BUILTIN_AUDIO_LABEL_ZH;
  const fromCatalog = providers?.find((entry) => entry.id === cleanId)?.displayName?.trim();
  if (fromCatalog) return fromCatalog;
  return BUILTIN_PROVIDER_DISPLAY_NAMES[cleanId] ?? cleanId;
}

/**
 * Exact plain-Chinese copy table (Item 68 co-design specification).
 */
export function formatAudioProviderUnavailableNotice(
  providerName: string,
  capability: AudioCapability,
): string {
  const capLabel = audioCapabilityLabelZh(capability);
  const safeName = redactAudioDiagnostics(providerName.trim() || "外部音频服务商");
  return `${safeName} ${capLabel}暂不可用。请检查服务商连接，或选择「试用内置${capLabel}」。`;
}

export function formatAudioExternalPendingNotice(providerName: string): string {
  const safeName = redactAudioDiagnostics(providerName.trim() || "外部音频服务商");
  return `${safeName} 已收到请求。可在音频任务中查看进度。`;
}

export function formatAudioUnknownOutcomeNotice(providerName: string): string {
  const safeName = redactAudioDiagnostics(providerName.trim() || "外部音频服务商");
  return `${safeName} 任务状态暂无法确认。请先查看原任务结果。`;
}

export function formatBuiltinPreviewPendingNotice(capability: AudioCapability): string {
  const capLabel = audioCapabilityLabelZh(capability);
  return `正在生成内置试听${capLabel}。`;
}

export function formatBuiltinPreviewCompletedBadge(originExternalProviderName?: string): string {
  const cleanOrigin = originExternalProviderName?.trim();
  if (!cleanOrigin) return BUILTIN_AUDIO_LABEL_ZH;
  return `内置试听 · 原 ${redactAudioDiagnostics(cleanOrigin)} 任务未完成`;
}

export function formatExternalAudioVerifiedBadge(
  providerName: string,
  opts?: { durationSec?: number; model?: string },
): string {
  const safeName = redactAudioDiagnostics(providerName.trim() || "外部音频");
  const base = `${safeName} · 已生成`;
  const parts = [base];
  if (opts?.durationSec !== undefined && Number.isFinite(opts.durationSec) && opts.durationSec > 0) {
    parts.push(`${opts.durationSec.toFixed(1)}s`);
  }
  if (opts?.model?.trim()) {
    parts.push(redactAudioDiagnostics(opts.model.trim()));
  }
  return parts.join(" · ");
}

export function formatAudioPlaybackFallbackWarning(cueLabel: string): string {
  const safeLabel = redactAudioDiagnostics(cueLabel.trim() || "音频");
  return `本局的「${safeLabel}」音效读取失败，暂用内置音效。`;
}

export function formatAmbientLoopFallbackBadge(originExternalProviderName?: string): string {
  const cleanOrigin = originExternalProviderName?.trim();
  const safeOrigin = cleanOrigin ? redactAudioDiagnostics(cleanOrigin) : "ElevenLabs";
  return `连续氛围声 · ${safeOrigin} 音效循环（原 ${safeOrigin} 音乐未完成）`;
}

export function formatAudioProviderDetailedUnavailableNotice(params: {
  providerName: string;
  capability: AudioCapability;
  classification: AudioProviderErrorClassification;
  canOfferAmbientLoop?: boolean;
}): string {
  const { providerName, capability, classification, canOfferAmbientLoop } = params;
  const safeName = redactAudioDiagnostics(providerName.trim() || "外部音频服务商");
  const capLabel = audioCapabilityLabelZh(capability);
  const altHint =
    capability === "music" && canOfferAmbientLoop
      ? "或选择「连续氛围声」/「试用内置音乐」"
      : `或选择「试用内置${capLabel}」`;

  switch (classification.providerErrorCode) {
    case "subscription_required":
      return `${safeName} ${capLabel}需要更高订阅套餐（subscription_required），${altHint}。`;
    case "feature_not_available":
      return `${safeName} 当前账号未开放此${capLabel}功能（feature_not_available），${altHint}。`;
    case "model_access_denied":
      return `${safeName} 所选${capLabel}模型暂不可用（model_access_denied），请切换模型，${altHint}。`;
    case "insufficient_credits":
      return `${safeName} 账户额度不足（insufficient_credits），请充值后重试，${altHint}。`;
    case "quota_exceeded":
      return `${safeName} 已达账户配额上限（quota_exceeded），请检查额度，${altHint}。`;
    case "rate_limit_exceeded":
      return `${safeName} 请求频率受限（rate_limit_exceeded），请稍后重试，${altHint}。`;
    case "concurrent_limit_exceeded":
      return `${safeName} 并发请求数达上限（concurrent_limit_exceeded），请稍后重试，${altHint}。`;
    default:
      if (classification.httpStatus === 402 || classification.providerErrorCategory === "payment_unknown") {
        return `${safeName} ${capLabel}暂不可用（HTTP 402，服务商未提供具体原因）。请检查账户或订阅状态，${altHint}。`;
      }
      if (classification.httpStatus === 429) {
        return `${safeName} 暂时限制${capLabel}请求（HTTP 429），请稍后重试，${altHint}。`;
      }
      return formatAudioProviderUnavailableNotice(providerName, capability);
  }
}

export function isKnownAudioProviderErrorCode(value: unknown): value is AudioProviderErrorCode {
  return typeof value === "string" && AUDIO_PROVIDER_ERROR_CODE_SET.has(value);
}

export function isKnownAudioProviderErrorCategory(value: unknown): value is AudioProviderErrorCategory {
  return typeof value === "string" && AUDIO_PROVIDER_ERROR_CATEGORY_SET.has(value);
}

export function sanitizeAudioProviderDiagnosticText(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
  maxChars = 180,
): string {
  if (!text) return "";
  let out = redactAudioDiagnostics(text, secrets);
  out = out.replace(DIAGNOSTIC_HTML_TAG_RE, " ");
  out = out.replace(DIAGNOSTIC_EMAIL_RE, "[REDACTED_ACCOUNT]");
  out = out.replace(DIAGNOSTIC_ACCOUNT_KV_RE, "[REDACTED_ACCOUNT]");
  out = out.replace(DIAGNOSTIC_LOCAL_PATH_RE, (match) => (match.startsWith(" ") ? " [REDACTED_PATH]" : "[REDACTED_PATH]"));
  out = out.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s{2,}/g, " ").trim();
  const limit = Math.max(16, Math.min(300, Math.floor(maxChars)));
  return out.length > limit ? `${out.slice(0, limit - 1).trimEnd()}…` : out;
}

export function sanitizeProviderRequestId(
  rawId: string | null | undefined,
  secrets: readonly (string | null | undefined)[] = [],
): string | undefined {
  const clean = rawId?.trim();
  if (!clean || !SAFE_PROVIDER_REQUEST_ID_RE.test(clean)) return undefined;
  if (clean.includes("@") || clean.includes("/") || clean.includes("\\")) return undefined;
  if (/^(?:sk|tsk|msy|xi)[_-]/i.test(clean)) return undefined;
  const redacted = redactAudioDiagnostics(clean, secrets);
  if (redacted !== clean || redacted.includes("[REDACTED")) return undefined;
  return clean;
}

export function parseRetryAfterHeaderMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  const raw = headerValue?.trim();
  if (!raw || raw.length > 64) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(3_600_000, Math.round(seconds * 1000));
  }
  const parsedDate = Date.parse(raw);
  if (!Number.isFinite(parsedDate)) return undefined;
  return Math.min(3_600_000, Math.max(0, Math.round(parsedDate - nowMs)));
}

export function deriveAudioFallbackSubKey(
  rootOperationId: string,
  kind: "model" | "ambient",
  discriminator: string,
): string {
  const cleanRoot = rootOperationId.trim();
  const digest = sha256Hex(Buffer.from(`${cleanRoot}\0${kind}\0${discriminator.trim()}`)).slice(0, 16);
  const safePrefix = cleanRoot.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 72) || "op";
  return `${safePrefix}-fb-${kind}-${digest}`;
}

/**
 * Strict redaction utility for all audio notices, receipts, media journal records,
 * turn events, IPC payloads, and logs. Strips API keys, auth headers, query tokens,
 * signed URLs, and arbitrary known stored secrets.
 */
export function redactAudioDiagnostics(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  if (!text) return text;
  let out = redactSecrets(text, secrets);
  out = scrubMediaProviderText(out);
  out = scrubCredentialPatterns(out);
  out = out.replace(EXTRA_QUERY_SECRET_RE, "$1[REDACTED_SECRET]");
  out = out.replace(EXTRA_HEADER_SECRET_RE, "$1[REDACTED_SECRET]");
  out = out.replace(EXTRA_AUTH_SCHEME_RE, "$1[REDACTED_SECRET]");
  out = out.replace(EXTRA_TOKEN_PREFIX_RE, "[REDACTED_SECRET]");
  return out;
}

export function sanitizeRemoteJobId(
  rawId: string | null | undefined,
  secrets: readonly (string | null | undefined)[] = [],
): string | undefined {
  const clean = rawId?.trim();
  if (!clean || !SAFE_REMOTE_JOB_ID_RE.test(clean)) return undefined;
  const redacted = redactAudioDiagnostics(clean, secrets);
  if (redacted !== clean || redacted.includes("[REDACTED")) return undefined;
  return clean;
}

const AUDIO_MIME_TYPES = new Map<string, AudioAssetMediaType>([
  ["audio/mpeg", "audio/mpeg"], ["audio/mp3", "audio/mpeg"],
  ["audio/wav", "audio/wav"], ["audio/wave", "audio/wav"], ["audio/x-wav", "audio/wav"],
  ["audio/ogg", "audio/ogg"], ["application/ogg", "audio/ogg"],
  ["audio/flac", "audio/flac"], ["audio/x-flac", "audio/flac"],
  ["audio/mp4", "audio/mp4"], ["audio/m4a", "audio/mp4"], ["audio/x-m4a", "audio/mp4"],
]);

export function resolveAudioResponseMime(
  contentType: string | null,
): AudioAssetMediaType | "json" | "unspecified" | null {
  const mime = (contentType?.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (!mime || mime === "application/octet-stream" || mime === "binary/octet-stream") return "unspecified";
  if (mime === "application/json" || /^application\/[\w.+-]+\+json$/.test(mime)) return "json";
  return AUDIO_MIME_TYPES.get(mime) ?? null;
}

export function sanitizeAudioReceipt(
  receipt: AudioProvenanceReceipt,
  secrets: readonly (string | null | undefined)[] = [],
): AudioProvenanceReceipt {
  const cleanText = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return redactAudioDiagnostics(trimmed, secrets).slice(0, 300);
  };
  const safeRemoteId = sanitizeRemoteJobId(receipt.sanitizedRemoteJobId, secrets);
  const safeOriginProvider = cleanText(receipt.originExternalProvider);
  const safeOriginOperationId = cleanText(receipt.originExternalOperationId);
  const safeRequestedModel = cleanText(receipt.requestedModel);
  const safeActualModel = cleanText(receipt.actualModel);
  const safeFormat = cleanText(receipt.format);
  const safeNotice = cleanText(receipt.userNotice);
  const safeSessionId = cleanText(receipt.sessionId);
  const safeAttemptId = cleanText(receipt.attemptId);
  const safeSha256 =
    typeof receipt.artifactSha256 === "string" && /^[0-9a-f]{64}$/i.test(receipt.artifactSha256.trim())
      ? receipt.artifactSha256.trim().toLowerCase()
      : undefined;
  const safeHttpStatus =
    typeof receipt.httpStatus === "number" && Number.isInteger(receipt.httpStatus) &&
    receipt.httpStatus >= 100 && receipt.httpStatus <= 599
      ? receipt.httpStatus
      : undefined;
  const safeProviderErrorCode = isKnownAudioProviderErrorCode(receipt.providerErrorCode)
    ? receipt.providerErrorCode
    : undefined;
  const safeProviderErrorCategory = isKnownAudioProviderErrorCategory(receipt.providerErrorCategory)
    ? receipt.providerErrorCategory
    : undefined;
  const safeProviderRequestId = sanitizeProviderRequestId(receipt.providerRequestId, secrets);
  const safeDiagnostic = receipt.safeDiagnostic
    ? sanitizeAudioProviderDiagnosticText(receipt.safeDiagnostic, secrets, 180) || undefined
    : undefined;
  const safeFallbackKind =
    typeof receipt.fallbackKind === "string" && AUDIO_FALLBACK_KIND_SET.has(receipt.fallbackKind)
      ? receipt.fallbackKind
      : undefined;
  const safeFirstFailureDiagnostic = receipt.firstFailureDiagnostic
    ? sanitizeAudioProviderDiagnosticText(receipt.firstFailureDiagnostic, secrets, 180) || undefined
    : undefined;
  const safeFirstFailureCode = isKnownAudioProviderErrorCode(receipt.firstFailureCode)
    ? receipt.firstFailureCode
    : undefined;
  const safeFirstFailureHttpStatus =
    typeof receipt.firstFailureHttpStatus === "number" && Number.isInteger(receipt.firstFailureHttpStatus) &&
    receipt.firstFailureHttpStatus >= 100 && receipt.firstFailureHttpStatus <= 599
      ? receipt.firstFailureHttpStatus
      : undefined;

  return {
    projectId: cleanText(receipt.projectId) ?? "unknown-project",
    ...(safeSessionId ? { sessionId: safeSessionId } : {}),
    ...(safeAttemptId ? { attemptId: safeAttemptId } : {}),
    operationId: cleanText(receipt.operationId) ?? "unknown-operation",
    capability: receipt.capability,
    requestedProvider: cleanText(receipt.requestedProvider) ?? "auto",
    ...(safeRequestedModel ? { requestedModel: safeRequestedModel } : {}),
    actualProvider: cleanText(receipt.actualProvider) ?? "none",
    ...(safeActualModel ? { actualModel: safeActualModel } : {}),
    actualSource: receipt.actualSource,
    state: receipt.state,
    reasonCode: receipt.reasonCode,
    ...(safeSha256 ? { artifactSha256: safeSha256 } : {}),
    ...(safeFormat ? { format: safeFormat } : {}),
    ...(typeof receipt.durationSec === "number" && Number.isFinite(receipt.durationSec) && receipt.durationSec >= 0
      ? { durationSec: receipt.durationSec }
      : {}),
    ...(safeRemoteId ? { sanitizedRemoteJobId: safeRemoteId } : {}),
    ...(safeNotice ? { userNotice: safeNotice } : {}),
    ...(safeOriginProvider ? { originExternalProvider: safeOriginProvider } : {}),
    ...(safeOriginOperationId ? { originExternalOperationId: safeOriginOperationId } : {}),
    ...(safeHttpStatus !== undefined ? { httpStatus: safeHttpStatus } : {}),
    ...(safeProviderErrorCode ? { providerErrorCode: safeProviderErrorCode } : {}),
    ...(safeProviderErrorCategory ? { providerErrorCategory: safeProviderErrorCategory } : {}),
    ...(safeProviderRequestId ? { providerRequestId: safeProviderRequestId } : {}),
    ...(safeDiagnostic ? { safeDiagnostic } : {}),
    ...(safeFallbackKind ? { fallbackKind: safeFallbackKind } : {}),
    ...(safeFirstFailureDiagnostic ? { firstFailureDiagnostic: safeFirstFailureDiagnostic } : {}),
    ...(safeFirstFailureCode ? { firstFailureCode: safeFirstFailureCode } : {}),
    ...(safeFirstFailureHttpStatus !== undefined ? { firstFailureHttpStatus: safeFirstFailureHttpStatus } : {}),
  };
}

export function tagAudioProviderError<T extends Error>(
  error: T,
  meta: {
    reasonCode: AudioIntentReasonCode;
    httpStatus?: number;
    confirmedNotExecuted?: boolean;
    providerErrorCode?: AudioProviderErrorCode;
    providerErrorCategory?: AudioProviderErrorCategory;
    safeProviderReason?: string;
    providerRequestId?: string;
    retryAfterMs?: number;
  },
): T & TaggedAudioProviderError {
  const tagged = error as T & TaggedAudioProviderError;
  tagged.audioReasonCode = meta.reasonCode;
  if (meta.httpStatus !== undefined) tagged.httpStatus = meta.httpStatus;
  if (meta.confirmedNotExecuted !== undefined) tagged.confirmedNotExecuted = meta.confirmedNotExecuted;
  if (meta.providerErrorCode) tagged.providerErrorCode = meta.providerErrorCode;
  if (meta.providerErrorCategory) tagged.providerErrorCategory = meta.providerErrorCategory;
  if (meta.safeProviderReason) tagged.safeProviderReason = meta.safeProviderReason;
  if (meta.providerRequestId) tagged.providerRequestId = meta.providerRequestId;
  if (meta.retryAfterMs !== undefined && Number.isFinite(meta.retryAfterMs) && meta.retryAfterMs >= 0) {
    tagged.retryAfterMs = meta.retryAfterMs;
  }
  return tagged;
}

export function classifyAudioHttpStatus(status: number): {
  reasonCode: AudioIntentReasonCode;
  confirmedNotExecuted: boolean;
  label: string;
} {
  if (status === 401 || status === 403) {
    return { reasonCode: "auth_failed", confirmedNotExecuted: true, label: `authentication or permission failed (HTTP ${status})` };
  }
  if (status === 402 || status === 429) {
    return { reasonCode: "quota_or_rate_limited", confirmedNotExecuted: true, label: `quota or rate limit exceeded (HTTP ${status})` };
  }
  if (status === 400 || status === 422) {
    return { reasonCode: "validation_failed", confirmedNotExecuted: true, label: `invalid request parameters (HTTP ${status})` };
  }
  if (status >= 500 && status < 600) {
    return { reasonCode: "provider_error", confirmedNotExecuted: false, label: `upstream server error (HTTP ${status})` };
  }
  return { reasonCode: "provider_error", confirmedNotExecuted: false, label: `provider HTTP ${status}` };
}

export function classifyAudioProviderError(
  err: unknown,
  secrets: readonly (string | null | undefined)[] = [],
): AudioProviderErrorClassification {
  const tagged = err instanceof Error ? (err as TaggedAudioProviderError) : undefined;
  const rawMessage = err instanceof Error ? err.message : String(err ?? "Unknown audio error");
  const safeMessage = redactAudioDiagnostics(rawMessage, secrets);

  if (tagged?.audioReasonCode) {
    const providerErrorCode = isKnownAudioProviderErrorCode(tagged.providerErrorCode)
      ? tagged.providerErrorCode
      : undefined;
    const providerErrorCategory = isKnownAudioProviderErrorCategory(tagged.providerErrorCategory)
      ? tagged.providerErrorCategory
      : undefined;
    const safeProviderReason = tagged.safeProviderReason
      ? sanitizeAudioProviderDiagnosticText(tagged.safeProviderReason, secrets, 140) || undefined
      : undefined;
    const providerRequestId = sanitizeProviderRequestId(tagged.providerRequestId, secrets);
    const retryAfterMs =
      typeof tagged.retryAfterMs === "number" && Number.isFinite(tagged.retryAfterMs) && tagged.retryAfterMs >= 0
        ? tagged.retryAfterMs
        : undefined;
    const baseDiag = safeProviderReason
      ? `${safeProviderReason}${providerErrorCode ? ` [${providerErrorCode}]` : ""}${tagged.httpStatus ? ` (HTTP ${tagged.httpStatus}${providerRequestId ? `, request-id: ${providerRequestId}` : ""})` : providerRequestId ? ` (request-id: ${providerRequestId})` : ""}`
      : `${safeDiagnosticForReason(tagged.audioReasonCode, tagged.httpStatus)}${providerRequestId ? ` [request-id: ${providerRequestId}]` : ""}`;
    return {
      reasonCode: tagged.audioReasonCode,
      ...(tagged.httpStatus !== undefined ? { httpStatus: tagged.httpStatus } : {}),
      confirmedNotExecuted: tagged.confirmedNotExecuted ?? false,
      safeDiagnostic: sanitizeAudioProviderDiagnosticText(baseDiag, secrets, 180),
      ...(providerErrorCode ? { providerErrorCode } : {}),
      ...(providerErrorCategory ? { providerErrorCategory } : {}),
      ...(safeProviderReason ? { safeProviderReason } : {}),
      ...(providerRequestId ? { providerRequestId } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(safeMessage);
  const httpStatus = tagged?.httpStatus ?? (httpMatch ? Number(httpMatch[1]) : undefined);
  if (httpStatus !== undefined && Number.isFinite(httpStatus)) {
    const classified = classifyAudioHttpStatus(httpStatus);
    return {
      reasonCode: classified.reasonCode,
      httpStatus,
      confirmedNotExecuted: tagged?.confirmedNotExecuted ?? classified.confirmedNotExecuted,
      safeDiagnostic: classified.label,
    };
  }

  const lower = safeMessage.toLowerCase();
  if (
    tagged?.name === "TimeoutError" ||
    tagged?.name === "AbortError" ||
    /timed?\s*out|timeout|aborted/i.test(lower)
  ) {
    return {
      reasonCode: "timeout",
      confirmedNotExecuted: false,
      safeDiagnostic: "request timed out",
    };
  }

  if (
    /empty audio|empty response|invalid binary audio|invalid audio|non-audio content-type|unexpected html|exceeds .*limit|decoded audio size|zero duration|duration must be positive|invalid base64 audio|did not include.*audio|did not contain.*audio/i.test(
      lower,
    )
  ) {
    return {
      reasonCode: "invalid_payload",
      confirmedNotExecuted: false,
      safeDiagnostic: "provider returned empty or invalid audio payload",
    };
  }

  if (/api key.*required|xi-api-key|unauthorized|forbidden|authentication/i.test(lower)) {
    return {
      reasonCode: "auth_failed",
      confirmedNotExecuted: true,
      safeDiagnostic: "provider credentials missing or rejected",
    };
  }

  if (/rate limit|quota|too many requests|insufficient balance|code 1008/i.test(lower)) {
    return {
      reasonCode: "quota_or_rate_limited",
      confirmedNotExecuted: true,
      safeDiagnostic: "provider quota or rate limit exceeded",
    };
  }

  if (/prompt must not be empty|durationsec must be|promptinfluence must be|valid model path|base url|code 2013/i.test(lower)) {
    return {
      reasonCode: "validation_failed",
      confirmedNotExecuted: true,
      safeDiagnostic: "invalid audio generation request",
    };
  }

  if (/fetch failed|network|econnreset|econnrefused|enotfound|etimedout|socket|connection closed/i.test(lower)) {
    return {
      reasonCode: "network_error",
      confirmedNotExecuted: false,
      safeDiagnostic: "network error communicating with audio provider",
    };
  }

  return {
    reasonCode: "provider_error",
    confirmedNotExecuted: false,
    safeDiagnostic: "audio provider request failed",
  };
}

function safeDiagnosticForReason(reasonCode: AudioIntentReasonCode, httpStatus?: number): string {
  const statusSuffix = httpStatus ? ` (HTTP ${httpStatus})` : "";
  switch (reasonCode) {
    case "auth_failed":
      return `authentication or permission failed${statusSuffix}`;
    case "quota_or_rate_limited":
      return `tier quota or rate limit reached${statusSuffix}`;
    case "validation_failed":
      return `request parameters rejected${statusSuffix}`;
    case "timeout":
      return "request timed out";
    case "network_error":
      return "network error contacting audio provider";
    case "invalid_payload":
      return "provider returned empty, oversized, or invalid audio payload";
    case "credentials_missing":
      return "provider API key is missing";
    case "secret_store_unreadable":
      return "credential vault could not be decrypted";
    case "provider_disabled":
      return "selected audio provider is disabled";
    case "capability_unsupported":
      return "selected provider does not support this audio capability";
    case "provider_not_found":
      return "selected audio provider is not registered";
    case "model_invalid":
      return "configured audio model is invalid";
    case "procedural_consent_required":
      return "explicit user confirmation is required before using built-in procedural audio";
    case "procedural_consent_mismatch":
      return "procedural audio confirmation does not match this project, session, operation, or capability";
    case "operation_provider_conflict":
      return "cannot replace an existing external audio operation ID with built-in audio";
    case "remote_pending":
      return "external audio task is still running";
    case "remote_unknown_outcome":
      return "external audio task outcome is uncertain and requires reconciliation";
    case "playback_decode_failed":
      return "external audio file failed to decode during preview playback";
    default:
      return `audio provider error${statusSuffix}`;
  }
}

function protocolForCapability(
  provider: ProviderCatalogEntry,
  capability: AudioCapability,
): SfxAdapterProtocol | MusicAdapterProtocol | undefined {
  return capability === "sfx" ? provider.sfxProtocol : provider.musicProtocol;
}

function modelsForCapability(provider: ProviderCatalogEntry, capability: AudioCapability): readonly string[] {
  return capability === "sfx" ? provider.sfxModels : provider.musicModels;
}

export function isRegisteredAudioModel(provider: ProviderCatalogEntry, capability: AudioCapability, model: string): boolean {
  return modelsForCapability(provider, capability).includes(model);
}

function defaultModelForProvider(
  provider: ProviderCatalogEntry,
  capability: AudioCapability,
  requestedModel?: string,
): string {
  const cleanRequested = requestedModel?.trim();
  if (cleanRequested) return cleanRequested;
  const catalogFirst = modelsForCapability(provider, capability)[0]?.trim();
  if (catalogFirst) return catalogFirst;
  const protocol = protocolForCapability(provider, capability);
  if (protocol && DEFAULT_FALLBACK_MODELS[capability][protocol]) {
    return DEFAULT_FALLBACK_MODELS[capability][protocol]!;
  }
  return capability === "sfx" ? "sfx-1" : "music-1";
}

function isExternalAudioProviderForCapability(
  provider: ProviderCatalogEntry,
  capability: AudioCapability,
): boolean {
  if (isProceduralAudioProviderId(provider.id)) return false;
  const protocol = protocolForCapability(provider, capability);
  if (!protocol || isProceduralProtocol(protocol)) return false;
  return provider.capabilities.includes(capability);
}

/**
 * Returns true when an external provider was explicitly intended by the user for `capability`
 * (either custom provider left enabled, explicit settings.providers override left enabled,
 * or connected in SecretStore/loopback and enabled).
 * Knowingly disabled unused providers (`enabled === false`) stay out of Auto.
 */
export function isIntendedEnabledExternalAudioProvider(
  provider: ProviderCatalogEntry,
  settings: AiSettings,
  capability: AudioCapability,
): boolean {
  if (!isExternalAudioProviderForCapability(provider, capability)) return false;
  if (!provider.enabled) return false;
  if (provider.connected) return true;
  if (provider.kind === "custom") return true;
  const override = settings.providers?.[provider.id];
  if (override !== undefined && override.enabled !== false) return true;
  return false;
}

export function findBrokenIntendedExternalAudioProvider(
  settings: AiSettings,
  providers: readonly ProviderCatalogEntry[],
  capability: AudioCapability,
): ProviderCatalogEntry | null {
  for (const provider of providers) {
    if (!isIntendedEnabledExternalAudioProvider(provider, settings, capability)) continue;
    if (!provider.connected || modelsForCapability(provider, capability).length === 0) return provider;
  }
  return null;
}

export interface IntendedExternalAudioSummary {
  readonly providerId: string;
  readonly providerName: string;
  readonly usable: boolean;
  readonly reasonCode?: AudioIntentReasonCode;
}

/**
 * Summarizes whether an external provider is intended for a capability, independently for SFX and BGM.
 * Survives capability filtering when credentials cannot be decrypted, provider is disabled (when configured
 * as default), capability is unsupported, or a configured model is stale.
 */
export function summarizeIntendedExternalAudioProvider(params: {
  capability: AudioCapability;
  settings: AiSettings;
  capabilities: MediaCapabilitiesStatus;
  credentialsUnreadable?: boolean;
}): IntendedExternalAudioSummary | null {
  const { capability, settings, capabilities, credentialsUnreadable } = params;
  const configured = capabilities.configuredDefaults[capability] ?? settings.mediaDefaults?.[capability];
  if (configured) {
    if (isProceduralAudioProviderId(configured.providerId)) {
      return null;
    }
    const decision = resolveSpecificExternalProvider({
      capability,
      mode: "configured_default",
      providerId: configured.providerId,
      requestedModelId: configured.modelId,
      capabilities,
      ...(credentialsUnreadable ? { credentialsUnreadable } : {}),
    });
    return {
      providerId: decision.requestedProvider,
      providerName: decision.requestedProviderName,
      usable: decision.allowed,
      ...(!decision.allowed ? { reasonCode: decision.reasonCode } : {}),
    };
  }

  // Auto mode: check usable external providers first
  const usableExternal = capabilities.availableModels[capability].find(
    (opt) => !isProceduralProtocol(opt.protocol) && !isProceduralAudioProviderId(opt.providerId),
  );
  if (usableExternal) {
    return {
      providerId: usableExternal.providerId,
      providerName: usableExternal.providerName,
      usable: true,
    };
  }

  // Auto mode: check broken intended enabled external providers
  const broken = findBrokenIntendedExternalAudioProvider(settings, capabilities.providers, capability);
  if (broken) {
    return {
      providerId: broken.id,
      providerName: broken.displayName,
      usable: false,
      reasonCode: credentialsUnreadable ? "secret_store_unreadable" : "credentials_missing",
    };
  }

  if (credentialsUnreadable) {
    return {
      providerId: "external-audio",
      providerName: "外部音频服务商",
      usable: false,
      reasonCode: "secret_store_unreadable",
    };
  }

  return null;
}

export interface AssertProceduralAudioAuthorizedParams {
  readonly capability?: AudioCapability | "procedural";
  readonly settings?: AiSettings;
  readonly capabilities?: MediaCapabilitiesStatus;
  readonly credentialsUnreadable?: boolean;
  readonly caller?: "agent" | "workbench" | "system";
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly operationId?: string;
  readonly consent?: ProceduralAudioConsent | null;
  readonly intendedExternalProviders?: {
    readonly sfx?: { readonly providerId: string; readonly providerName?: string } | null;
    readonly music?: { readonly providerId: string; readonly providerName?: string } | null;
  };
}

export interface ProceduralAudioAuthorizationResult {
  readonly authorized: true;
  readonly source: "built-in";
  readonly reasonCode: "ok_builtin_auto" | "ok_builtin_explicit" | "ok_builtin_preview";
  readonly badgeLabel: string;
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
}

function validateBoundConsent(params: {
  consent: ProceduralAudioConsent;
  capability: AudioCapability | "procedural";
  projectId?: string;
  sessionId?: string;
  operationId?: string;
}): { ok: true } | { ok: false; reasonCode: "procedural_consent_required" | "procedural_consent_mismatch" } {
  const { consent, capability, projectId, sessionId, operationId } = params;
  if (
    consent.grantedByUser !== true ||
    (consent.source !== "workbench_ui" && consent.source !== "user_turn_confirmation")
  ) {
    return { ok: false, reasonCode: "procedural_consent_required" };
  }
  const expectedProject = projectId?.trim();
  const consentProject = consent.projectId?.trim();
  if (!expectedProject || !consentProject || consentProject !== expectedProject) {
    return { ok: false, reasonCode: "procedural_consent_mismatch" };
  }
  const expectedOp = operationId?.trim();
  const consentOp = consent.operationId?.trim();
  if (!expectedOp || !consentOp || consentOp !== expectedOp) {
    return { ok: false, reasonCode: "procedural_consent_mismatch" };
  }
  const expectedSession = sessionId?.trim();
  const consentSession = consent.sessionId?.trim();
  if (!expectedSession || consentSession !== expectedSession) {
    return { ok: false, reasonCode: "procedural_consent_mismatch" };
  }
  if (consent.capability !== capability || consent.originExternalOperationId === expectedOp) {
    return { ok: false, reasonCode: "procedural_consent_mismatch" };
  }
  return { ok: true };
}

export interface AssertAmbientLoopFallbackParams {
  readonly capability: AudioCapability;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly operationId?: string;
  readonly consent?: ProceduralAudioConsent | null;
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
  readonly providers?: readonly ProviderCatalogEntry[];
}

export interface AmbientLoopFallbackAuthorizationResult {
  readonly authorized: true;
  readonly alternativeKind: "ambient_loop";
  readonly reasonCode: "ok_ambient_loop_fallback";
  readonly badgeLabel: string;
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
}

/**
 * Verifies explicit, scope-bound user consent before substituting a failed music request
 * with an ElevenLabs `/v1/sound-generation` looping ambient bed (`loop: true`).
 * Never allows silently substituting music or shadowing the original operation ID.
 */
export function assertAmbientLoopFallbackAuthorized(
  params: AssertAmbientLoopFallbackParams,
): AmbientLoopFallbackAuthorizationResult {
  const { capability, consent, providers } = params;
  const originProvider = consent?.originExternalProvider ?? params.originExternalProvider;
  const originOperationId = consent?.originExternalOperationId ?? params.originExternalOperationId;
  const originName = originProvider
    ? resolveAudioProviderDisplayName(originProvider, providers)
    : "ElevenLabs";

  if (capability !== "music" || !consent || consent.alternativeKind !== "ambient_loop") {
    const notice = formatAudioProviderUnavailableNotice(originName, capability);
    throw new AudioIntentPolicyError({
      message: `${safeDiagnosticForReason("procedural_consent_required")}: ${notice}`,
      reasonCode: "procedural_consent_required",
      capability,
      userNotice: notice,
      ...(originProvider ? { requestedProvider: originProvider } : {}),
      canOfferBuiltinPreview: true,
    });
  }

  const check = validateBoundConsent({
    consent,
    capability: "music",
    ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
    ...(params.operationId !== undefined ? { operationId: params.operationId } : {}),
  });
  if (!check.ok || !originOperationId?.trim() || originOperationId.trim() === params.operationId?.trim()) {
    const notice = formatAudioProviderUnavailableNotice(originName, "music");
    throw new AudioIntentPolicyError({
      message: `${safeDiagnosticForReason("procedural_consent_mismatch")}: ${notice}`,
      reasonCode: check.ok ? "procedural_consent_mismatch" : check.reasonCode,
      capability: "music",
      userNotice: notice,
      ...(originProvider ? { requestedProvider: originProvider } : {}),
      canOfferBuiltinPreview: true,
    });
  }

  return {
    authorized: true,
    alternativeKind: "ambient_loop",
    reasonCode: "ok_ambient_loop_fallback",
    badgeLabel: formatAmbientLoopFallbackBadge(originName),
    ...(originProvider ? { originExternalProvider: originProvider } : {}),
    originExternalOperationId: originOperationId.trim(),
  };
}

export const DEFAULT_MAX_AUDIO_RATE_LIMIT_RETRIES = 1;
export const DEFAULT_MAX_AUDIO_RETRY_AFTER_MS = 5_000;

export interface MusicFailureRecoveryPlanParams {
  readonly capability: AudioCapability;
  readonly protocol?: SfxAdapterProtocol | MusicAdapterProtocol;
  readonly providerId: string;
  readonly operationId: string;
  readonly requestedModel: string;
  readonly availableModels?: readonly string[];
  readonly classification: AudioProviderErrorClassification;
  /** True when the user explicitly pinned a specific model/track and forbids automatic substitution. */
  readonly strictModelRequired?: boolean;
  /** True when caller permits a single bounded model-level fallback on explicit model_access_denied. */
  readonly acceptModelFallback?: boolean;
  readonly priorModelFallbackCount?: number;
  readonly priorRateLimitRetries?: number;
  readonly maxRateLimitRetries?: number;
  readonly maxRetryAfterMs?: number;
  readonly supportsAmbientLoopAlternative?: boolean;
  readonly canOfferBuiltinPreview?: boolean;
}

export type MusicFailureRecoveryPlan =
  | {
      readonly action: "retry_same_request_after_delay";
      readonly delayMs: number;
      readonly attemptIndex: number;
    }
  | {
      readonly action: "retry_alternate_model";
      readonly fallbackModelId: string;
      readonly fallbackIdempotencyKey: string;
      readonly maxAttempts: 1;
      readonly firstFailureCode: "model_access_denied";
    }
  | {
      readonly action: "fail";
      readonly canOfferAmbientLoopFallback: boolean;
      readonly canOfferBuiltinPreview: boolean;
      readonly reason:
        | "strict_model_pinned"
        | "fallback_not_accepted"
        | "fallback_budget_exhausted"
        | "endpoint_or_plan_denied"
        | "credits_or_quota_exhausted"
        | "rate_limit_exhausted"
        | "unconfirmed_or_unknown_state"
        | "no_alternate_model"
        | "not_eligible";
    };

/**
 * Pure recovery planner after an external audio generation failure:
 * - Preserves the user's selected model first.
 * - Allows bounded 429 Retry-After retry of the SAME request only (never cross-model billing).
 * - Allows at most 1 alternate-model attempt with a distinct deterministic idempotency sub-key
 *   ONLY when the failure is explicitly `model_access_denied`, confirmedNotExecuted === true,
 *   not strictly pinned, and caller accepts model fallback.
 * - Never retries paid models on subscription_required, feature_not_available, insufficient_credits,
 *   quota_exceeded, 429 rate/concurrency, unknown 402, 5xx, or unconfirmed network/timeout states.
 */
export function resolveMusicFailureRecoveryPlan(
  params: MusicFailureRecoveryPlanParams,
): MusicFailureRecoveryPlan {
  const {
    capability,
    protocol,
    operationId,
    requestedModel,
    availableModels = [],
    classification,
    strictModelRequired = false,
    acceptModelFallback = false,
    priorModelFallbackCount = 0,
    priorRateLimitRetries = 0,
    maxRateLimitRetries = DEFAULT_MAX_AUDIO_RATE_LIMIT_RETRIES,
    maxRetryAfterMs = DEFAULT_MAX_AUDIO_RETRY_AFTER_MS,
    supportsAmbientLoopAlternative = false,
    canOfferBuiltinPreview = true,
  } = params;

  const canOfferAmbient =
    capability === "music" &&
    protocol === "elevenlabs-music" &&
    supportsAmbientLoopAlternative &&
    classification.confirmedNotExecuted &&
    classification.providerErrorCategory !== "credits_or_quota";

  // 1. HTTP 429 bounded Retry-After retry on the SAME model only (zero cross-model billing).
  if (classification.httpStatus === 429) {
    if (
      capability === "music" &&
      protocol === "elevenlabs-music" &&
      classification.confirmedNotExecuted &&
      classification.providerErrorCategory === "rate_or_concurrency" &&
      (classification.providerErrorCode === "rate_limit_exceeded" ||
        classification.providerErrorCode === "concurrent_limit_exceeded") &&
      classification.retryAfterMs !== undefined &&
      classification.retryAfterMs >= 0 &&
      classification.retryAfterMs <= Math.min(maxRetryAfterMs, DEFAULT_MAX_AUDIO_RETRY_AFTER_MS) &&
      priorRateLimitRetries < Math.min(maxRateLimitRetries, DEFAULT_MAX_AUDIO_RATE_LIMIT_RETRIES)
    ) {
      return {
        action: "retry_same_request_after_delay",
        delayMs: classification.retryAfterMs,
        attemptIndex: priorRateLimitRetries + 1,
      };
    }
    return {
      action: "fail",
      canOfferAmbientLoopFallback: false,
      canOfferBuiltinPreview,
      reason: "rate_limit_exhausted",
    };
  }

  // 2. Never retry paid models when execution state is unknown/unconfirmed.
  if (!classification.confirmedNotExecuted) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: false,
      canOfferBuiltinPreview,
      reason: "unconfirmed_or_unknown_state",
    };
  }

  // 3. Explicitly block cross-model probing for plan/endpoint denial, credits/quota, or unspecified 402.
  if (
    classification.providerErrorCode === "subscription_required" ||
    classification.providerErrorCode === "feature_not_available" ||
    classification.providerErrorCategory === "auth_or_plan"
  ) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: canOfferAmbient,
      canOfferBuiltinPreview,
      reason: "endpoint_or_plan_denied",
    };
  }
  if (
    classification.providerErrorCode === "insufficient_credits" ||
    classification.providerErrorCode === "quota_exceeded" ||
    classification.providerErrorCategory === "credits_or_quota"
  ) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: false,
      canOfferBuiltinPreview,
      reason: "credits_or_quota_exhausted",
    };
  }
  if (
    classification.providerErrorCode !== "model_access_denied" ||
    classification.providerErrorCategory !== "model_unavailable" ||
    (classification.httpStatus !== 402 && classification.httpStatus !== 403)
  ) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: canOfferAmbient,
      canOfferBuiltinPreview,
      reason:
        classification.providerErrorCategory === "payment_unknown"
          ? "unconfirmed_or_unknown_state"
          : "not_eligible",
    };
  }

  // 4. Model-level unavailability (`model_access_denied`) with confirmedNotExecuted === true:
  if (capability !== "music" || protocol !== "elevenlabs-music") {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: false,
      canOfferBuiltinPreview,
      reason: "not_eligible",
    };
  }
  if (strictModelRequired) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: canOfferAmbient,
      canOfferBuiltinPreview,
      reason: "strict_model_pinned",
    };
  }
  if (!acceptModelFallback) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: canOfferAmbient,
      canOfferBuiltinPreview,
      reason: "fallback_not_accepted",
    };
  }
  if (priorModelFallbackCount >= 1) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: canOfferAmbient,
      canOfferBuiltinPreview,
      reason: "fallback_budget_exhausted",
    };
  }

  const normalizedRequested = requestedModel.trim();
  const alternateModel = availableModels
    .map((m) => m.trim())
    .find((m) => m.length > 0 && m !== normalizedRequested);
  if (!alternateModel) {
    return {
      action: "fail",
      canOfferAmbientLoopFallback: canOfferAmbient,
      canOfferBuiltinPreview,
      reason: "no_alternate_model",
    };
  }

  return {
    action: "retry_alternate_model",
    fallbackModelId: alternateModel,
    fallbackIdempotencyKey: deriveAudioFallbackSubKey(operationId, "model", alternateModel),
    maxAttempts: 1,
    firstFailureCode: "model_access_denied",
  };
}

/**
 * Verifies explicit, scope-bound user authorization before generating built-in procedural audio
 * when an external audio provider is configured or intended.
 *
 * - No durable implicit opt-in: consent MUST bind to exact (projectId, sessionId, operationId, capability).
 * - Agent/model tool arguments (`providerId="pressmake-procedural"` or calling `audio.procedural`)
 *   NEVER supply user consent on their own.
 */
export function assertProceduralAudioAuthorized(
  params: AssertProceduralAudioAuthorizedParams,
): ProceduralAudioAuthorizationResult {
  const capability = params.capability ?? "sfx";
  const effectiveCap: AudioCapability = capability === "music" ? "music" : "sfx";
  const caller = params.caller ?? "agent";

  let intendedExternal: { providerId: string; providerName: string } | null = null;
  if (params.settings && params.capabilities) {
    const summary = summarizeIntendedExternalAudioProvider({
      capability: effectiveCap,
      settings: params.settings,
      capabilities: params.capabilities,
      ...(params.credentialsUnreadable !== undefined ? { credentialsUnreadable: params.credentialsUnreadable } : {}),
    });
    if (summary) {
      intendedExternal = { providerId: summary.providerId, providerName: summary.providerName };
    } else if (capability === "procedural") {
      const musicSummary = summarizeIntendedExternalAudioProvider({
        capability: "music",
        settings: params.settings,
        capabilities: params.capabilities,
        ...(params.credentialsUnreadable !== undefined ? { credentialsUnreadable: params.credentialsUnreadable } : {}),
      });
      if (musicSummary) {
        intendedExternal = { providerId: musicSummary.providerId, providerName: musicSummary.providerName };
      }
    }
  } else if (params.intendedExternalProviders) {
    const candidate =
      capability === "music"
        ? params.intendedExternalProviders.music
        : capability === "sfx"
          ? params.intendedExternalProviders.sfx
          : [params.intendedExternalProviders.sfx, params.intendedExternalProviders.music].find(
              (entry) => entry && !isProceduralAudioProviderId(entry.providerId),
            );
    if (candidate && !isProceduralAudioProviderId(candidate.providerId)) {
      intendedExternal = {
        providerId: candidate.providerId,
        providerName: candidate.providerName?.trim() || resolveAudioProviderDisplayName(candidate.providerId),
      };
    }
  }

  // If explicit user consent is provided, always validate its exact binding even in workbench mode.
  if (params.consent) {
    const check = validateBoundConsent({
      consent: params.consent,
      capability,
      ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
      ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
      ...(params.operationId !== undefined ? { operationId: params.operationId } : {}),
    });
    if (!check.ok) {
      const providerName = intendedExternal?.providerName ?? "外部音频服务商";
      const notice = formatAudioProviderUnavailableNotice(providerName, effectiveCap);
      throw new AudioIntentPolicyError({
        message: `${safeDiagnosticForReason(check.reasonCode)} (${notice})`,
        reasonCode: check.reasonCode,
        capability,
        userNotice: notice,
        ...(intendedExternal?.providerId ? { requestedProvider: intendedExternal.providerId } : {}),
        canOfferBuiltinPreview: true,
      });
    }
    const originName = params.consent.originExternalProvider
      ? resolveAudioProviderDisplayName(params.consent.originExternalProvider, params.capabilities?.providers)
      : intendedExternal?.providerName;
    const isPreviewAfterExternal = Boolean(params.consent.originExternalProvider || params.consent.originExternalOperationId);
    return {
      authorized: true,
      source: "built-in",
      reasonCode: isPreviewAfterExternal ? "ok_builtin_preview" : "ok_builtin_explicit",
      badgeLabel: isPreviewAfterExternal ? formatBuiltinPreviewCompletedBadge(originName) : BUILTIN_AUDIO_LABEL_ZH,
      ...(params.consent.originExternalProvider ? { originExternalProvider: params.consent.originExternalProvider } : {}),
      ...(params.consent.originExternalOperationId
        ? { originExternalOperationId: params.consent.originExternalOperationId }
        : {}),
    };
  }

  // Workbench UI clicking built-in explicitly is itself a direct user action.
  if (caller === "workbench") {
    return {
      authorized: true,
      source: "built-in",
      reasonCode: "ok_builtin_explicit",
      badgeLabel: BUILTIN_AUDIO_LABEL_ZH,
    };
  }

  // Agent / system caller without explicit bound user consent:
  // Allowed ONLY when no external provider is configured or intended for this capability.
  if (!intendedExternal) {
    return {
      authorized: true,
      source: "built-in",
      reasonCode: "ok_builtin_auto",
      badgeLabel: BUILTIN_AUDIO_LABEL_ZH,
    };
  }

  const notice = formatAudioProviderUnavailableNotice(intendedExternal.providerName, effectiveCap);
  throw new AudioIntentPolicyError({
    message: `${safeDiagnosticForReason("procedural_consent_required")}: ${notice}`,
    reasonCode: "procedural_consent_required",
    capability,
    userNotice: notice,
    requestedProvider: intendedExternal.providerId,
    canOfferBuiltinPreview: true,
  });
}

export interface ResolveAudioIntentParams {
  readonly capability: AudioCapability;
  readonly settings: AiSettings;
  readonly capabilities: MediaCapabilitiesStatus;
  readonly requestedProviderId?: string | null;
  readonly requestedModelId?: string | null;
  readonly credentialsUnreadable?: boolean;
  readonly caller?: "agent" | "workbench" | "system";
  readonly proceduralConsent?: ProceduralAudioConsent | null;
  readonly earlierExternalIntent?: { readonly providerId: string; readonly providerName: string };
  readonly scope?: {
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly operationId?: string;
  };
}

function resolveSpecificExternalProvider(params: {
  capability: AudioCapability;
  mode: AudioIntentResolutionMode;
  providerId: string;
  requestedModelId?: string;
  capabilities: MediaCapabilitiesStatus;
  credentialsUnreadable?: boolean;
}): AudioIntentDecision {
  const { capability, mode, providerId, requestedModelId, capabilities, credentialsUnreadable } = params;
  const provider = capabilities.providers.find((entry) => entry.id === providerId);
  const providerName = resolveAudioProviderDisplayName(providerId, capabilities.providers);
  const notice = formatAudioProviderUnavailableNotice(providerName, capability);
  const canOfferBuiltinPreview = capabilities.providers.some(
    (entry) => isProceduralAudioProviderId(entry.id) && entry.enabled,
  );

  const block = (reasonCode: AudioIntentReasonCode): AudioIntentBlockedDecision => ({
    allowed: false,
    mode,
    capability,
    requestedProvider: providerId,
    requestedProviderName: providerName,
    ...(requestedModelId ? { requestedModel: requestedModelId } : {}),
    reasonCode,
    userNotice: notice,
    detail: safeDiagnosticForReason(reasonCode),
    canOfferBuiltinPreview,
  });

  if (!provider) return block("provider_not_found");
  const protocol = protocolForCapability(provider, capability);
  if (!provider.capabilities.includes(capability) || !protocol || isProceduralProtocol(protocol)) {
    return block("capability_unsupported");
  }
  if (!provider.enabled) {
    return block("provider_disabled");
  }
  if (credentialsUnreadable && provider.requiresSecret) {
    return block("secret_store_unreadable");
  }
  if (!provider.connected) {
    return block("credentials_missing");
  }
  const modelId = defaultModelForProvider(provider, capability, requestedModelId);
  if (!isRegisteredAudioModel(provider, capability, modelId)) {
    return block("model_invalid");
  }
  return {
    allowed: true,
    mode,
    capability,
    provider,
    modelId,
    protocol,
    source: "external",
    requestedProvider: provider.id,
    requestedProviderName: provider.displayName,
    ...(requestedModelId ? { requestedModel: requestedModelId } : {}),
    reasonCode: "ok_external",
    badgeLabel: formatExternalAudioVerifiedBadge(provider.displayName),
    statusCopy: formatAudioExternalPendingNotice(provider.displayName),
  };
}

function resolveBuiltinDecision(params: {
  capability: AudioCapability;
  mode: AudioIntentResolutionMode;
  requestedModelId?: string;
  capabilities: MediaCapabilitiesStatus;
  auth: ProceduralAudioAuthorizationResult;
}): AudioIntentDecision {
  const { capability, mode, requestedModelId, capabilities, auth } = params;
  const provider = capabilities.providers.find((entry) => isProceduralAudioProviderId(entry.id));
  const protocol = provider ? protocolForCapability(provider, capability) : undefined;
  if (!provider || !provider.enabled || !protocol) {
    return {
      allowed: false,
      mode,
      capability,
      requestedProvider: PROCEDURAL_AUDIO_PROVIDER_ID,
      requestedProviderName: BUILTIN_AUDIO_LABEL_ZH,
      ...(requestedModelId ? { requestedModel: requestedModelId } : {}),
      reasonCode: provider && !provider.enabled ? "provider_disabled" : "no_provider_available",
      userNotice: formatAudioProviderUnavailableNotice(BUILTIN_AUDIO_LABEL_ZH, capability),
      detail: safeDiagnosticForReason(provider && !provider.enabled ? "provider_disabled" : "no_provider_available"),
      canOfferBuiltinPreview: false,
    };
  }
  const modelId = defaultModelForProvider(provider, capability);
  if (requestedModelId && !isRegisteredAudioModel(provider, capability, requestedModelId)) {
    return {
      allowed: false,
      mode,
      capability,
      requestedProvider: provider.id,
      requestedProviderName: BUILTIN_AUDIO_LABEL_ZH,
      requestedModel: requestedModelId,
      reasonCode: "model_invalid",
      userNotice: `内置${audioCapabilityLabelZh(capability)}生成失败，请重试。`,
      detail: safeDiagnosticForReason("model_invalid"),
      canOfferBuiltinPreview: false,
    };
  }
  return {
    allowed: true,
    mode,
    capability,
    provider,
    modelId: requestedModelId ?? modelId,
    protocol,
    source: "built-in",
    requestedProvider: PROCEDURAL_AUDIO_PROVIDER_ID,
    requestedProviderName: BUILTIN_AUDIO_LABEL_ZH,
    ...(requestedModelId ? { requestedModel: requestedModelId } : {}),
    reasonCode: auth.reasonCode,
    badgeLabel: auth.badgeLabel,
    statusCopy: formatBuiltinPreviewPendingNotice(capability),
    ...(auth.originExternalProvider ? { originExternalProvider: auth.originExternalProvider } : {}),
    ...(auth.originExternalOperationId ? { originExternalOperationId: auth.originExternalOperationId } : {}),
  };
}

/**
 * Unified Explicit Audio Intent Policy resolver shared by Workshop and Agent tool execution.
 *
 * Strict independent precedence for SFX and BGM:
 *   (1) per-request explicit provider choice
 *   (2) explicitly configured default for that capability
 *   (3) Auto (prefer usable external -> STOP if an intended enabled external config is broken -> visibly labeled built-in only when no external provider is intended)
 *
 * Zero silent degradation to `pressmake-procedural`.
 */
export function resolveAudioIntentPolicy(params: ResolveAudioIntentParams): AudioIntentDecision {
  const {
    capability,
    settings,
    capabilities,
    credentialsUnreadable,
    caller = "agent",
    proceduralConsent,
    scope,
  } = params;
  const cleanProviderId = params.requestedProviderId?.trim() || undefined;
  const cleanModelId = params.requestedModelId?.trim() || undefined;
  const canOfferBuiltinPreview = capabilities.providers.some(
    (entry) => isProceduralAudioProviderId(entry.id) && entry.enabled,
  );
  const earlierExternalIntent = caller === "agent" && !proceduralConsent ? params.earlierExternalIntent : undefined;
  const blockAgentFallback = (mode: AudioIntentResolutionMode): AudioIntentBlockedDecision | null => {
    if (!earlierExternalIntent) return null;
    return {
      allowed: false,
      mode,
      capability,
      requestedProvider: earlierExternalIntent.providerId,
      requestedProviderName: earlierExternalIntent.providerName,
      reasonCode: "procedural_consent_required",
      userNotice: formatAudioProviderUnavailableNotice(earlierExternalIntent.providerName, capability),
      detail: safeDiagnosticForReason("procedural_consent_required"),
      canOfferBuiltinPreview,
    };
  };

  // Precedence 1: per-request explicit provider choice
  if (cleanProviderId) {
    if (isProceduralAudioProviderId(cleanProviderId)) {
      const blockedFallback = blockAgentFallback("explicit_request");
      if (blockedFallback) return blockedFallback;
      try {
        const auth = assertProceduralAudioAuthorized({
          capability,
          settings,
          capabilities,
          ...(credentialsUnreadable !== undefined ? { credentialsUnreadable } : {}),
          caller,
          ...(scope?.projectId !== undefined ? { projectId: scope.projectId } : {}),
          ...(scope?.sessionId !== undefined ? { sessionId: scope.sessionId } : {}),
          ...(scope?.operationId !== undefined ? { operationId: scope.operationId } : {}),
          ...(proceduralConsent !== undefined ? { consent: proceduralConsent } : {}),
        });
        return resolveBuiltinDecision({
          capability,
          mode: "explicit_request",
          ...(cleanModelId ? { requestedModelId: cleanModelId } : {}),
          capabilities,
          auth,
        });
      } catch (err) {
        if (err instanceof AudioIntentPolicyError) {
          const reqProvider = err.requestedProvider ?? PROCEDURAL_AUDIO_PROVIDER_ID;
          return {
            allowed: false,
            mode: "explicit_request",
            capability,
            requestedProvider: reqProvider,
            requestedProviderName: resolveAudioProviderDisplayName(reqProvider, capabilities.providers),
            ...(cleanModelId ? { requestedModel: cleanModelId } : {}),
            reasonCode: err.reasonCode,
            userNotice: err.userNotice,
            detail: safeDiagnosticForReason(err.reasonCode),
            canOfferBuiltinPreview,
          };
        }
        throw err;
      }
    }

    return resolveSpecificExternalProvider({
      capability,
      mode: "explicit_request",
      providerId: cleanProviderId,
      ...(cleanModelId ? { requestedModelId: cleanModelId } : {}),
      capabilities,
      ...(credentialsUnreadable !== undefined ? { credentialsUnreadable } : {}),
    });
  }

  // Precedence 2: explicitly configured default for this capability
  const configuredDefault: MediaModelRef | null | undefined =
    capabilities.configuredDefaults[capability] ?? settings.mediaDefaults?.[capability];
  if (configuredDefault) {
    const effectiveModel = cleanModelId || configuredDefault.modelId?.trim() || undefined;
    if (isProceduralAudioProviderId(configuredDefault.providerId)) {
      return blockAgentFallback("configured_default") ?? resolveBuiltinDecision({
        capability,
        mode: "configured_default",
        ...(effectiveModel ? { requestedModelId: effectiveModel } : {}),
        capabilities,
        auth: {
          authorized: true,
          source: "built-in",
          reasonCode: "ok_builtin_explicit",
          badgeLabel: BUILTIN_AUDIO_LABEL_ZH,
        },
      });
    }
    return resolveSpecificExternalProvider({
      capability,
      mode: "configured_default",
      providerId: configuredDefault.providerId,
      ...(effectiveModel ? { requestedModelId: effectiveModel } : {}),
      capabilities,
      ...(credentialsUnreadable !== undefined ? { credentialsUnreadable } : {}),
    });
  }

  // Precedence 3: Auto mode
  const available = capabilities.availableModels[capability];
  const externalAvailable = available.filter(
    (opt) => !isProceduralProtocol(opt.protocol) && !isProceduralAudioProviderId(opt.providerId) &&
      (!credentialsUnreadable || !capabilities.providers.find((entry) => entry.id === opt.providerId)?.requiresSecret),
  );

  // 3a. If a specific external model was requested in Auto mode, honor it first.
  if (cleanModelId) {
    const matchedExternal = externalAvailable.find((opt) => opt.modelId === cleanModelId);
    if (matchedExternal) {
      return resolveSpecificExternalProvider({
        capability,
        mode: "auto",
        providerId: matchedExternal.providerId,
        requestedModelId: matchedExternal.modelId,
        capabilities,
        ...(credentialsUnreadable !== undefined ? { credentialsUnreadable } : {}),
      });
    }
  }

  // 3b. Prefer a usable external provider in Auto mode.
  const firstExternal = externalAvailable[0];
  if (firstExternal) {
    return resolveSpecificExternalProvider({
      capability,
      mode: "auto",
      providerId: firstExternal.providerId,
      requestedModelId: cleanModelId || firstExternal.modelId,
      capabilities,
      ...(credentialsUnreadable !== undefined ? { credentialsUnreadable } : {}),
    });
  }

  // 3c. If an intended, enabled external provider is configured but unusable, STOP (never fall back to procedural!).
  const brokenIntended = findBrokenIntendedExternalAudioProvider(settings, capabilities.providers, capability);
  if (brokenIntended) {
    const reasonCode: AudioIntentReasonCode = credentialsUnreadable
      ? "secret_store_unreadable"
      : "credentials_missing";
    return {
      allowed: false,
      mode: "auto",
      capability,
      requestedProvider: brokenIntended.id,
      requestedProviderName: brokenIntended.displayName,
      ...(cleanModelId ? { requestedModel: cleanModelId } : {}),
      reasonCode,
      userNotice: formatAudioProviderUnavailableNotice(brokenIntended.displayName, capability),
      detail: safeDiagnosticForReason(reasonCode),
      canOfferBuiltinPreview,
    };
  }

  // 3d. If SecretStore / Keychain itself failed to decrypt, STOP instead of silently assuming offline-only!
  if (credentialsUnreadable) {
    return {
      allowed: false,
      mode: "auto",
      capability,
      requestedProvider: "external-audio",
      requestedProviderName: "外部音频服务商",
      ...(cleanModelId ? { requestedModel: cleanModelId } : {}),
      reasonCode: "secret_store_unreadable",
      userNotice: formatAudioProviderUnavailableNotice("外部音频服务商", capability),
      detail: safeDiagnosticForReason("secret_store_unreadable"),
      canOfferBuiltinPreview,
    };
  }

  // 3e. No intended external provider exists for this capability -> visibly labeled built-in audio.
  return blockAgentFallback("auto") ?? resolveBuiltinDecision({
    capability,
    mode: "auto",
    ...(cleanModelId ? { requestedModelId: cleanModelId } : {}),
    capabilities,
    auth: {
      authorized: true,
      source: "built-in",
      reasonCode: "ok_builtin_auto",
      badgeLabel: BUILTIN_AUDIO_LABEL_ZH,
    },
  });
}

export interface VerifyExternalAudioTruthParams {
  readonly receipt: AudioProvenanceReceipt | null | undefined;
  readonly bytes: Buffer | Uint8Array;
  readonly expectedProjectId?: string;
  readonly expectedCapability?: AudioCapability;
  readonly expectedSessionId?: string;
  readonly expectedOperationId?: string;
  readonly expectedAssetPath?: string;
  readonly playbackCue?: {
    readonly source: "asset" | "fallback" | "muted" | "blocked";
    readonly assetPath?: string;
    readonly operationId?: string;
    readonly assetSha256?: string;
    readonly loaded?: boolean;
    readonly unlocked?: boolean;
    readonly assetPlayCount?: number;
    readonly fallbackPlayCount?: number;
  };
}

export interface VerifyExternalAudioTruthResult {
  readonly ok: boolean;
  readonly actualSha256: string;
  readonly reasons: readonly string[];
}

/**
 * Verifies end-to-end provenance truth between a receipt, actual audio bytes,
 * and optional runtime playback cue provenance.
 * Rejects procedural WAVs disguised with external-like titles/filenames, wrong projects,
 * corrupt/0-duration bytes, muted/blocked/fallback playback, or SHA-256 mismatches.
 */
export function verifyExternalAudioTruth(
  params: VerifyExternalAudioTruthParams,
): VerifyExternalAudioTruthResult {
  const buf = Buffer.isBuffer(params.bytes) ? params.bytes : Buffer.from(params.bytes);
  const actualSha256 = sha256Hex(buf);
  const reasons: string[] = [];

  if (!params.receipt) {
    reasons.push("missing_audio_receipt");
    return { ok: false, actualSha256, reasons };
  }
  const receipt = params.receipt;
  if (
    receipt.actualSource !== "external" || receipt.reasonCode !== "ok_external" ||
    !receipt.actualProvider || receipt.actualProvider === "none" || isProceduralAudioProviderId(receipt.actualProvider)
  ) {
    reasons.push("not_external_provider");
  }
  if (receipt.fallbackKind === "ambient_loop") {
    reasons.push("ambient_loop_fallback_not_music");
  } else if (receipt.fallbackKind === "builtin_preview") {
    reasons.push("builtin_preview_not_external");
  }
  if (receipt.state !== "verified") {
    reasons.push(`receipt_state_${receipt.state}`);
  }
  if (params.expectedProjectId && receipt.projectId !== params.expectedProjectId) {
    reasons.push("project_mismatch");
  }
  if (params.expectedCapability && receipt.capability !== params.expectedCapability) {
    reasons.push("capability_mismatch");
  }
  if (params.expectedSessionId && receipt.sessionId !== params.expectedSessionId) {
    reasons.push("session_mismatch");
  }
  if (params.expectedOperationId && receipt.operationId !== params.expectedOperationId) {
    reasons.push("operation_mismatch");
  }
  if (!receipt.artifactSha256 || receipt.artifactSha256.toLowerCase() !== actualSha256.toLowerCase()) {
    reasons.push("artifact_sha256_mismatch");
  }
  const probed = buf.byteLength > 0 ? probeAudioAsset(buf) : undefined;
  if (!probed || !(probed.durationSec > 0)) {
    reasons.push("invalid_or_empty_audio_bytes");
  } else if (receipt.format && receipt.format !== probed.mediaType) {
    reasons.push("artifact_format_mismatch");
  }
  if (params.expectedAssetPath && !params.playbackCue) reasons.push("missing_playback_cue");
  if (params.playbackCue) {
    if (params.playbackCue.source !== "asset") {
      reasons.push(`playback_source_${params.playbackCue.source}`);
    }
    if (params.playbackCue.assetSha256?.toLowerCase() !== actualSha256) {
      reasons.push("playback_sha256_mismatch");
    }
    if (params.expectedAssetPath && params.playbackCue.assetPath !== params.expectedAssetPath) {
      reasons.push("playback_path_mismatch");
    }
    if (params.playbackCue.operationId && params.playbackCue.operationId !== receipt.operationId) {
      reasons.push("playback_operation_mismatch");
    }
    if (!params.playbackCue.loaded || !params.playbackCue.unlocked || !(Number(params.playbackCue.assetPlayCount) > 0)) {
      reasons.push("playback_not_observed");
    }
    if (Number(params.playbackCue.fallbackPlayCount) > 0) reasons.push("playback_used_fallback");
  }
  return { ok: reasons.length === 0, actualSha256, reasons };
}
