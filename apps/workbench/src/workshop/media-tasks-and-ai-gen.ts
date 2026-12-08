import {
  GLB_RUNTIME_PROFILES,
  MAX_VOXA_PROMPT_CHARS,
  MAX_WORKBENCH_MODEL3D_PROMPT_CHARS,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MediaOperationIdSchema,
  scrubCredentialPatterns,
  scrubMediaProviderText,
  type AudioPresetId,
  type GlbRuntimeProfile,
  type MediaCapabilitiesStatus,
  type MediaOperationKind,
  type Model3dAssetTier,
} from "@pressmake/protocol";
import { decodeMediaModelRef } from "../ai-config.js";
import { formatBytes, makeTurnToken } from "../state.js";
import type {
  StudioProjectSnapshot,
  WorkbenchAudioAssetOutcome,
  WorkbenchMediaJobReadyNotice,
  WorkshopAssetWriteRequest,
  WorkshopAssetWriteResult,
} from "../types.js";
import {
  extractMediaTaskProgressPct,
  mediaTaskQueueStorageKey,
  readMediaTaskQueue,
  removeMediaTask,
  upsertMediaTask,
  writeMediaTaskQueue,
  type PersistedMediaTask,
  type AudioGenerationSettings,
} from "../workshop-helpers.js";
import {
  filterVisibleMediaTasks,
  formatPlain3dTaskLabel,
  normalizeWorkshopRelPath,
} from "./studio3d-models.js";
import {
  acceptAudioJobReadyNotice,
  formatAudioDuration,
  mediaCacheKey,
  mediaOperationStatus,
  isVisualSlotKind,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type AudioStageItem,
  type AudioStageProvenance,
  type Studio3dActiveModel,
} from "./types.js";

export const OPEN_3D_AI_GENERATOR_EVENT = "pressmake:open-3d-ai-generator";
export const MAX_AI3D_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_AI3D_TARGET_POLYCOUNT = MODEL3D_STANDARD_POLYCOUNT;
export const HERO_AI3D_TARGET_POLYCOUNT = MODEL3D_HERO_POLYCOUNT;

const PROCEDURAL_PROVIDER_ID = "pressmake-procedural";

const WORKSHOP_AUDIO_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  elevenlabs: "ElevenLabs",
  minimax: "MiniMax 音频",
  fal: "fal.ai 音效与音乐",
  "pressmake-procedural": "内置音频",
};

type ExtendedAudioOutcome = WorkbenchAudioAssetOutcome & {
  provenance?: AudioStageProvenance;
  userNotice?: string;
  reasonCode?: string;
  canOfferBuiltinPreview?: boolean;
};

export interface WorkshopResolvedAudioIntent {
  readonly providerId?: string;
  readonly model?: string;
  readonly providerName: string;
  readonly isExternal: boolean;
  readonly isUnavailable: boolean;
  readonly unavailableNotice?: string;
}

export function resolveWorkshopAudioProviderName(
  providerId: string | undefined,
  caps?: Pick<MediaCapabilitiesStatus, "providers">,
): string {
  const clean = providerId?.trim() || "";
  if (!clean) return "外部音频服务商";
  if (clean === PROCEDURAL_PROVIDER_ID) return "内置音频";
  const fromCaps = caps?.providers.find((p) => p.id === clean)?.displayName?.trim();
  return sanitizeWorkshopAudioText(fromCaps || WORKSHOP_AUDIO_PROVIDER_LABELS[clean] || clean);
}

export function sanitizeWorkshopAudioText(text: string): string {
  return scrubCredentialPatterns(scrubMediaProviderText(text))
    .replace(/([?&](?:token|access_token|api_key|apikey|key|secret|sig|signature|auth|credential|xi-api-key)=)[^&\s"'<>)}\]]+/gi, "$1[REDACTED_SECRET]")
    .replace(/(\b(?:xi-api-key|x-api-key|authorization|proxy-authorization|api[_-]?key)["']?\s*[:=]\s*["']?(?:(?:Bearer|Key|Basic)\s+)?)[^\s,"';}\]>]+/gi, "$1[REDACTED_SECRET]")
    .replace(/(\b(?:Bearer|Key)\s+)(?:\[REDACTED_SECRET\]|[A-Za-z0-9._~+/=-]{4,})/gi, "$1[REDACTED_SECRET]")
    .replace(/\b(?:(?:sk|tsk|msy)[_-]|xi_|xi-(?!api-key\b))[A-Za-z0-9._-]{6,}\b/gi, "[REDACTED_SECRET]");
}

export function formatWorkshopAudioNoticeCopy(params: {
  kind: "sfx" | "music";
  outcome: "completed" | "pending" | "unknown_outcome" | "failed";
  providerId?: string;
  providerName?: string;
  model?: string;
  durationSec?: number;
  userNotice?: string;
  originExternalProviderName?: string;
}): string {
  if (params.userNotice?.trim()) {
    return sanitizeWorkshopAudioText(params.userNotice.trim());
  }
  const capLabel = params.kind === "music" ? "音乐" : "音效";
  const providerName = sanitizeWorkshopAudioText(
    params.providerName?.trim() || resolveWorkshopAudioProviderName(params.providerId),
  );
  const isBuiltin = params.providerId === PROCEDURAL_PROVIDER_ID;
  if (params.outcome === "failed" && isBuiltin) {
    return `内置${capLabel}生成失败，请重试。`;
  }
  if (params.outcome === "completed") {
    if (isBuiltin) {
      return params.originExternalProviderName
        ? `内置试听 · 原 ${sanitizeWorkshopAudioText(params.originExternalProviderName)} 任务未完成`
        : "内置音频";
    }
    const parts = [`${providerName} · 已生成`];
    if (params.durationSec !== undefined && Number.isFinite(params.durationSec) && params.durationSec > 0) {
      parts.push(formatAudioDuration(params.durationSec));
    }
    if (params.model?.trim()) parts.push(sanitizeWorkshopAudioText(params.model.trim()));
    return parts.join(" · ");
  }
  if (params.outcome === "pending") {
    if (isBuiltin) return `正在生成内置试听${capLabel}。`;
    return `${providerName} 已收到请求。可在音频任务中查看进度。`;
  }
  if (params.outcome === "unknown_outcome") {
    return `${providerName} 任务状态暂无法确认。请先查看原任务结果。`;
  }
  return `${providerName} ${capLabel}暂不可用。请检查服务商连接，或选择「试用内置${capLabel}」。`;
}

/**
 * Resolves explicit Workshop audio intent independently for SFX and BGM so initial
 * Workshop generation always passes explicit provider/model intent rather than omitting provider.
 */
export function resolveWorkshopAudioIntent(
  caps: MediaCapabilitiesStatus | undefined,
  kind: "sfx" | "music",
): WorkshopResolvedAudioIntent {
  if (!caps || !caps.configuredDefaults || !caps.resolvedDefaults) {
    return { providerName: "外部音频服务商", isExternal: false, isUnavailable: false };
  }
  const configured = caps.configuredDefaults[kind];
  if (configured) {
    const providerName = resolveWorkshopAudioProviderName(configured.providerId, caps);
    const isExternal = configured.providerId !== PROCEDURAL_PROVIDER_ID;
    const provider = caps.providers.find((entry) => entry.id === configured.providerId);
    const usable = Boolean(
      provider &&
        provider.enabled &&
        provider.capabilities.includes(kind) &&
        (!isExternal || provider.connected) &&
        caps.resolvedDefaults[kind]?.providerId === configured.providerId &&
        caps.resolvedDefaults[kind]?.modelId === configured.modelId,
    );
    return {
      providerId: configured.providerId,
      ...(configured.modelId ? { model: configured.modelId } : {}),
      providerName,
      isExternal,
      isUnavailable: !usable,
      ...(!usable
        ? {
            unavailableNotice: formatWorkshopAudioNoticeCopy({
              kind,
              outcome: "failed",
              providerId: configured.providerId,
              providerName,
            }),
          }
        : {}),
    };
  }

  const resolved = caps.resolvedDefaults[kind];
  if (resolved) {
    const isExternal = resolved.providerId !== PROCEDURAL_PROVIDER_ID && resolved.protocol !== "procedural-wav";
    return {
      // An offline Auto result is only a display hint. Main must reevaluate Auto
      // if capabilities changed after the Workbench last loaded its settings.
      ...(isExternal ? { providerId: resolved.providerId, model: resolved.modelId } : {}),
      providerName: isExternal ? resolved.providerName : "内置音频",
      isExternal,
      isUnavailable: false,
    };
  }

  const brokenCustomOrEnabled = caps.providers.find(
    (entry) =>
      entry.id !== PROCEDURAL_PROVIDER_ID &&
      entry.enabled &&
      entry.capabilities.includes(kind) &&
      !entry.connected &&
      entry.kind === "custom",
  );
  if (brokenCustomOrEnabled) {
    return {
      providerId: brokenCustomOrEnabled.id,
      providerName: brokenCustomOrEnabled.displayName,
      isExternal: true,
      isUnavailable: true,
      unavailableNotice: formatWorkshopAudioNoticeCopy({
        kind,
        outcome: "failed",
        providerId: brokenCustomOrEnabled.id,
        providerName: brokenCustomOrEnabled.displayName,
      }),
    };
  }

  return {
    providerName: "内置音频",
    isExternal: false,
    isUnavailable: false,
  };
}

export interface HandleAiAudioOptions {
  readonly forceBuiltinPreview?: {
    readonly originExternalProvider: string;
    readonly originExternalOperationId: string;
  };
  readonly resumeTarget?: {
    readonly kind: "sfx" | "music";
    readonly operationId: string;
  };
}

interface HandleAi3dOptions {
  readonly operationId?: string;
}

function asGlbRuntimeProfile(value: unknown): GlbRuntimeProfile | undefined {
  return typeof value === "string" && (GLB_RUNTIME_PROFILES as readonly string[]).includes(value)
    ? (value as GlbRuntimeProfile)
    : undefined;
}

function readRecoveredCollectionAssetProfile(recovered: unknown): GlbRuntimeProfile | undefined {
  if (!recovered || typeof recovered !== "object") return undefined;
  const collectionOptions = (recovered as { collectionOptions?: unknown }).collectionOptions;
  if (!collectionOptions || typeof collectionOptions !== "object") return undefined;
  return asGlbRuntimeProfile((collectionOptions as { assetProfile?: unknown }).assetProfile);
}

async function builtinPreviewOperationId(projectSessionId: string, originOperationId: string): Promise<string> {
  // Correlates the selected original task through the existing Main IPC operation ID.
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(originOperationId));
  return `builtin-preview-${projectSessionId}-` +
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type AudioRegenSourceMeta = {
  readonly outputPath?: string;
} & (
  | (AudioGenerationSettings & {
      readonly sourceKind: "ai-audio";
      readonly kind: "sfx" | "music";
      readonly providerId: string;
      readonly model: string;
    })
  | {
      readonly sourceKind: "sfx";
      readonly preset: AudioPresetId;
      readonly durationSec: number;
      readonly frequencyHz: number;
      readonly volume: number;
      readonly seed: number;
    }
  | {
      readonly sourceKind: "tts";
      readonly prompt: string;
      readonly providerId: string;
      readonly model: string;
      readonly voice?: string;
      readonly stylePrompt?: string;
    }
);

const audioRegenMetaByState = new WeakMap<AssetsWorkshopLocalState, Map<string, AudioRegenSourceMeta>>();
const audioRegenResumes = new WeakMap<AssetsWorkshopLocalState, {
  operationId: string;
  kind: "sfx" | "music";
  resume(): Promise<unknown>;
}>();

export function setAudioRegenResume(
  localState: AssetsWorkshopLocalState,
  entry?: { operationId: string; kind: "sfx" | "music"; resume(): Promise<unknown> },
): void {
  if (entry) audioRegenResumes.set(localState, entry);
  else audioRegenResumes.delete(localState);
}

function getAudioRegenMetaStore(localState: AssetsWorkshopLocalState): Map<string, AudioRegenSourceMeta> {
  let store = audioRegenMetaByState.get(localState);
  if (!store) {
    store = new Map();
    audioRegenMetaByState.set(localState, store);
  }
  return store;
}

export function rememberAudioRegenMeta(
  localState: AssetsWorkshopLocalState,
  key: string,
  meta: AudioRegenSourceMeta,
): void {
  if (!key) return;
  getAudioRegenMetaStore(localState).set(key, meta);
}

export function readAudioRegenMeta(
  localState: AssetsWorkshopLocalState,
  key: string | null | undefined,
): AudioRegenSourceMeta | null {
  if (!key) return null;
  return getAudioRegenMetaStore(localState).get(key) ?? null;
}

export function clearAudioRegenMeta(localState: AssetsWorkshopLocalState): void {
  audioRegenMetaByState.get(localState)?.clear();
}

const issuedAudioOperationIds = new Set<string>();
let audioOperationSequence = 0;

export function allocateFreshAudioOperationId(
  previousOperationId?: string | null,
  randomUuidFn: () => string = () => globalThis.crypto?.randomUUID?.() ?? "",
): string {
  const prev = (previousOperationId ?? "").trim();
  for (let attempt = 0; attempt < 6; attempt++) {
    const raw = randomUuidFn().trim();
    const parsed = MediaOperationIdSchema.safeParse(raw);
    if (parsed.success && parsed.data !== prev && !issuedAudioOperationIds.has(parsed.data)) {
      issuedAudioOperationIds.add(parsed.data);
      return parsed.data;
    }
  }
  let fallback: string;
  do {
    fallback = `regen-${Date.now().toString(36)}-${++audioOperationSequence}`;
  } while (fallback === prev || issuedAudioOperationIds.has(fallback));
  issuedAudioOperationIds.add(fallback);
  return fallback;
}

export function resolveAi3dAssetTier(targetPolycount: number): Model3dAssetTier {
  return targetPolycount >= HERO_AI3D_TARGET_POLYCOUNT ? "hero" : "standard";
}
const RASTER_PREVIEW_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,/i;

export interface Open3dAiGeneratorEventDetail {
  readonly slotId?: string;
  readonly label?: string;
  readonly adoptedPath?: string;
  readonly suggestedPrompt?: string;
  readonly switchOnly?: boolean;
}

export type Ai3dPromptPresetId = "no-base" | "natural-pose" | "game-poly";

export interface Ai3dPromptPresetChip {
  readonly id: Ai3dPromptPresetId;
  readonly label: string;
  readonly defaultActive: boolean;
  readonly promptClause: string;
  readonly matchRe: RegExp;
}

export const AI3D_PROMPT_PRESET_CHIPS: readonly Ai3dPromptPresetChip[] = [
  {
    id: "no-base",
    label: "不要底座",
    defaultActive: true,
    promptClause: "no base, no pedestal, no stand",
    matchRe: /\b(?:no\s+base|no\s+pedestal|no\s+stand|without\s+(?:a\s+)?(?:base|pedestal|stand))\b|不要底座|无底座/i,
  },
  {
    id: "natural-pose",
    label: "自然站姿",
    defaultActive: false,
    promptClause: "natural upright A-pose facing forward",
    matchRe: /\b(?:a-?pose|t-?pose|natural\s+(?:standing|upright)\s+pose)\b|自然站姿/i,
  },
  {
    id: "game-poly",
    label: "游戏流畅面数",
    defaultActive: true,
    promptClause: "game-ready clean mid-poly PBR asset",
    matchRe: /\b(?:game-?ready|mid-?poly|low-?poly)\b|游戏流畅面数|适中面数/i,
  },
] as const;

export const DEFAULT_AI3D_PRESET_IDS: readonly Ai3dPromptPresetId[] = AI3D_PROMPT_PRESET_CHIPS
  .filter((chip) => chip.defaultActive)
  .map((chip) => chip.id);

export interface Ai3dReferenceImageSelection {
  readonly source: "workspace" | "local";
  readonly label: string;
  readonly workspaceRelPath?: string;
  readonly dataUrl?: string;
  readonly previewUrl: string;
}

/**
 * Composes the final prompt sent to the 3D provider without mutating the user's visible textarea text.
 */
export function composeAi3dPrompt(
  rawPrompt: string,
  activePresets: Iterable<Ai3dPromptPresetId>,
  maxChars?: number,
): string {
  const trimmed = rawPrompt.trim();
  if (!trimmed) return "";
  const activeSet = new Set(activePresets);
  const budget =
    typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : Number.POSITIVE_INFINITY;
  let result = trimmed;
  let hasAddedClause = false;
  for (const chip of AI3D_PROMPT_PRESET_CHIPS) {
    if (!activeSet.has(chip.id)) continue;
    if (chip.matchRe.test(trimmed)) continue;
    const separator = hasAddedClause ? ", " : /[。！？.!?]$/.test(trimmed) ? " " : ", ";
    const candidate = `${result}${separator}${chip.promptClause}`;
    if (candidate.length > budget) continue;
    result = candidate;
    hasAddedClause = true;
  }
  return result;
}

export function buildAi3dGeneratePayload(params: {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly idempotencyKey: string;
  readonly rawPrompt: string;
  readonly activePresets: Iterable<Ai3dPromptPresetId>;
  readonly maxPromptChars?: number;
  readonly referenceImage: Ai3dReferenceImageSelection | null;
  readonly assetProfile: GlbRuntimeProfile;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly targetPolycount?: number;
  readonly assetTier?: Model3dAssetTier;
  readonly pbr: boolean;
  readonly waitSeconds?: number;
}) {
  const targetPolycount =
    typeof params.targetPolycount === "number" && Number.isFinite(params.targetPolycount) && params.targetPolycount >= 100
      ? Math.round(params.targetPolycount)
      : params.assetTier === "hero" ? HERO_AI3D_TARGET_POLYCOUNT : DEFAULT_AI3D_TARGET_POLYCOUNT;
  const assetTier: Model3dAssetTier = params.assetTier ?? resolveAi3dAssetTier(targetPolycount);
  const composedPrompt = composeAi3dPrompt(params.rawPrompt, params.activePresets, params.maxPromptChars);
  const referencePayload = params.referenceImage
    ? params.referenceImage.workspaceRelPath
      ? { workspaceRelPath: params.referenceImage.workspaceRelPath }
      : params.referenceImage.dataUrl
        ? { dataUrl: params.referenceImage.dataUrl }
        : undefined
    : undefined;
  const mode: "text-to-3d" | "image-to-3d" = referencePayload ? "image-to-3d" : "text-to-3d";
  const effectivePrompt =
    composedPrompt ||
    (params.referenceImage
      ? composeAi3dPrompt("根据参考图生成 3D 模型", params.activePresets, params.maxPromptChars)
      : "");

  return {
    projectId: params.projectId,
    projectSessionId: params.projectSessionId,
    idempotencyKey: params.idempotencyKey,
    prompt: effectivePrompt,
    mode,
    ...(referencePayload ? { referenceImage: referencePayload } : {}),
    assetProfile: params.assetProfile,
    waitSeconds: params.waitSeconds ?? 0,
    ...(params.providerId ? { providerId: params.providerId } : {}),
    ...(params.modelId ? { modelId: params.modelId } : {}),
    targetPolycount,
    assetTier,
    texture: true,
    pbr: params.pbr,
  };
}

export function autoGrowAi3dTextarea(textarea: HTMLTextAreaElement | null | undefined): void {
  if (!textarea || typeof textarea.style === "undefined") return;
  textarea.style.height = "auto";
  const minHeight = 52;
  const maxHeight = 108;
  const scrollHeight = Number(textarea.scrollHeight) || 0;
  if (scrollHeight <= 0) {
    textarea.style.height = `${minHeight}px`;
    return;
  }
  const nextHeight = Math.max(minHeight, Math.min(maxHeight, scrollHeight));
  textarea.style.height = `${nextHeight}px`;
}

export function formatModel3dPendingTaskTitle(
  kindWord: string,
  cleanLabel: string,
  detail: string | undefined,
  pct: number | null,
): string {
  const pctSuffix = pct !== null ? ` (${pct}%)` : "";
  if (kindWord === "3D 模型" && detail) {
    if (/排队|no_more_concurrent_tasks|active-task limit/i.test(detail)) {
      return cleanLabel ? `排队等待空位「${cleanLabel}」…${pctSuffix}` : `排队等待空位…${pctSuffix}`;
    }
    if (/正在导出/.test(detail)) {
      return cleanLabel ? `正在导出模型「${cleanLabel}」…${pctSuffix}` : `正在导出模型…${pctSuffix}`;
    }
    if (/正在建模/.test(detail)) {
      return cleanLabel ? `正在建模与贴图「${cleanLabel}」…${pctSuffix}` : `正在建模与贴图…${pctSuffix}`;
    }
  }
  return cleanLabel ? `正在生成 ${kindWord}「${cleanLabel}」…${pctSuffix}` : `正在生成 ${kindWord}…${pctSuffix}`;
}

export interface MediaTasksAndAiGenCallbacks {
  loadModelIntoInlineViewport(model: Studio3dActiveModel): void;
  loadAudioIntoWaveformStage(
    item: AudioStageItem,
    opts?: { autoPlay?: boolean; fallbackAudioEl?: HTMLAudioElement },
  ): Promise<void>;
  renderStudio3dShelf(): void;
  renderAudioStudioShelf(): void;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createMediaTasksAndAiGenController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: MediaTasksAndAiGenCallbacks,
) {
  const { dom, desktop, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  let selectedRefImage: Ai3dReferenceImageSelection | null = null;
  let referenceSelectionRevision = 0;
  let referenceThumbObserver: IntersectionObserver | undefined;
  let activeSlotContext: { slotId: string; label: string } | null = null;
  let boundSessionIdFor3dUi: string | null = projectState.snapshot?.projectSessionId ?? null;
  const activePresetIds = new Set<Ai3dPromptPresetId>(DEFAULT_AI3D_PRESET_IDS);

  function syncSessionScoped3dUi(): void {
    const nextSessionId = projectState.snapshot?.projectSessionId ?? null;
    if (nextSessionId === boundSessionIdFor3dUi) return;
    boundSessionIdFor3dUi = nextSessionId;
    referenceSelectionRevision++;
    selectedRefImage = null;
    if (activeSlotContext) dom.ai3dPromptInput.value = "";
    activeSlotContext = null;
    localState.ai3dBusy = false;
    dom.ai3dOperationId.disabled = false;
    dom.ai3dProfileSelect.disabled = false;
    dom.ai3dPolySelect.disabled = false;
    dom.btnAi3dResume.disabled = false;
    renderPresetChipsState();
    renderPolyTierState();
    renderReferenceImageUi();
    renderSlotContextBanner();
    setRefPickerOpen(false);
  }

  function renderSlotContextBanner(): void {
    const banner = document.getElementById("ai-3d-slot-context");
    const textEl = document.getElementById("ai-3d-slot-context-text");
    if (!banner || !textEl) return;
    if (!activeSlotContext) {
      banner.classList.add("hidden");
      textEl.textContent = "";
      return;
    }
    textEl.textContent = `为「${activeSlotContext.label}」生成备选模型，预览后再决定是否替换`;
    banner.classList.remove("hidden");
  }

  function setRefPickerOpen(open: boolean): void {
    const picker = document.getElementById("ai-3d-ref-picker");
    if (!picker) return;
    picker.classList.toggle("hidden", !open);
    if (open) renderProjectRefPickerGrid();
    else {
      referenceThumbObserver?.disconnect();
      referenceThumbObserver = undefined;
      document.getElementById("ai-3d-ref-picker-grid")?.replaceChildren();
    }
  }

  function collectProject2dImages(): Array<{ relPath: string; label: string }> {
    const snap = projectState.snapshot;
    const out: Array<{ relPath: string; label: string }> = [];
    const seen = new Set<string>();
    const pushItem = (rawPath: string, label: string) => {
      const relPath = normalizeWorkshopRelPath(rawPath);
      if (!relPath || !/\.(?:png|jpe?g|webp)$/i.test(relPath) || seen.has(relPath)) return;
      seen.add(relPath);
      out.push({ relPath, label: label.trim() || relPath.split("/").pop() || relPath });
    };
    for (const slot of snap?.assetsManifest?.slots ?? []) {
      if (isVisualSlotKind(slot.kind)) {
        pushItem(slot.adoptedPath, slot.label);
      }
    }
    for (const img of localState.workspaceImages) {
      pushItem(img.path, img.path.split("/").pop() ?? img.path);
    }
    return out;
  }

  function renderProjectRefPickerGrid(): void {
    const grid = document.getElementById("ai-3d-ref-picker-grid");
    if (!grid) return;
    referenceThumbObserver?.disconnect();
    grid.replaceChildren();
    const snap = projectState.snapshot;
    const images = collectProject2dImages();
    if (!snap || images.length === 0) {
      const empty = document.createElement("div");
      empty.className = "studio3d-ref-picker-empty";
      empty.textContent = "当前项目还没有可用的 2D 图片，可点击「本地选图」上传参考图";
      grid.appendChild(empty);
      return;
    }
    const thumbRequests = new Map<Element, () => void>();
    referenceThumbObserver = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        thumbRequests.get(entry.target)?.();
        thumbRequests.delete(entry.target);
      }
    }, { root: grid }) : undefined;
    for (const item of images) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `studio3d-ref-picker-item${selectedRefImage?.workspaceRelPath === item.relPath ? " is-selected" : ""}`;
      btn.dataset.refRelPath = item.relPath;
      btn.title = item.label;

      const thumbHolder = document.createElement("div");
      thumbHolder.className = "studio3d-ref-picker-placeholder";
      thumbHolder.textContent = "图片";
      const caption = document.createElement("span");
      caption.className = "studio3d-ref-picker-caption";
      caption.textContent = item.label;
      btn.append(thumbHolder, caption);

      const cacheKey = mediaCacheKey(snap, item.relPath);
      const cached = localState.mediaPreviewCache.get(cacheKey);
      let loadedPreviewUrl = "";
      const mountThumb = (url: string) => {
        if (!RASTER_PREVIEW_URL_RE.test(url)) return;
        loadedPreviewUrl = url;
        const imgEl = document.createElement("img");
        imgEl.className = "studio3d-ref-picker-thumb";
        imgEl.src = url;
        imgEl.alt = item.label;
        if (thumbHolder.parentElement === btn) {
          btn.replaceChild(imgEl, thumbHolder);
        }
      };
      if (cached?.kind === "image" && cached.dataUrl) {
        mountThumb(cached.dataUrl);
      } else if (typeof desktop.readWorkspaceMediaAsset === "function" && referenceThumbObserver) {
        thumbRequests.set(btn, () => void desktop
          .readWorkspaceMediaAsset({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            relPath: item.relPath,
          })
          .then((payload) => {
            if (!btn.isConnected || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
            if (payload.kind === "image" && payload.dataUrl && payload.bytes <= 2 * 1024 * 1024) {
              mountThumb(payload.dataUrl);
            }
          })
          .catch(() => {}));
        referenceThumbObserver.observe(btn);
      }

      btn.addEventListener("click", () => {
        if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching || localState.ai3dBusy) return;
        setSelectedReferenceImage({
          source: "workspace",
          label: item.label,
          workspaceRelPath: item.relPath,
          previewUrl: loadedPreviewUrl,
        });
        setRefPickerOpen(false);
      });
      grid.appendChild(btn);
    }
  }

  function renderReferenceImageUi(): void {
    const emptyEl = document.getElementById("ai-3d-ref-empty");
    const selectedEl = document.getElementById("ai-3d-ref-selected");
    const thumbEl = document.getElementById("ai-3d-ref-thumb") as HTMLImageElement | null;
    const nameEl = document.getElementById("ai-3d-ref-name");
    const modeTagEl = document.getElementById("ai-3d-ref-mode-tag");
    const projectBtn = document.getElementById("btn-ai-3d-ref-project") as HTMLButtonElement | null;
    const localBtn = document.getElementById("btn-ai-3d-ref-local") as HTMLButtonElement | null;
    const clearBtn = document.getElementById("btn-ai-3d-ref-clear") as HTMLButtonElement | null;

    if (projectBtn) projectBtn.disabled = localState.ai3dBusy || !projectState.snapshot;
    if (localBtn) localBtn.disabled = localState.ai3dBusy;
    if (clearBtn) clearBtn.disabled = localState.ai3dBusy;

    if (!emptyEl || !selectedEl) return;
    const selected = selectedRefImage;
    if (!selected) {
      emptyEl.classList.remove("hidden");
      selectedEl.classList.add("hidden");
      if (thumbEl) thumbEl.removeAttribute("src");
      if (nameEl) nameEl.textContent = "";
      dom.btnAi3dGenerate.textContent = "生成 3D";
      return;
    }
    emptyEl.classList.add("hidden");
    selectedEl.classList.remove("hidden");
    if (nameEl) nameEl.textContent = selected.label;
    if (modeTagEl) modeTagEl.textContent = "用参考图生成 3D";
    if (thumbEl) {
      if (RASTER_PREVIEW_URL_RE.test(selected.previewUrl)) {
        thumbEl.src = selected.previewUrl;
        thumbEl.classList.remove("hidden");
      } else {
        thumbEl.removeAttribute("src");
        thumbEl.classList.add("hidden");
        const snap = projectState.snapshot;
        const relPath = selected.workspaceRelPath;
        if (snap && relPath && typeof desktop.readWorkspaceMediaAsset === "function") {
          void desktop
            .readWorkspaceMediaAsset({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              relPath,
            })
            .then((payload) => {
              if (
                payload.kind === "image" &&
                payload.dataUrl && RASTER_PREVIEW_URL_RE.test(payload.dataUrl) &&
                selectedRefImage === selected && !projectState.projectSwitching &&
                projectState.snapshot?.projectSessionId === snap.projectSessionId
              ) {
                selectedRefImage = { ...selectedRefImage, previewUrl: payload.dataUrl };
                thumbEl.src = payload.dataUrl;
                thumbEl.classList.remove("hidden");
              }
            })
            .catch(() => {});
        }
      }
    }
    dom.btnAi3dGenerate.textContent = "用参考图生成 3D";
  }

  function setSelectedReferenceImage(selection: Ai3dReferenceImageSelection | null): void {
    syncSessionScoped3dUi();
    referenceSelectionRevision++;
    selectedRefImage = selection;
    renderReferenceImageUi();
    syncAi3dPromptLimit();
  }

  function clearSelectedReferenceImage(): void {
    referenceSelectionRevision++;
    selectedRefImage = null;
    const fileInput = document.getElementById("ai-3d-ref-file-input") as HTMLInputElement | null;
    if (fileInput) fileInput.value = "";
    setRefPickerOpen(false);
    renderReferenceImageUi();
    syncAi3dPromptLimit();
  }

  function renderPresetChipsState(): void {
    const container = document.getElementById("ai-3d-preset-chips");
    if (!container) return;
    for (const btn of container.querySelectorAll<HTMLButtonElement>("[data-ai3d-preset]")) {
      const id = btn.dataset.ai3dPreset as Ai3dPromptPresetId | undefined;
      if (!id) continue;
      const active = activePresetIds.has(id);
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
      btn.disabled = localState.ai3dBusy;
    }
  }

  function resolveSelectedTargetPolycount(): number {
    const parsed = Number(dom.ai3dPolySelect.value);
    return Number.isFinite(parsed) && parsed >= 100
      ? Math.round(parsed)
      : DEFAULT_AI3D_TARGET_POLYCOUNT;
  }

  function renderPolyTierState(): void {
    const activePoly = resolveSelectedTargetPolycount();
    const container = document.getElementById("ai-3d-tier-seg");
    if (!container) return;
    for (const btn of container.querySelectorAll<HTMLButtonElement>("[data-ai3d-poly]")) {
      const poly = Number(btn.dataset.ai3dPoly);
      const active = Number.isFinite(poly) && poly === activePoly;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.disabled = localState.ai3dBusy;
    }
  }

  function setTargetPolycount(polycount: number): void {
    const normalized =
      Number.isFinite(polycount) && polycount >= 100
        ? Math.round(polycount)
        : DEFAULT_AI3D_TARGET_POLYCOUNT;
    dom.ai3dPolySelect.value = String(normalized);
    renderPolyTierState();
  }

  function togglePromptPreset(id: Ai3dPromptPresetId): void {
    if (activePresetIds.has(id)) activePresetIds.delete(id);
    else activePresetIds.add(id);
    renderPresetChipsState();
    syncAi3dPromptLimit();
  }

  function switchTo3dAiWorkshop(): void {
    const model3dPill = dom.assetsCatPills?.querySelector<HTMLButtonElement>('[data-assets-cat="model3d"]');
    if (model3dPill && !model3dPill.classList.contains("hidden")) {
      model3dPill.click();
    } else {
      localState.assetsCategory = "model3d";
      callbacks.renderAssetsPanel();
    }
    const aiModeBtn = document.querySelector<HTMLButtonElement>('#studio3d-mode-tabs [data-studio3d-mode="ai"]');
    if (aiModeBtn) {
      aiModeBtn.click();
    } else {
      localState.studio3dMode = "ai";
    }
  }

  function enhance2dAssetCardsWith3dShortcut(): void {
    const grid = dom.assetSlotGrid;
    const snap = projectState.snapshot;
    if (!grid || !snap) return;
    const model3dPill = dom.assetsCatPills?.querySelector<HTMLButtonElement>('[data-assets-cat="model3d"]');
    if (model3dPill?.classList.contains("hidden")) return;

    const slotsById = new Map((snap.assetsManifest?.slots ?? []).map((s) => [s.slotId, s]));
    for (const row of grid.querySelectorAll<HTMLElement>(".slot-row")) {
      const actions = row.querySelector<HTMLElement>(".slot-actions");
      if (!actions || actions.querySelector('[data-action="send-to-3d-ref"]')) continue;
      const slotId = row.dataset.assetSlotId;
      let relPath = "";
      let label = "";
      if (slotId && slotsById.has(slotId)) {
        const slot = slotsById.get(slotId)!;
        relPath = normalizeWorkshopRelPath(slot.adoptedPath);
        label = slot.label;
      } else {
        const subText = row.querySelector(".slot-sub")?.textContent ?? "";
        const parts = subText.split("·").map((p) => p.trim());
        const candidate = parts[parts.length - 1] ?? "";
        if (/\.(?:png|jpe?g|webp)$/i.test(candidate)) {
          relPath = normalizeWorkshopRelPath(candidate);
          label = row.querySelector(".slot-title")?.textContent?.trim() || relPath.split("/").pop() || relPath;
        }
      }
      if (!relPath || !/\.(?:png|jpe?g|webp)$/i.test(relPath)) continue;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "outline-btn studio3d-2d-to-3d-btn";
      btn.dataset.action = "send-to-3d-ref";
      btn.textContent = "生成 3D";
      btn.title = `以「${label}」为参考图生成 3D 模型`;
      btn.addEventListener("click", () => {
        const currentSnap = projectState.snapshot;
        if (currentSnap?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching || localState.ai3dBusy) return;
        const cached = currentSnap ? localState.mediaPreviewCache.get(mediaCacheKey(currentSnap, relPath)) : undefined;
        setSelectedReferenceImage({
          source: "workspace",
          label,
          workspaceRelPath: relPath,
          previewUrl: cached?.kind === "image" && cached.dataUrl ? cached.dataUrl : "",
        });
        switchTo3dAiWorkshop();
        autoGrowAi3dTextarea(dom.ai3dPromptInput);
        dom.ai3dPromptInput.focus();
        shell.showToast(`已将「${label}」设为 3D 参考图，可直接点击生成 3D`, 3000);
      });
      actions.appendChild(btn);
    }
  }

  function bindEnhanced3dDockEvents(): void {
    const presetContainer = document.getElementById("ai-3d-preset-chips");
    if (presetContainer) {
      for (const btn of presetContainer.querySelectorAll<HTMLButtonElement>("[data-ai3d-preset]")) {
        const id = btn.dataset.ai3dPreset as Ai3dPromptPresetId | undefined;
        if (!id) continue;
        btn.addEventListener("click", () => togglePromptPreset(id));
      }
    }

    const tierContainer = document.getElementById("ai-3d-tier-seg");
    if (tierContainer) {
      for (const btn of tierContainer.querySelectorAll<HTMLButtonElement>("[data-ai3d-poly]")) {
        const poly = Number(btn.dataset.ai3dPoly);
        if (!Number.isFinite(poly) || poly < 100) continue;
        btn.addEventListener("click", () => {
          if (localState.ai3dBusy) return;
          setTargetPolycount(poly);
        });
      }
    }
    dom.ai3dPolySelect?.addEventListener("change", () => {
      renderPolyTierState();
    });

    dom.ai3dPromptInput?.addEventListener("input", () => {
      autoGrowAi3dTextarea(dom.ai3dPromptInput);
    });

    document.getElementById("btn-ai-3d-ref-project")?.addEventListener("click", () => {
      const picker = document.getElementById("ai-3d-ref-picker");
      const currentlyHidden = picker?.classList.contains("hidden") ?? true;
      setRefPickerOpen(currentlyHidden);
    });
    document.getElementById("btn-ai-3d-ref-picker-close")?.addEventListener("click", () => {
      setRefPickerOpen(false);
    });
    document.getElementById("btn-ai-3d-ref-clear")?.addEventListener("click", () => {
      clearSelectedReferenceImage();
    });
    document.getElementById("btn-ai-3d-slot-context-clear")?.addEventListener("click", () => {
      activeSlotContext = null;
      renderSlotContextBanner();
    });

    const fileInput = document.getElementById("ai-3d-ref-file-input") as HTMLInputElement | null;
    document.getElementById("btn-ai-3d-ref-local")?.addEventListener("click", () => {
      setRefPickerOpen(false);
      fileInput?.click();
    });
    fileInput?.addEventListener("change", () => {
      syncSessionScoped3dUi();
      const file = fileInput.files?.[0];
      if (!file || projectState.projectSwitching || localState.ai3dBusy) return;
      fileInput.value = "";
      const mime = file.type.toLowerCase();
      if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") {
        shell.showToast("仅支持 PNG、JPG 或 WebP 格式的参考图");
        return;
      }
      if (file.size <= 0 || file.size > MAX_AI3D_REFERENCE_IMAGE_BYTES) {
        shell.showToast("参考图文件过大，请选择 10 MB 以内的图片");
        return;
      }
      const reader = new FileReader();
      const selectionRevision = ++referenceSelectionRevision;
      const sessionId = projectState.snapshot?.projectSessionId;
      const isCurrentSelection = () => selectionRevision === referenceSelectionRevision &&
        sessionId === projectState.snapshot?.projectSessionId && !projectState.projectSwitching && !localState.ai3dBusy;
      reader.onload = () => {
        if (!isCurrentSelection()) return;
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!RASTER_PREVIEW_URL_RE.test(dataUrl)) {
          shell.showToast("读取参考图失败，请重新选择");
          return;
        }
        setSelectedReferenceImage({
          source: "local",
          label: file.name,
          dataUrl,
          previewUrl: dataUrl,
        });
      };
      reader.onerror = () => {
        if (isCurrentSelection()) shell.showToast("读取参考图失败，请重新选择");
      };
      reader.readAsDataURL(file);
    });

    if (typeof MutationObserver === "function" && dom.assetSlotGrid) {
      const gridObserver = new MutationObserver(() => enhance2dAssetCardsWith3dShortcut());
      gridObserver.observe(dom.assetSlotGrid, { childList: true });
    }

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener(OPEN_3D_AI_GENERATOR_EVENT, (ev: Event) => {
        const detail = (ev as CustomEvent<Open3dAiGeneratorEventDetail>).detail ?? {};
        syncSessionScoped3dUi();
        switchTo3dAiWorkshop();
        if (detail.switchOnly) {
          activeSlotContext = null;
          renderSlotContextBanner();
          return;
        }
        if (detail.slotId && detail.label) {
          activeSlotContext = { slotId: detail.slotId, label: detail.label };
          renderSlotContextBanner();
        }
        if (detail.suggestedPrompt && !dom.ai3dPromptInput.value.trim()) {
          dom.ai3dPromptInput.value = detail.suggestedPrompt;
        }
        autoGrowAi3dTextarea(dom.ai3dPromptInput);
        syncAi3dPromptLimit();
        dom.ai3dPromptInput.focus();
      });
    }

    renderPresetChipsState();
    renderPolyTierState();
    renderReferenceImageUi();
    renderSlotContextBanner();
    autoGrowAi3dTextarea(dom.ai3dPromptInput);
  }

  bindEnhanced3dDockEvents();

  function workshopRequest(scope: keyof typeof localState.requestSeq, sessionId: string | undefined): () => boolean {
    const sequence = ++localState.requestSeq[scope];
    const projectId = projectState.snapshot?.project.projectId;
    return () => !projectState.projectSwitching && localState.requestSeq[scope] === sequence &&
      projectState.snapshot?.projectSessionId === sessionId && projectState.snapshot?.project.projectId === projectId;
  }

  function mediaOperationStorageKey(projectId: string, kind: MediaOperationKind): string {
    return `pressmake.media-operation.${projectId}.${kind}`;
  }

  function readMediaOperationId(projectId: string, kind: MediaOperationKind): string {
    try {
      return window.localStorage.getItem(mediaOperationStorageKey(projectId, kind)) ?? "";
    } catch {
      return "";
    }
  }

  function rememberMediaOperationId(projectId: string, kind: MediaOperationKind, operationId: string): void {
    try {
      window.localStorage.setItem(mediaOperationStorageKey(projectId, kind), operationId);
    } catch {
      // The host still records the operation before making the provider request.
    }
  }

  function readProjectMediaTasks(projectId: string): PersistedMediaTask[] {
    let tasks = readMediaTaskQueue(window.localStorage, projectId);
    let hasQueue = false;
    try {
      hasQueue = window.localStorage.getItem(mediaTaskQueueStorageKey(projectId)) !== null;
    } catch {
      // Restricted storage can have neither a queue nor a legacy ID.
    }
    if (!hasQueue) {
      for (const kind of ["model3d", "sfx", "music"] as const) {
        const legacyId = readMediaOperationId(projectId, kind).trim();
        if (legacyId) {
          tasks = upsertMediaTask(tasks, {
            operationId: legacyId,
            kind,
            label: kind === "model3d" ? "上次 3D 生成任务" : kind === "music" ? "上次 AI 背景音乐任务" : "上次 AI 音效任务",
            status: "pending",
          });
        }
      }
      if (tasks.length > 0) {
        writeMediaTaskQueue(window.localStorage, projectId, tasks);
      }
    }
    return tasks;
  }

  function forgetLegacyMediaOperation(projectId: string, task: Pick<PersistedMediaTask, "kind" | "operationId">): void {
    if (readMediaOperationId(projectId, task.kind).trim() !== task.operationId) return;
    try {
      window.localStorage.removeItem(mediaOperationStorageKey(projectId, task.kind));
    } catch {
      // The persisted queue also records that migration has already run.
    }
    const input = task.kind === "model3d" ? dom.ai3dOperationId : dom.aiAudioOperationId;
    if (input.value.trim() === task.operationId) input.value = "";
  }

  function readVisibleProjectMediaTasks(projectId: string): PersistedMediaTask[] {
    const tasks = readProjectMediaTasks(projectId);
    const { visibleTasks, obsoleteTasks } = filterVisibleMediaTasks(tasks, localState.collectedMediaOperations);
    if (obsoleteTasks.length > 0) {
      writeMediaTaskQueue(window.localStorage, projectId, visibleTasks);
      for (const task of obsoleteTasks) forgetLegacyMediaOperation(projectId, task);
    }
    return visibleTasks.filter((task) => !(
      task.status === "ready" &&
      (task.kind === "model3d"
        ? task.operationId === localState.ai3dLastPreview?.operationId
        : task.operationId === localState.aiAudioLastPreview?.operationId ||
          (localState.builtinAudioPreview?.projectSessionId === projectState.snapshot?.projectSessionId &&
            task.operationId === localState.builtinAudioPreview?.item.operationId))
    ));
  }

  function trackedMediaOperations(projectId: string) {
    return readProjectMediaTasks(projectId).flatMap(({ kind, operationId }) =>
      MediaOperationIdSchema.safeParse(operationId).success ? [{ kind, operationId }] : [],
    );
  }

  function recordMediaTask(
    projectId: string,
    entry: Omit<PersistedMediaTask, "createdAt" | "updatedAt">,
  ): void {
    const tasks = readProjectMediaTasks(projectId);
    const old = tasks.find((task) => task.kind === entry.kind && task.operationId === entry.operationId);
    if (entry.kind !== "model3d" && (old?.status === "ready" || old?.status === "completed") &&
        (entry.status === "pending" || entry.status === "failed")) return;
    const notice = localState.mediaNotices.get(entry.kind);
    const reconciled = entry.status === "pending" && notice?.operationId === entry.operationId
      ? { ...entry, status: notice.outcome === "completed" ? "ready" as const : "failed" as const }
      : entry;
    const next = upsertMediaTask(tasks, reconciled);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    renderMediaTaskStrips();
  }

  function deleteMediaTask(projectId: string, operationId: string, kind: PersistedMediaTask["kind"]): void {
    const current = readProjectMediaTasks(projectId);
    const next = removeMediaTask(current, operationId, kind);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    forgetLegacyMediaOperation(projectId, { operationId, kind });
    renderMediaTaskStrips();
  }

  function renderTaskStripForContainer(
    container: HTMLElement | null,
    projectId: string | undefined,
    tasks: readonly PersistedMediaTask[],
    onRecover: (task: PersistedMediaTask) => void,
    busy: boolean,
    kindGroup: "model3d" | "audio",
  ): void {
    if (!container) return;
    container.replaceChildren();
    if (!projectId || tasks.length === 0) {
      container.classList.add("hidden");
      return;
    }
    const projectSessionId = projectState.snapshot?.projectSessionId;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === projectSessionId &&
      projectState.snapshot?.project.projectId === projectId;
    container.classList.remove("hidden");
    const kindWord = kindGroup === "model3d" ? "3D 模型" : "音频";
    for (const task of tasks) {
      const row = document.createElement("div");
      row.className = `studio3d-task-row is-${task.status}`;
      row.dataset.taskStatus = task.status;

      const info = document.createElement("div");
      info.className = "studio3d-task-info";

      const cleanLabel = formatPlain3dTaskLabel(task.label);
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);

      if (task.status === "pending") {
        const dot = document.createElement("span");
        dot.className = "studio3d-task-spinner";
        dot.setAttribute("aria-hidden", "true");

        const textWrap = document.createElement("div");
        textWrap.className = "studio3d-task-text-wrap";

        const text = document.createElement("span");
        text.className = "studio3d-task-title";
        text.textContent = formatModel3dPendingTaskTitle(kindWord, cleanLabel, task.detail, pct);

        const track = document.createElement("div");
        track.className = "studio3d-task-progress";
        const fill = document.createElement("div");
        fill.className = `studio3d-task-progress-fill${pct !== null ? "" : " is-indeterminate"}`;
        if (pct !== null) {
          fill.style.width = `${Math.max(6, Math.min(100, pct))}%`;
        }
        track.appendChild(fill);
        textWrap.append(text, track);
        info.append(dot, textWrap);

        const actions = document.createElement("div");
        actions.className = "studio3d-task-actions";
        const checkBtn = document.createElement("button");
        checkBtn.type = "button";
        checkBtn.className = "quiet-btn studio3d-task-btn";
        checkBtn.textContent = "查看进度";
        checkBtn.disabled = busy;
        checkBtn.addEventListener("click", () => { if (isCurrent()) onRecover(task); });
        actions.appendChild(checkBtn);
        row.append(info, actions);
      } else if (task.status === "ready") {
        const badge = document.createElement("span");
        badge.className = "studio3d-task-ready-dot";
        badge.setAttribute("aria-hidden", "true");

        const text = document.createElement("span");
        text.className = "studio3d-task-title";
        text.textContent = cleanLabel
          ? `新 ${kindWord}「${cleanLabel}」已生成好`
          : `新 ${kindWord}已生成好`;

        info.append(badge, text);

        const actions = document.createElement("div");
        actions.className = "studio3d-task-actions";

        const importBtn = document.createElement("button");
        importBtn.type = "button";
        importBtn.className = "primary-btn studio3d-task-btn";
        importBtn.textContent = "放入项目";
        importBtn.disabled = busy;
        importBtn.addEventListener("click", () => { if (isCurrent()) onRecover(task); });

        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "quiet-btn studio3d-task-btn";
        dismissBtn.textContent = "暂不导入";
        dismissBtn.disabled = busy;
        dismissBtn.addEventListener("click", () => deleteMediaTask(projectId, task.operationId, task.kind));

        actions.append(importBtn, dismissBtn);
        row.append(info, actions);
      } else {
        const isConcurrencyBusy = Boolean(
          task.detail && /no_more_concurrent_tasks|active-task limit|排队等待空位|生成通道仍然繁忙/i.test(task.detail),
        );
        const badge = document.createElement("span");
        badge.className = "secret-badge warn";
        badge.textContent = isConcurrencyBusy ? "通道繁忙" : "未完成";

        const text = document.createElement("span");
        text.className = "studio3d-task-title";
        text.textContent = kindGroup === "audio" && task.detail
          ? sanitizeWorkshopAudioText(task.detail)
          : isConcurrencyBusy
          ? (cleanLabel ? `${kindWord}「${cleanLabel}」排队通道已满，请稍后重试` : `${kindWord}排队通道已满，请稍后重试`)
          : (cleanLabel ? `${kindWord}「${cleanLabel}」生成未完成` : `${kindWord}生成未完成`);
        if (task.detail) {
          text.title = isConcurrencyBusy
            ? "本次任务已结束，请稍后重新生成"
            : task.detail;
        }

        info.append(badge, text);

        const actions = document.createElement("div");
        actions.className = "studio3d-task-actions";

        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "outline-btn studio3d-task-btn";
        retryBtn.textContent = kindGroup === "audio" && task.detail?.includes("任务状态暂无法确认")
          ? "查看原任务结果"
          : "重新检查";
        retryBtn.disabled = busy;
        retryBtn.addEventListener("click", () => { if (isCurrent()) onRecover(task); });

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "quiet-btn studio3d-task-btn";
        clearBtn.textContent = "忽略";
        clearBtn.disabled = busy;
        clearBtn.addEventListener("click", () => deleteMediaTask(projectId, task.operationId, task.kind));

        actions.append(retryBtn, clearBtn);
        row.append(info, actions);
      }

      if (task.kind !== "model3d" && task.status === "failed" && task.detail?.includes("暂不可用")) {
        const settingsBtn = document.createElement("button");
        settingsBtn.type = "button";
        settingsBtn.className = "outline-btn studio3d-task-btn";
        settingsBtn.textContent = "检查服务商连接";
        settingsBtn.addEventListener("click", () => {
          if (isCurrent()) void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
        });
        row.appendChild(settingsBtn);
      }
      if (task.kind !== "model3d" && (task.status === "failed" || task.status === "pending") &&
          task.providerLabel && !task.providerLabel.startsWith("内置")) {
        const kind = task.kind;
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "quiet-btn studio3d-task-btn";
        previewBtn.textContent = kind === "music" ? "试用内置音乐" : "试用内置音效";
        previewBtn.disabled = busy;
        previewBtn.addEventListener("click", () => {
          if (!isCurrent()) return;
          dom.aiAudioKindSelect.value = kind;
          void handleAiAudio(false, task.label, {
            forceBuiltinPreview: {
              originExternalProvider: task.audioSettings?.providerId ?? task.providerLabel!,
              originExternalOperationId: task.operationId,
            },
          });
        });
        row.appendChild(previewBtn);
      }

      container.appendChild(row);
    }
  }

  function renderMediaTaskStrips(): void {
    const projectId = projectState.snapshot?.project.projectId;
    const visibleTasks = projectId ? readVisibleProjectMediaTasks(projectId) : [];
    const model3dTasks = visibleTasks.filter((t) => t.kind === "model3d");
    const audioTasks = visibleTasks.filter((t) => t.kind === "sfx" || t.kind === "music");
    renderTaskStripForContainer(
      document.getElementById("studio3d-task-strip"),
      projectId,
      model3dTasks,
      (task) => {
        dom.ai3dOperationId.value = task.operationId;
        void handleAi3d(true, task.label, { operationId: task.operationId });
      },
      localState.ai3dBusy,
      "model3d",
    );
    renderTaskStripForContainer(
      document.getElementById("ai-audio-task-strip"),
      projectId,
      audioTasks,
      (task) => {
        const audioKind = task.kind === "music" ? "music" : "sfx";
        dom.aiAudioKindSelect.value = audioKind;
        dom.aiAudioOperationId.value = task.operationId;
        void handleAiAudio(true, task.label, { resumeTarget: { kind: audioKind, operationId: task.operationId } });
      },
      localState.aiAudioBusy,
      "audio",
    );
    callbacks.renderStudio3dShelf();
    callbacks.renderAudioStudioShelf();
  }

  function aiAudioKind(): "sfx" | "music" {
    return dom.aiAudioKindSelect.value === "music" ? "music" : "sfx";
  }

  function setAiAudioBusy(busy: boolean): void {
    localState.aiAudioBusy = busy;
    dom.aiAudioOperationId.disabled = busy;
    dom.btnAiAudioGenerate.disabled = busy;
    dom.btnAiAudioResume.disabled = busy;
  }

  function syncAiAudioKind(): void {
    localState.requestSeq.audio++;
    setAiAudioBusy(false);
    const music = aiAudioKind() === "music";
    dom.aiAudioDurationInput.min = music ? "3" : "0.5";
    dom.aiAudioDurationInput.max = music ? "180" : "30";
    dom.aiAudioDurationInput.value = music ? "10" : "2.5";
    const projectId = projectState.snapshot?.project.projectId;
    dom.aiAudioOperationId.value = projectId ? readMediaOperationId(projectId, aiAudioKind()) : "";
    dom.aiAudioStatusHint.textContent = "";
    clearAiAudioIntentBanner();
    dom.aiAudioPreviewBox.classList.add("hidden");
    dom.aiAudioPreviewAudio.pause();
    dom.aiAudioPreviewAudio.removeAttribute("src");
    dom.aiAudioPreviewAudio.load();
    dom.aiAudioPreviewMeta.textContent = "";
  }

  function ensureAiAudioIntentBanner(): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const existing = document.getElementById("ai-audio-intent-notice");
    if (existing) return existing;
    const parent =
      document.getElementById("ai-audio-controls-box") ??
      dom.aiAudioStatusHint.parentElement?.parentElement ??
      dom.aiAudioStatusHint.parentElement;
    if (!parent) return null;
    const banner = document.createElement("div");
    banner.id = "ai-audio-intent-notice";
    banner.className = "studio3d-task-row hidden";
    banner.setAttribute("role", "status");
    banner.setAttribute("aria-live", "polite");
    parent.appendChild(banner);
    return banner;
  }

  function clearAiAudioIntentBanner(): void {
    const banner = typeof document !== "undefined" ? document.getElementById("ai-audio-intent-notice") : null;
    if (!banner) return;
    banner.replaceChildren();
    banner.classList.add("hidden");
  }

  function renderAiAudioIntentBanner(params: {
    kind: "sfx" | "music";
    operationId: string;
    outcome: "pending" | "unknown_outcome" | "failed";
    providerId: string;
    providerName: string;
    message: string;
    taskLabel: string;
    canOfferBuiltinPreview: boolean;
  }): void {
    const banner = ensureAiAudioIntentBanner();
    if (!banner) return;
    const projectSessionId = projectState.snapshot?.projectSessionId;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === projectSessionId;
    banner.replaceChildren();
    banner.classList.remove("hidden");
    banner.dataset.audioIntentOutcome = params.outcome;
    banner.dataset.audioOperationId = params.operationId;

    const info = document.createElement("div");
    info.className = "studio3d-task-info";
    const text = document.createElement("span");
    text.className = "studio3d-task-title";
    text.textContent = params.message;
    info.appendChild(text);

    const actions = document.createElement("div");
    actions.className = "studio3d-task-actions";

    const settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.className = "outline-btn studio3d-task-btn";
    settingsBtn.dataset.audioNoticeAction = "check-provider";
    settingsBtn.textContent = "检查服务商连接";
    settingsBtn.addEventListener("click", () => {
      if (!isCurrent()) return;
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
    });
    actions.appendChild(settingsBtn);

    if (params.outcome === "unknown_outcome" || params.outcome === "pending") {
      const checkTaskBtn = document.createElement("button");
      checkTaskBtn.type = "button";
      checkTaskBtn.className = "outline-btn studio3d-task-btn";
      checkTaskBtn.dataset.audioNoticeAction = "check-original-task";
      checkTaskBtn.textContent = "查看原任务结果";
      checkTaskBtn.addEventListener("click", () => {
        if (!isCurrent()) return;
        dom.aiAudioKindSelect.value = params.kind;
        dom.aiAudioOperationId.value = params.operationId;
        void handleAiAudio(true, params.taskLabel, { resumeTarget: { kind: params.kind, operationId: params.operationId } });
      });
      actions.appendChild(checkTaskBtn);
    }

    if (params.canOfferBuiltinPreview && params.providerId !== PROCEDURAL_PROVIDER_ID) {
      const capLabel = params.kind === "music" ? "音乐" : "音效";
      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = "quiet-btn studio3d-task-btn";
      previewBtn.dataset.audioNoticeAction = "try-builtin-preview";
      previewBtn.textContent = `试用内置${capLabel}`;
      previewBtn.addEventListener("click", () => {
        if (!isCurrent()) return;
        dom.aiAudioKindSelect.value = params.kind;
        void handleAiAudio(false, params.taskLabel, {
          forceBuiltinPreview: {
            originExternalProvider: params.providerId,
            originExternalOperationId: params.operationId,
          },
        });
      });
      actions.appendChild(previewBtn);
    }

    banner.append(info, actions);
  }

  function showPendingMediaStatus(
    kind: "model3d" | "sfx" | "music",
    operationId: string,
    result: Parameters<typeof mediaOperationStatus>[0] & { provider?: string; canOfferBuiltinPreview?: boolean },
  ): void {
    const notice = localState.mediaNotices.get(kind);
    const status = notice?.operationId === operationId && result.outcome === "pending" ? notice : result;
    const element = kind === "model3d" ? dom.ai3dStatusHint : dom.aiAudioStatusHint;
    if (kind !== "model3d" && status.outcome !== "completed") {
      const caps = context.settings?.getEffectiveMediaCapabilities();
      const providerId = "provider" in status && typeof status.provider === "string" ? status.provider : undefined;
      const providerName = resolveWorkshopAudioProviderName(providerId, caps);
      const copy = formatWorkshopAudioNoticeCopy({
        kind,
        outcome: status.outcome === "pending" ? "pending" : status.outcome === "unknown_outcome" ? "unknown_outcome" : "failed",
        ...(providerId ? { providerId } : {}),
        providerName,
        ...("userNotice" in status && typeof status.userNotice === "string" ? { userNotice: status.userNotice } : {}),
      });
      element.textContent = copy;
      const canOffer =
        ("canOfferBuiltinPreview" in status ? status.canOfferBuiltinPreview : undefined) ??
        (providerId !== PROCEDURAL_PROVIDER_ID);
      renderAiAudioIntentBanner({
        kind,
        operationId,
        outcome: status.outcome === "pending" ? "pending" : status.outcome === "unknown_outcome" ? "unknown_outcome" : "failed",
        providerId: providerId ?? "external-audio",
        providerName,
        message: copy,
        taskLabel: dom.aiAudioPromptInput.value.trim() || (kind === "music" ? "AI 背景音乐" : "AI 音效"),
        canOfferBuiltinPreview: Boolean(canOffer),
      });
      return;
    }
    element.textContent = status.outcome === "completed"
      ? (kind === "model3d" ? "新 3D 模型已生成好，点击「放入项目」即可预览" : "新音频已生成好，点击「放入项目」即可试听")
      : mediaOperationStatus(status);
  }

  const audioNoticeVersions = new Map<string, number>();
  function handleMediaJobReadyNotice(notice: WorkbenchMediaJobReadyNotice): void {
    const snap = projectState.snapshot;
    if (
      !snap ||
      projectState.projectSwitching ||
      notice.projectId !== snap.project.projectId ||
      notice.projectSessionId !== snap.projectSessionId
    ) {
      return;
    }
    if ((notice.kind === "sfx" || notice.kind === "music") &&
        !acceptAudioJobReadyNotice(audioNoticeVersions, notice)) return;
    const regeneration = audioRegenResumes.get(localState);
    if (notice.operationId === regeneration?.operationId && notice.kind === regeneration.kind) {
      void regeneration.resume();
      return;
    }
    if (notice.kind === "model3d" || notice.kind === "sfx" || notice.kind === "music") {
      const normalizedOutput = notice.outputPath ? normalizeWorkshopRelPath(notice.outputPath) : "";
      const input = notice.kind === "model3d" ? dom.ai3dOperationId : dom.aiAudioOperationId;

      const nextStatus = notice.outcome === "completed" ? "ready" : "failed";
      const existingTask = readProjectMediaTasks(snap.project.projectId).find(
        (t) => t.operationId === notice.operationId && t.kind === notice.kind,
      );
      if (notice.kind !== "model3d" && nextStatus === "failed" &&
          (existingTask?.status === "ready" || existingTask?.status === "completed")) return;
      if (input.value.trim() === notice.operationId && (notice.kind === "model3d" || notice.kind === aiAudioKind())) {
        localState.mediaNotices.set(notice.kind, notice);
      }
      const fallbackLabel =
        notice.kind === "model3d" ? "新 3D 模型" : notice.kind === "music" ? "新背景音乐" : "新游戏音效";
      const audioNoticeCopy =
        notice.kind === "sfx" || notice.kind === "music"
          ? notice.outcome === "completed" && existingTask?.providerLabel?.startsWith("内置试听")
            ? existingTask.providerLabel
            : formatWorkshopAudioNoticeCopy({
              kind: notice.kind,
              outcome: notice.outcome,
              providerId: notice.provider,
              providerName: resolveWorkshopAudioProviderName(notice.provider, context.settings?.getEffectiveMediaCapabilities()),
            })
          : undefined;
      recordMediaTask(snap.project.projectId, {
        operationId: notice.operationId,
        kind: notice.kind,
        label: existingTask?.label ?? fallbackLabel,
        status: nextStatus,
        ...(normalizedOutput ? { outputPath: normalizedOutput } : {}),
        ...(notice.kind !== "model3d" ? {
          providerLabel: existingTask?.providerLabel?.startsWith("内置试听")
            ? existingTask.providerLabel
            : resolveWorkshopAudioProviderName(notice.provider, context.settings?.getEffectiveMediaCapabilities()),
        } : {}),
        ...(audioNoticeCopy
          ? { detail: audioNoticeCopy }
          : notice.errorMessage
            ? { detail: sanitizeWorkshopAudioText(notice.errorMessage) }
            : {}),
      });
      if (notice.outcome === "completed") {
        void callbacks.refreshWorkspaceMediaSection().then(() => {
          if (projectState.snapshot?.projectSessionId !== notice.projectSessionId ||
            !readVisibleProjectMediaTasks(notice.projectId).some((task) =>
              task.kind === notice.kind && task.operationId === notice.operationId && task.status === "ready")) return;
          shell.showToast(
            notice.kind === "model3d"
              ? "新 3D 模型已生成好，点击「放入项目」即可查看"
              : "新音频已生成好，点击「放入项目」即可试听",
            3200,
          );
        });
      }
    }
    if (
      (notice.kind === "model3d" && dom.ai3dOperationId.value.trim() === notice.operationId) ||
      (notice.kind === aiAudioKind() && dom.aiAudioOperationId.value.trim() === notice.operationId)
    ) {
      localState.mediaNotices.set(notice.kind, notice);
      showPendingMediaStatus(notice.kind, notice.operationId, notice);
    }
  }

  async function handleAiAudio(
    resume: boolean,
    taskLabelOverride?: string,
    opts?: HandleAiAudioOptions,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || localState.aiAudioBusy) return;
    const kind = resume && opts?.resumeTarget ? opts.resumeTarget.kind : aiAudioKind();
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const generate = kind === "music" ? desktop.generateMusicAsset : desktop.generateSfxAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此音频操作");
      return;
    }
    const forcePreview = !resume ? opts?.forceBuiltinPreview : undefined;
    const originSettings = forcePreview
      ? readProjectMediaTasks(projectId).find((task) => task.kind === kind && task.operationId === forcePreview.originExternalOperationId)?.audioSettings
      : undefined;
    const prompt = originSettings?.prompt ?? (dom.aiAudioPromptInput.value.trim() ||
      (forcePreview ? (taskLabelOverride?.trim() || (kind === "music" ? "游戏背景音乐试听" : "游戏音效试听")) : ""));
    if (!resume && !prompt) {
      shell.showToast("请先输入音效或音乐提示词");
      return;
    }
    const duration = dom.aiAudioDurationInput;
    const durationSec = originSettings?.durationSec ?? (forcePreview || duration.value === "" ? (kind === "music" ? 10 : 2.5) : duration.valueAsNumber);
    const minDuration = kind === "music" ? 3 : 0.5;
    const maxDuration = kind === "music" ? 180 : 30;
    if (!resume && (!Number.isFinite(durationSec) || durationSec < minDuration || durationSec > maxDuration)) {
      shell.showToast(`时长须为 ${minDuration}–${maxDuration} 秒`);
      return;
    }
    const isCurrent = workshopRequest("audio", projectSessionId);
    let rawOperationId: string;
    try {
      rawOperationId = resume
        ? (opts?.resumeTarget?.operationId ?? dom.aiAudioOperationId.value)
        : forcePreview
          ? await builtinPreviewOperationId(projectSessionId, forcePreview.originExternalOperationId)
          : allocateFreshAudioOperationId(dom.aiAudioOperationId.value);
    } catch {
      if (isCurrent()) shell.showToast("无法创建内置试听任务，请重试。");
      return;
    }
    if (!isCurrent()) return;
    const id = MediaOperationIdSchema.safeParse(rawOperationId);
    if (!id.success) {
      shell.showToast("请输入有效的音频任务 ID");
      return;
    }
    const operationId = id.data;
    const priorTask = readProjectMediaTasks(projectId).find((task) => task.kind === kind && task.operationId === operationId);
    const shouldRecover = resume || (forcePreview && priorTask && priorTask.status !== "failed" && !!recover);
    const regeneration = audioRegenResumes.get(localState);
    if (resume && operationId === regeneration?.operationId && kind === regeneration.kind) {
      await regeneration.resume();
      return;
    }
    const caps = context.settings?.getEffectiveMediaCapabilities();
    const intent: WorkshopResolvedAudioIntent = forcePreview
      ? {
          providerId: PROCEDURAL_PROVIDER_ID,
          model: kind === "music" ? "procedural-bgm" : "procedural-sfx",
          providerName: "内置音频",
          isExternal: false,
          isUnavailable: false,
        }
      : resume
        ? {
            ...(priorTask?.audioSettings?.providerId ? { providerId: priorTask.audioSettings.providerId } : {}),
            ...(priorTask?.audioSettings?.model ? { model: priorTask.audioSettings.model } : {}),
            providerName: priorTask?.providerLabel || "外部音频服务商",
            isExternal: false,
            isUnavailable: false,
          }
        : resolveWorkshopAudioIntent(caps, kind);
    const originExternalProviderName = forcePreview
      ? resolveWorkshopAudioProviderName(forcePreview.originExternalProvider, caps)
      : undefined;
    const taskLabel = resume
      ? (taskLabelOverride || priorTask?.label || (kind === "music" ? "AI 背景音乐" : "AI 音效"))
      : (taskLabelOverride || prompt || (kind === "music" ? "AI 背景音乐" : "AI 音效"));
    const loop = originSettings?.loop ?? dom.aiAudioLoopCheck.checked;
    const audioSettings: AudioGenerationSettings | undefined = shouldRecover
      ? priorTask?.audioSettings
      : {
          prompt,
          durationSec,
          loop,
          ...(intent.providerId ? { providerId: intent.providerId } : {}),
          ...(intent.model ? { model: intent.model } : {}),
        };
    if (!forcePreview) {
      rememberMediaOperationId(projectId, kind, operationId);
      dom.aiAudioOperationId.value = operationId;
    }
    localState.mediaNotices.delete(kind);
    if (!forcePreview) {
      clearAiAudioIntentBanner();
    }
    setAiAudioBusy(true);
    if (!resume) {
      recordMediaTask(projectId, {
        operationId,
        kind,
        label: forcePreview ? `${taskLabel}（内置试听）` : taskLabel,
        status: "pending",
        providerLabel: originExternalProviderName
          ? `内置试听 · 原 ${originExternalProviderName} 任务未完成`
          : intent.providerName,
        ...(audioSettings ? { audioSettings } : {}),
      });
    }
    const capLabel = kind === "music" ? "音乐" : "音效";
    dom.aiAudioStatusHint.textContent = resume
      ? "正在读取任务结果…"
      : forcePreview
        ? `正在生成内置试听${capLabel}。`
        : kind === "music"
          ? "正在生成 AI 背景音乐…"
          : "正在生成 AI 音效…";
    try {
      const session = { projectId, projectSessionId };
      let res: ExtendedAudioOutcome | null = null;
      if (shouldRecover) {
        const recovered = await recover!({ ...session, kind, operationId, waitSeconds: 0 });
        res = (recovered.kind === kind ? recovered.result : null) as ExtendedAudioOutcome | null;
      } else {
        res = (await generate!({
          ...session,
          idempotencyKey: operationId,
          prompt,
          durationSec,
          loop,
          waitSeconds: forcePreview ? 5 : 0,
          ...(intent.providerId ? { providerId: intent.providerId } : {}),
          ...(intent.model ? { model: intent.model } : {}),
          ...(kind === "music" ? { instrumental: loop } : {}),
          ...(forcePreview ? { retainForAdoption: true } : {}),
        })) as ExtendedAudioOutcome | null;
      }
      if (!isCurrent() || !res) return;
      const readyNotice = localState.mediaNotices.get(kind);
      if (res.outcome === "pending" && readyNotice?.operationId === operationId) {
        showPendingMediaStatus(kind, operationId, readyNotice);
        return;
      }
      const resolvedProviderId = res.provider || intent.providerId;
      const resolvedModel = res.model || intent.model;
      const resolvedProviderName = resolveWorkshopAudioProviderName(resolvedProviderId, caps);
      const original: AudioGenerationSettings | undefined = audioSettings
        ? {
            ...audioSettings,
            ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
          }
        : undefined;
      if (res.outcome !== "completed") {
        const noticeCopy = formatWorkshopAudioNoticeCopy({
          kind,
          outcome: res.outcome === "pending" ? "pending" : res.outcome === "unknown_outcome" ? "unknown_outcome" : "failed",
          ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
          providerName: resolvedProviderName,
          ...(res.userNotice ? { userNotice: res.userNotice } : {}),
        });
        recordMediaTask(projectId, {
          operationId,
          kind,
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          providerLabel: resolvedProviderName,
          detail: noticeCopy,
          ...(original ? { audioSettings: original } : {}),
        });
        if (forcePreview) {
          dom.aiAudioStatusHint.textContent = noticeCopy;
          return;
        }
        showPendingMediaStatus(kind, operationId, {
          ...res,
          ...(resolvedProviderId ? { provider: resolvedProviderId } : {}),
          userNotice: noticeCopy,
          canOfferBuiltinPreview: res.canOfferBuiltinPreview ?? (resolvedProviderId !== PROCEDURAL_PROVIDER_ID),
        });
        return;
      }
      if (!forcePreview) {
        clearAiAudioIntentBanner();
      }
      const aiAudioDataUrl = `data:${res.mediaType};base64,${res.bytesBase64}`;
      dom.aiAudioPreviewAudio.src = aiAudioDataUrl;
      dom.aiAudioPreviewAudio.classList.remove("hidden");
      const isBuiltinResult = res.provider === PROCEDURAL_PROVIDER_ID || res.provenance?.actualSource === "built-in";
      const preview = isBuiltinResult && (Boolean(forcePreview) || res.provenance?.state === "fallback_preview");
      const originProvider = res.provenance?.originExternalProvider ?? forcePreview?.originExternalProvider;
      const originOperation = res.provenance?.originExternalOperationId ?? forcePreview?.originExternalOperationId;
      const originProviderName = originExternalProviderName ?? (originProvider ? resolveWorkshopAudioProviderName(originProvider, caps) : undefined);
      const badgeLabel = isBuiltinResult
        ? preview && originProviderName
          ? `内置试听 · 原 ${originProviderName} 任务未完成`
          : "内置音频"
        : `${resolvedProviderName} · 已生成`;
      const budget = res.budget ? ` · ${res.budget.kb.toFixed(1)} KB (${res.budget.budgetStatus})` : "";
      const aiAudioMetaText = `${badgeLabel} · ${sanitizeWorkshopAudioText(res.model)} · ${res.durationSec.toFixed(1)}s${budget}`;
      dom.aiAudioPreviewMeta.textContent = aiAudioMetaText;
      dom.aiAudioPreviewBox.classList.remove("hidden");
      dom.aiAudioStatusHint.textContent = formatWorkshopAudioNoticeCopy({
        kind,
        outcome: "completed",
        providerId: res.provider,
        providerName: resolvedProviderName,
        model: res.model,
        durationSec: res.durationSec,
        ...(originProviderName ? { originExternalProviderName: originProviderName } : {}),
      });
      const provenance: AudioStageProvenance = {
        capability: kind,
        requestedProvider: res.provenance?.requestedProvider ?? intent.providerId ?? res.provider,
        actualProvider: res.provider,
        actualProviderName: resolvedProviderName,
        actualModel: res.model,
        actualSource: isBuiltinResult ? "built-in" : "external",
        state: preview ? "fallback_preview" : "verified",
        ...(res.reasonCode ? { reasonCode: res.reasonCode } : {}),
        badgeLabel,
        ...(originProvider ? { originExternalProvider: originProvider } : {}),
        ...(originProviderName ? { originExternalProviderName: originProviderName } : {}),
        ...(originOperation ? { originExternalOperationId: originOperation } : {}),
      };
      const aiAudioStageItem: AudioStageItem = {
        key: preview ? `mem:ai-audio-preview:${operationId}` : "mem:ai-audio",
        title: (taskLabel.slice(0, 24) || (kind === "music" ? "AI 背景音乐" : "AI 音效")),
        operationId,
        dataUrl: aiAudioDataUrl,
        durationSec: res.durationSec,
        meta: aiAudioMetaText,
        sourceKind: "ai-audio",
        provenance,
      };
      if (original) rememberAudioRegenMeta(localState, operationId, {
        ...original,
        providerId: res.provider,
        model: res.model,
        sourceKind: "ai-audio",
        kind,
      });
      if (preview) localState.builtinAudioPreview = { projectSessionId, item: aiAudioStageItem };
      else localState.aiAudioLastPreview = aiAudioStageItem;
      void callbacks.loadAudioIntoWaveformStage(aiAudioStageItem, { autoPlay: false, fallbackAudioEl: dom.aiAudioPreviewAudio });
      recordMediaTask(projectId, {
        operationId,
        kind,
        label: forcePreview ? `${taskLabel}（内置试听）` : taskLabel,
        status: "ready",
        providerLabel: badgeLabel,
        detail: `${badgeLabel} · ${res.durationSec.toFixed(1)}s`,
        ...(original ? { audioSettings: original } : {}),
      });
    } catch {
      if (isCurrent()) {
        const providerId = priorTask?.audioSettings?.providerId ?? intent.providerId ?? "external-audio";
        const providerName = priorTask?.providerLabel ?? intent.providerName;
        const noticeCopy = formatWorkshopAudioNoticeCopy({
          kind,
          outcome: "failed",
          providerId,
          providerName,
        });
        dom.aiAudioStatusHint.textContent = noticeCopy;
        renderAiAudioIntentBanner({
          kind,
          operationId,
          outcome: "failed",
          providerId,
          providerName,
          message: noticeCopy,
          taskLabel,
          canOfferBuiltinPreview: providerId !== PROCEDURAL_PROVIDER_ID,
        });
        if (!resume || priorTask) {
          recordMediaTask(projectId, {
            operationId,
            kind,
            label: taskLabel,
            status: "failed",
            providerLabel: providerName,
            detail: noticeCopy,
            ...(audioSettings ? { audioSettings } : {}),
          });
        }
      }
    } finally {
      if (isCurrent()) {
        setAiAudioBusy(false);
        renderMediaTaskStrips();
      }
    }
  }

  function isVoxaSelected(): boolean {
    const caps = context.settings.getEffectiveMediaCapabilities();
    const selection = decodeMediaModelRef(localState.ai3dModelOverride);
    const selected = selection ? caps.availableModels.model3d.find(
      (option) => option.providerId === selection.providerId && option.modelId === selection.modelId)
      ?? caps.availableModels.model3d.find((option) => option.providerId === selection.providerId) : undefined;
    const model = selected ?? caps.resolvedDefaults.model3d ?? caps.availableModels.model3d[0];
    return model?.protocol === "voxa-3d-mcp";
  }

  function currentModel3dPromptLimit(): number {
    return isVoxaSelected() ? MAX_VOXA_PROMPT_CHARS : MAX_WORKBENCH_MODEL3D_PROMPT_CHARS;
  }

  function syncAi3dPromptLimit(): boolean {
    syncSessionScoped3dUi();
    autoGrowAi3dTextarea(dom.ai3dPromptInput);
    const isVoxa = isVoxaSelected();
    const imageOnly = isVoxa && Boolean(selectedRefImage);
    const limit = isVoxa ? MAX_VOXA_PROMPT_CHARS : MAX_WORKBENCH_MODEL3D_PROMPT_CHARS;
    const rawPrompt = dom.ai3dPromptInput.value.trim();
    const fullComposedLength = composeAi3dPrompt(rawPrompt, activePresetIds).length;
    const fittedComposedLength = composeAi3dPrompt(rawPrompt, activePresetIds, limit).length;
    const fullExtraChars = fullComposedLength - rawPrompt.length;
    const appliedExtraChars = fittedComposedLength - rawPrompt.length;
    const tooLong = !imageOnly && rawPrompt.length > limit;
    const presetTrimmed = !imageOnly && !tooLong && appliedExtraChars < fullExtraChars;
    const presetHint = presetTrimmed
      ? (appliedExtraChars > 0 ? ` · 预设另占 ${appliedExtraChars} 字（部分预设因上限省略）` : " · 剩余空间不足，已自动省略预设")
      : (fullExtraChars > 0 ? ` · 预设另占 ${fullExtraChars} 字` : "");
    dom.ai3dPromptInput.disabled = imageOnly || localState.ai3dBusy;
    document.getElementById("ai-3d-preset-chips")?.classList.toggle("hidden", imageOnly);
    dom.ai3dPromptLimit.hidden = !(isVoxa || tooLong || presetTrimmed);
    dom.ai3dPromptLimit.textContent = imageOnly
      ? "Voxa 3D 会根据参考图生成模型"
      : `${rawPrompt.length}/${limit}${presetHint}${tooLong ? " · 字数超出上限" : ""}`;
    if (tooLong) dom.ai3dPromptInput.setAttribute("aria-invalid", "true");
    else dom.ai3dPromptInput.removeAttribute("aria-invalid");
    dom.btnAi3dGenerate.disabled = localState.ai3dBusy || tooLong;
    return tooLong;
  }

  function setAi3dBusy(busy: boolean): void {
    syncSessionScoped3dUi();
    localState.ai3dBusy = busy;
    dom.ai3dModelSelect.disabled = busy || dom.ai3dModelSelect.options.length <= 1;
    dom.ai3dOperationId.disabled = busy;
    dom.ai3dProfileSelect.disabled = busy;
    dom.ai3dPolySelect.disabled = busy;
    renderPresetChipsState();
    renderPolyTierState();
    renderReferenceImageUi();
    syncAi3dPromptLimit();
    dom.btnAi3dResume.disabled = busy;
  }

  async function handleAi3d(resume: boolean, taskLabelOverride?: string, opts?: HandleAi3dOptions): Promise<void> {
    syncSessionScoped3dUi();
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || localState.ai3dBusy) return;
    const generate = desktop.generateModel3dAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此 3D 操作");
      return;
    }
    const reference = selectedRefImage;
    const hasRefImage = Boolean(reference);
    const imageOnly = hasRefImage && isVoxaSelected();
    const rawPrompt = imageOnly ? "" : dom.ai3dPromptInput.value.trim();
    if (!resume && !context.settings.getEffectiveMediaCapabilities().model3dAvailable) {
      shell.showToast("请先连接 AI 3D 服务商，或切换到「免费程序化 3D」", 3400);
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "model3d" });
      return;
    }
    if (!resume && !rawPrompt && !hasRefImage) {
      shell.showToast("请先输入 3D 模型描述，或选择一张参考图");
      dom.ai3dPromptInput.focus();
      return;
    }
    if (!resume && syncAi3dPromptLimit()) return;
    const rawOpId = resume ? (opts?.operationId ?? dom.ai3dOperationId.value) : crypto.randomUUID();
    const id = MediaOperationIdSchema.safeParse(rawOpId);
    if (!id.success) {
      shell.showToast("请输入有效的 3D 任务 ID");
      return;
    }
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const isCurrent = workshopRequest("model3d", projectSessionId);
    const operationId = id.data;
    const priorTask = readProjectMediaTasks(projectId).find((task) => task.kind === "model3d" && task.operationId === operationId);
    const panelAssetProfile = dom.ai3dProfileSelect.value as GlbRuntimeProfile;
    const taskLabel = resume
      ? (taskLabelOverride || priorTask?.label || "AI 3D 模型")
      : (taskLabelOverride || rawPrompt || (selectedRefImage ? `参考图 · ${selectedRefImage.label}` : "AI 3D 模型"));
    rememberMediaOperationId(projectId, "model3d", operationId);
    dom.ai3dOperationId.value = operationId;
    localState.mediaNotices.delete("model3d");
    setAi3dBusy(true);
    if (!resume) {
      recordMediaTask(projectId, {
        operationId,
        kind: "model3d",
        label: taskLabel,
        status: "pending",
        assetProfile: panelAssetProfile,
      });
    }
    dom.ai3dStatusHint.textContent = resume
      ? "正在读取 3D 任务结果…"
      : hasRefImage
        ? "正在用参考图生成 3D 模型…"
        : "正在生成 3D 模型…";
    try {
      const session = { projectId, projectSessionId };
      let res: Awaited<ReturnType<NonNullable<typeof generate>>> | null = null;
      let resolvedAssetProfile: GlbRuntimeProfile | undefined = resume
        ? asGlbRuntimeProfile(priorTask?.assetProfile)
        : panelAssetProfile;
      if (resume) {
        // Resume strictly observes/polls by original kind/operationId without sending current UI panel assetProfile.
        const recovered = await recover!({ ...session, kind: "model3d", operationId, waitSeconds: 0 });
        if (!isCurrent()) return;
        if (recovered.kind === "model3d") {
          res = recovered.result;
          resolvedAssetProfile =
            readRecoveredCollectionAssetProfile(recovered) ??
            (res.outcome === "completed" ? asGlbRuntimeProfile(res.readiness?.profile) : undefined) ??
            asGlbRuntimeProfile(priorTask?.assetProfile);
        }
      } else {
        const selected3dRef = localState.ai3dModelOverride
          ? decodeMediaModelRef(localState.ai3dModelOverride)
          : null;
        const generatePayload = buildAi3dGeneratePayload({
          projectId,
          projectSessionId,
          idempotencyKey: operationId,
          rawPrompt,
          activePresets: imageOnly ? [] : activePresetIds,
          maxPromptChars: currentModel3dPromptLimit(),
          referenceImage: reference,
          assetProfile: panelAssetProfile,
          ...(selected3dRef ? { providerId: selected3dRef.providerId, modelId: selected3dRef.modelId } : {}),
          targetPolycount: resolveSelectedTargetPolycount(),
          pbr: dom.ai3dPbrCheck.checked,
          waitSeconds: 0,
        });
        res = await generate!(generatePayload);
      }
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        const progressPct =
          "progressPct" in res && typeof res.progressPct === "number" && Number.isFinite(res.progressPct)
            ? Math.max(0, Math.min(100, Math.round(res.progressPct)))
            : undefined;
        recordMediaTask(projectId, {
          operationId,
          kind: "model3d",
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          detail: mediaOperationStatus(res),
          ...(resolvedAssetProfile ? { assetProfile: resolvedAssetProfile } : {}),
          ...(progressPct !== undefined ? { progressPct } : {}),
        });
        showPendingMediaStatus("model3d", operationId, res);
        return;
      }
      const meta = formatBytes(res.bytes);
      const r = res.readiness;
      if (r) {
        const reasons: Record<(typeof r.issues)[number], string> = {
          "not-self-contained": "依赖外部资源或文件不完整",
          "no-drawable-geometry": "没有可显示的模型结构",
          "triangle-budget": "面数偏高，建议简化后使用",
          "byte-budget": "文件体积偏大",
          "texture-dimension-budget": "贴图尺寸偏大",
          "missing-humanoid-rig": "未检测到可用人体骨骼",
          "missing-independent-wheels": "未检测到独立车轮结构",
          "unverified-compressed-geometry": "包含压缩网格，需要进一步转换",
          "invalid-skinning": "骨骼绑定或权重有误",
          "unsupported-skinning-influences": "请将每个顶点限制为最多四个骨骼权重后重新导出",
        };
        const stats = `${r.actual.triangles.toLocaleString("zh-CN")} 面 · ${formatBytes(r.actual.bytes)}`;
        dom.ai3dStatusHint.textContent = r.status === "source-only"
          ? `已生成 · 仅作源模型（${r.issues.map(issue => reasons[issue] ?? issue).join("、")}） · ${stats}`
          : `模型已生成，可以先预览效果 · ${stats}`;
      } else {
        dom.ai3dStatusHint.textContent = res.readinessUnavailable
          ? `模型已生成（${meta}），暂时无法确认是否适合放进游戏`
          : `模型已生成（${meta}）`;
      }
      const glbDataUrl = `data:model/gltf-binary;base64,${res.glbBase64}`;
      const cleanTaskLabel = formatPlain3dTaskLabel(taskLabel);
      const modelTitle = resume ? (cleanTaskLabel || "新 3D 模型") : (rawPrompt || taskLabel).slice(0, 28);
      localState.ai3dLastPreview = {
        title: modelTitle,
        meta,
        glbDataUrl,
        bytes: res.bytes,
        prompt: cleanTaskLabel || modelTitle,
        operationId,
      };
      recordMediaTask(projectId, {
        operationId,
        kind: "model3d",
        label: taskLabel,
        status: "ready",
        ...(resolvedAssetProfile ? { assetProfile: resolvedAssetProfile } : {}),
      });
      callbacks.loadModelIntoInlineViewport({
        key: "mem:ai3d",
        title: modelTitle,
        glbDataUrl,
        bytes: res.bytes,
        promptHint: cleanTaskLabel || modelTitle,
        operationId,
        metaFallback: meta,
      });
      shell.showToast("新 3D 模型已生成", 3000);
    } catch (err) {
      if (isCurrent()) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const friendlyErr = /no_more_concurrent_tasks|active-task limit/i.test(rawErr)
          ? "当前 3D 生成通道已满（最多同时处理 2 个任务），请稍候重试"
          : rawErr;
        dom.ai3dStatusHint.textContent = `3D 任务未完成：${friendlyErr}`;
        if (!resume || priorTask) {
          recordMediaTask(projectId, {
            operationId,
            kind: "model3d",
            label: taskLabel,
            status: "failed",
            detail: friendlyErr,
            ...(resume ? (priorTask?.assetProfile ? { assetProfile: priorTask.assetProfile } : {}) : { assetProfile: panelAssetProfile }),
          });
        }
      }
    } finally {
      if (isCurrent()) {
        setAi3dBusy(false);
        renderMediaTaskStrips();
      }
    }
  }

  function setBlenderBusy(busy: boolean): void {
    dom.btnBlenderProbe.disabled = busy;
    dom.btnBlenderConvert.disabled = busy;
  }

  async function handleProbeBlender(): Promise<void> {
    if (!desktop.probeBlenderStatus || dom.btnBlenderProbe.disabled) return;
    const isCurrent = workshopRequest("blender", projectState.snapshot?.projectSessionId);
    dom.blenderStatusHint.textContent = "正在检测本机 Blender 4.0+ CLI…";
    setBlenderBusy(true);
    try {
      const status = await desktop.probeBlenderStatus();
      if (!isCurrent()) return;
      dom.blenderStatusHint.textContent = status.found && status.compatible
        ? `已检测到 Blender ${status.version ?? ""}（${status.binaryPath ?? ""}）`
        : `未检测到可用 Blender 4.0+：${status.diagnostic ?? "请安装 Blender 4.0 或更高版本"}`;
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = `检测失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function runVerifiedAssetWrite<T>(
    snap: StudioProjectSnapshot,
    label: string,
    isCurrent: () => boolean,
    run: (req: WorkshopAssetWriteRequest) => Promise<WorkshopAssetWriteResult<T>>,
  ): Promise<{ asset: T; revision: number; syncPending: boolean } | null> {
    if (shell.isAnyWriteRunning()) throw new Error("当前有其他写入任务正在运行，请稍候");
    const turnToken = makeTurnToken("asset");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = label;
    shell.updateStatusChrome();
    try {
      const res = await run({
        projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
        expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion, turnToken,
      });
      if (!isCurrent()) return null;
      const latest = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent()) return null;
      if (!res.committed || !res.revision || !res.assetResult) {
        throw new Error(res.errorMessage ?? "资产变更未通过验证");
      }
      const syncPending = Boolean(res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest));
      if (syncPending) projectState.workspaceSyncPending = true;
      callbacks.resetWorkspaceMedia();
      callbacks.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void callbacks.refreshWorkspaceMediaSection();
      if (!syncPending) await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      return isCurrent() ? { asset: res.assetResult, revision: res.revision.revision, syncPending } : null;
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
    }
  }

  async function handleConvertBlend(): Promise<void> {
    const snap = projectState.snapshot;
    const convert = desktop.convertBlendToGlb;
    if (!snap || !convert || dom.btnBlenderConvert.disabled) return;
    const inputRelPath = dom.blenderInputPath.value.trim();
    const outputRelPath = dom.blenderOutputPath.value.trim();
    if (!inputRelPath || !outputRelPath) {
      shell.showToast("请填写工作区内 .blend 输入路径与 .glb 输出路径");
      return;
    }
    const isCurrent = workshopRequest("blender", snap.projectSessionId);
    setBlenderBusy(true);
    dom.blenderStatusHint.textContent = "正在转换并验证 .glb…";
    try {
      const saved = await runVerifiedAssetWrite(snap, "Blender 转换", isCurrent, (req) =>
        convert({ ...req, inputRelPath, outputRelPath }));
      if (!saved || !isCurrent()) return;
      dom.blenderStatusHint.textContent = `已保存 ${saved.asset.outputPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`;
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = `转换失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function handleRefreshAssetLibrary(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.searchAssetLibrary) return;
    const isCurrent = workshopRequest("librarySearch", snap.projectSessionId);
    dom.libraryResultsList.replaceChildren();
    dom.libraryStatusHint.textContent = "正在检索本地资产库…";
    try {
      const query = dom.librarySearchInput.value.trim();
      const rawKind = dom.libraryKindSelect.value;
      const kind = rawKind === "image" || rawKind === "audio" || rawKind === "model3d" ? rawKind : "all";
      const { items } = await desktop.searchAssetLibrary({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(query ? { query } : {}),
        kind,
        limit: 40,
      });
      if (!isCurrent()) return;
      dom.libraryResultsList.replaceChildren();
      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "agent-muted";
        empty.textContent = "未找到匹配资产。点击「导入到资产库」可跨项目沉淀常用素材。";
        dom.libraryResultsList.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement("div");
          card.className = "media-asset-card";
          const info = document.createElement("div");
          const title = document.createElement("strong");
          title.textContent = item.path;
          const meta = document.createElement("div");
          meta.className = "agent-muted";
          const lic = item.attribution?.license ? ` · ${item.attribution.license}` : "";
          meta.textContent = `${item.source === "library" ? "全局库" : "当前项目"} · ${item.kind} · ${formatBytes(item.bytes)}${lic}`;
          info.append(title, meta);
          const btnUse = document.createElement("button");
          btnUse.type = "button";
          btnUse.className = "outline-btn";
          btnUse.textContent = "导入当前项目";
          btnUse.disabled = item.source === "workspace" || !desktop.useAssetFromLibrary;
          btnUse.addEventListener("click", async () => {
            if (!isCurrent() || btnUse.disabled) return;
            const use = desktop.useAssetFromLibrary;
            const latest = projectState.snapshot;
            if (!use || !latest) return;
            if (shell.isAnyWriteRunning()) {
              shell.showToast("当前有其他写入任务正在运行，请稍候");
              return;
            }
            const isUseCurrent = workshopRequest("libraryUse", snap.projectSessionId);
            const fileName = item.path.split("/").pop() || "imported-asset";
            btnUse.disabled = true;
            try {
              const saved = await runVerifiedAssetWrite(latest, "资产库导入", isUseCurrent, (req) =>
                use({ ...req, assetId: item.id, targetPath: `assets/library/${fileName}` }));
              if (saved && isUseCurrent()) {
                shell.showToast(`已保存 ${saved.asset.targetPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`);
              }
            } catch (err) {
              if (isUseCurrent()) shell.showToast(err instanceof Error ? err.message : String(err));
            } finally {
              if (isCurrent() && isUseCurrent()) btnUse.disabled = false;
            }
          });
          card.append(info, btnUse);
          dom.libraryResultsList.appendChild(card);
        }
      }
      dom.libraryStatusHint.textContent = `共检索到 ${items.length} 项跨项目资产`;
    } catch (err) {
      if (isCurrent()) dom.libraryStatusHint.textContent = `检索失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function handleImportLocalToLibrary(): Promise<void> {
    if (!desktop.pickLocalAssetFile || !desktop.importAssetToUserLibrary) return;
    const isCurrent = workshopRequest("libraryImport", projectState.snapshot?.projectSessionId);
    const picked = await desktop.pickLocalAssetFile();
    if (picked.canceled || !picked.path) return;
    const baseName = picked.path.split(/[\\/]/).pop() || "asset.bin";
    const ext = baseName.split(".").pop()?.toLowerCase() ?? "";
    const folder = ext === "glb" ? "models" : ext === "wav" || ext === "mp3" || ext === "ogg" ? "audio" : "images";
    try {
      const entry = await desktop.importAssetToUserLibrary({
        sourcePath: picked.path,
        targetRelPath: `${folder}/${baseName}`,
        tags: [folder],
        attribution: { license: "Creator Imported (Local)" },
      });
      if (!isCurrent()) return;
      shell.showToast(`已收录到跨项目资产库：${entry.path}`);
      void handleRefreshAssetLibrary();
    } catch (err) {
      if (isCurrent()) shell.showToast(`入库失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    clearSelectedReferenceImage,
    getActivePromptPresets: () => [...activePresetIds],
    getSelectedReferenceImage: () => selectedRefImage,
    getTargetPolycount: resolveSelectedTargetPolycount,
    handleAi3d,
    handleAiAudio,
    handleConvertBlend,
    handleImportLocalToLibrary,
    handleMediaJobReadyNotice,
    handleProbeBlender,
    handleRefreshAssetLibrary,
    readMediaOperationId,
    readVisibleProjectMediaTasks,
    trackedMediaOperations,
    renderMediaTaskStrips,
    setAi3dBusy,
    setBlenderBusy,
    setSelectedReferenceImage,
    setTargetPolycount,
    syncAi3dPromptLimit,
    syncAiAudioKind,
    togglePromptPreset,
  };
}
