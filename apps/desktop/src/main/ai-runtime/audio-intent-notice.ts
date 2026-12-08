import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BUILTIN_AUDIO_LABEL_ZH,
  formatAudioExternalPendingNotice,
  formatAudioProviderUnavailableNotice,
  formatAudioUnknownOutcomeNotice,
  formatBuiltinPreviewCompletedBadge,
  formatBuiltinPreviewPendingNotice,
  formatExternalAudioVerifiedBadge,
  isProceduralAudioProviderId,
  redactAudioDiagnostics,
  resolveAudioProviderDisplayName,
  sanitizeAudioReceipt,
  type AudioActualSource,
  type AudioCapability,
  type AudioIntentReasonCode,
  type AudioProvenanceReceipt,
  type AudioReceiptState,
} from "@pressmake/agent";
import type { ProviderCatalogEntry, RuntimeEvent } from "@pressmake/protocol";

export interface AudioIntentNotice {
  readonly id: string;
  readonly dedupeKey: string;
  readonly projectId: string;
  readonly sessionId?: string;
  readonly attemptId?: string;
  readonly operationId: string;
  readonly capability: AudioCapability;
  readonly state: AudioReceiptState;
  readonly reasonCode: AudioIntentReasonCode;
  readonly requestedProvider: string;
  readonly actualProvider: string;
  readonly actualSource: AudioActualSource;
  readonly badgeLabel: string;
  readonly message: string;
  readonly canOfferBuiltinPreview: boolean;
  readonly originExternalProvider?: string;
  readonly originExternalOperationId?: string;
  readonly receipt: AudioProvenanceReceipt;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const MAX_NOTICES_PER_PROJECT = 32;
const MAX_PERSISTED_PROJECTS = 24;

export function buildAudioNoticeDedupeKey(params: {
  projectId: string;
  capability: AudioCapability;
  operationId: string;
}): string {
  return JSON.stringify([params.projectId.trim(), params.capability, params.operationId.trim()]);
}

export function resolveAudioNoticeBadgeLabel(
  receipt: AudioProvenanceReceipt,
  providers?: readonly ProviderCatalogEntry[],
): string {
  if (receipt.actualSource === "built-in" || isProceduralAudioProviderId(receipt.actualProvider)) {
    if (receipt.state === "fallback_preview" || receipt.originExternalProvider) {
      const originName = receipt.originExternalProvider
        ? resolveAudioProviderDisplayName(receipt.originExternalProvider, providers)
        : undefined;
      return formatBuiltinPreviewCompletedBadge(originName);
    }
    return BUILTIN_AUDIO_LABEL_ZH;
  }
  const providerName = resolveAudioProviderDisplayName(
    receipt.actualProvider !== "none" ? receipt.actualProvider : receipt.requestedProvider,
    providers,
  );
  if (receipt.state === "verified") {
    return formatExternalAudioVerifiedBadge(providerName);
  }
  return providerName;
}

export function resolveAudioNoticeMessage(
  receipt: AudioProvenanceReceipt,
  providers?: readonly ProviderCatalogEntry[],
): string {
  if (receipt.userNotice?.trim()) {
    return redactAudioDiagnostics(receipt.userNotice.trim());
  }
  const providerId = receipt.actualProvider !== "none" ? receipt.actualProvider : receipt.requestedProvider;
  const providerName = resolveAudioProviderDisplayName(providerId, providers);
  if (receipt.state === "verified") {
    if (receipt.actualSource === "built-in" || isProceduralAudioProviderId(providerId)) {
      return BUILTIN_AUDIO_LABEL_ZH;
    }
    return formatExternalAudioVerifiedBadge(providerName, {
      ...(receipt.durationSec !== undefined ? { durationSec: receipt.durationSec } : {}),
      ...(receipt.actualModel ? { model: receipt.actualModel } : {}),
    });
  }
  if (receipt.state === "fallback_preview") {
    const originName = receipt.originExternalProvider
      ? resolveAudioProviderDisplayName(receipt.originExternalProvider, providers)
      : undefined;
    return formatBuiltinPreviewCompletedBadge(originName);
  }
  if (receipt.state === "pending") {
    if (receipt.actualSource === "built-in") return formatBuiltinPreviewPendingNotice(receipt.capability);
    if (receipt.sanitizedRemoteJobId) return formatAudioExternalPendingNotice(providerName);
    return `正在请求 ${providerName} 生成${receipt.capability === "music" ? "音乐" : "音效"}。`;
  }
  if (receipt.state === "unknown_outcome") {
    return formatAudioUnknownOutcomeNotice(providerName);
  }
  return formatAudioProviderUnavailableNotice(providerName, receipt.capability);
}

/**
 * Projects a strictly redacted, bounded AudioIntentNotice from a provenance receipt.
 * Never includes raw HTTP response bodies, signed URLs, API keys, or secret headers.
 */
export function projectAudioIntentNotice(params: {
  receipt: AudioProvenanceReceipt;
  canOfferBuiltinPreview?: boolean;
  providers?: readonly ProviderCatalogEntry[];
  secrets?: readonly (string | null | undefined)[];
  nowIso?: string;
}): AudioIntentNotice {
  const secrets = params.secrets ?? [];
  const sanitizedReceipt = sanitizeAudioReceipt(params.receipt, secrets);
  const dedupeKey = buildAudioNoticeDedupeKey({
    projectId: sanitizedReceipt.projectId,
    capability: sanitizedReceipt.capability,
    operationId: sanitizedReceipt.operationId,
  });
  const badgeLabel = redactAudioDiagnostics(
    resolveAudioNoticeBadgeLabel(sanitizedReceipt, params.providers),
    secrets,
  ).slice(0, 120);
  const message = redactAudioDiagnostics(
    resolveAudioNoticeMessage(sanitizedReceipt, params.providers),
    secrets,
  ).slice(0, 240);
  const requestedTime = params.nowIso ? Date.parse(params.nowIso) : NaN;
  const now = Number.isFinite(requestedTime) ? new Date(requestedTime).toISOString() : new Date().toISOString();

  return {
    id: `audio-notice:${dedupeKey}`,
    dedupeKey,
    projectId: sanitizedReceipt.projectId,
    ...(sanitizedReceipt.sessionId ? { sessionId: sanitizedReceipt.sessionId } : {}),
    ...(sanitizedReceipt.attemptId ? { attemptId: sanitizedReceipt.attemptId } : {}),
    operationId: sanitizedReceipt.operationId,
    capability: sanitizedReceipt.capability,
    state: sanitizedReceipt.state,
    reasonCode: sanitizedReceipt.reasonCode,
    requestedProvider: sanitizedReceipt.requestedProvider,
    actualProvider: sanitizedReceipt.actualProvider,
    actualSource: sanitizedReceipt.actualSource,
    badgeLabel,
    message,
    canOfferBuiltinPreview: Boolean(
      params.canOfferBuiltinPreview ??
        (sanitizedReceipt.actualSource === "external" &&
          (sanitizedReceipt.state === "failed" ||
            sanitizedReceipt.state === "pending" ||
            sanitizedReceipt.state === "unknown_outcome")),
    ),
    ...(sanitizedReceipt.originExternalProvider
      ? { originExternalProvider: sanitizedReceipt.originExternalProvider }
      : {}),
    ...(sanitizedReceipt.originExternalOperationId
      ? { originExternalOperationId: sanitizedReceipt.originExternalOperationId }
      : {}),
    receipt: sanitizedReceipt,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Projects a sanitized AudioIntentNotice onto the existing `tool_finished` RuntimeEvent
 * contract so live turns receive deduplicated provenance notices without protocol schema churn.
 */
export function projectAudioNoticeToRuntimeEvent(
  notice: AudioIntentNotice,
  attemptId: string,
  secrets: readonly (string | null | undefined)[] = [],
): Extract<RuntimeEvent, { type: "tool_finished" }> {
  const ok = notice.state === "verified" || notice.state === "fallback_preview" || notice.state === "pending";
  const safeMessage = redactAudioDiagnostics(notice.message, secrets).slice(0, 240);
  return {
    type: "tool_finished",
    attemptId: redactAudioDiagnostics(attemptId, secrets),
    callId: `audio-notice:${notice.capability}:${notice.state}:${redactAudioDiagnostics(notice.operationId, secrets)}`,
    toolName: notice.capability === "music" ? "pressmake_generate_music" : "pressmake_generate_sfx",
    ok,
    durationMs: 0,
    summary: safeMessage,
    ...(!ok ? { errorMessage: safeMessage } : {}),
    timestamp: notice.updatedAt,
  };
}

interface PersistedNoticeFile {
  readonly version: 1;
  readonly projects: Record<string, AudioIntentNotice[]>;
}

/**
 * Persistent, Main-only, strictly redacted deduplicated ledger for audio intent notices.
 * Reopening or resuming a project retains full audio provenance even if a provider was
 * subsequently disabled or filtered out of capability lists.
 */
export class AudioIntentNoticeLedger {
  private loaded = false;
  private readonly byProject = new Map<string, AudioIntentNotice[]>();

  constructor(private readonly filePath?: string) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedNoticeFile>;
      if (parsed && parsed.version === 1 && parsed.projects && typeof parsed.projects === "object") {
        for (const [projectId, list] of Object.entries(parsed.projects)) {
          if (!Array.isArray(list)) continue;
          const sanitized = list
            .filter((item): item is AudioIntentNotice => Boolean(item && typeof item === "object" && item.receipt))
            .map((item) => {
              const projected = projectAudioIntentNotice({
                receipt: item.receipt,
                canOfferBuiltinPreview: item.canOfferBuiltinPreview,
                nowIso: item.updatedAt,
              });
              return {
                ...projected,
                createdAt: Number.isFinite(Date.parse(item.createdAt)) ? new Date(item.createdAt).toISOString() : projected.createdAt,
              };
            })
            .filter((notice) => notice.projectId === projectId);
          const deduplicated = new Map(sanitized.map((notice) => [notice.dedupeKey, notice]));
          if (deduplicated.size > 0) {
            this.byProject.set(projectId, [...deduplicated.values()].slice(-MAX_NOTICES_PER_PROJECT));
          }
        }
      }
    } catch {
      // Missing or corrupt notice sidecar starts fresh without failing media execution.
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const projectEntries = [...this.byProject.entries()].slice(-MAX_PERSISTED_PROJECTS);
      const payload: PersistedNoticeFile = {
        version: 1,
        projects: Object.fromEntries(projectEntries),
      };
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch {
      // Notice persistence is best-effort and never blocks media execution.
    }
  }

  record(notice: AudioIntentNotice): { notice: AudioIntentNotice; deduplicated: boolean } {
    this.ensureLoaded();
    const list = [...(this.byProject.get(notice.projectId) ?? [])];
    const existingIdx = list.findIndex((entry) => entry.dedupeKey === notice.dedupeKey);
    if (existingIdx >= 0) {
      const existing = list[existingIdx]!;
      if ((existing.state === "verified" || existing.state === "fallback_preview") &&
          existing.state !== notice.state) {
        return { notice: existing, deduplicated: true };
      }
      const updated: AudioIntentNotice = {
        ...notice,
        createdAt: existing.createdAt,
        updatedAt: notice.updatedAt,
      };
      list.splice(existingIdx, 1);
      list.push(updated);
      this.byProject.set(notice.projectId, list);
      this.persist();
      return { notice: updated, deduplicated: true };
    }
    list.push(notice);
    if (list.length > MAX_NOTICES_PER_PROJECT) {
      list.splice(0, list.length - MAX_NOTICES_PER_PROJECT);
    }
    this.byProject.set(notice.projectId, list);
    this.persist();
    return { notice, deduplicated: false };
  }

  listForProject(projectId: string, opts?: { capability?: AudioCapability; limit?: number }): AudioIntentNotice[] {
    this.ensureLoaded();
    const list = this.byProject.get(projectId) ?? [];
    const filtered = opts?.capability ? list.filter((item) => item.capability === opts.capability) : list;
    const limit = opts?.limit ?? MAX_NOTICES_PER_PROJECT;
    return filtered.slice(-Math.max(1, limit));
  }

  getLatestForOperation(
    projectId: string,
    capability: AudioCapability,
    operationId: string,
  ): AudioIntentNotice | null {
    this.ensureLoaded();
    const list = this.byProject.get(projectId) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i]!;
      if (item.capability === capability && item.operationId === operationId) {
        return item;
      }
    }
    return null;
  }

  clearProject(projectId: string): void {
    this.ensureLoaded();
    if (this.byProject.delete(projectId)) {
      this.persist();
    }
  }
}
