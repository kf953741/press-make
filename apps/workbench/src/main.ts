import {
  ART_DIRECTION_PRESETS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  GEMINI_TTS_VOICES,
  OPENAI_SPEECH_VOICES,
  SKILL_SLUG_PATTERN,
  WorkspaceEditConflictSchema,
  classifyAiRequestError,
  scrubCredentialPatterns,
  type AiEngineMode,
  type AiRequestErrorDiagnosis,
  type AiSettings,
  type ArtDirection,
  type ArtDirectionPresetId,
  type AudioPresetId,
  type BuiltinProviderOverride,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ByokThinkingLevel,
  type CapabilityModelOption,
  type CapabilityVoiceOption,
  type ChatHistoryItem,
  type ClaudeCodeDiscoveryStatus,
  type ClaudeCodeEffort,
  type ClaudeCodePermissionMode,
  type CodexDiscoveryStatus,
  type CustomProviderConfig,
  type ExecutionPlanProposal,
  type FailedCandidateBaseline,
  type FailedPlaytestDiagnosis,
  type GeneratedTurnImage,
  type ImageAdapterProtocol,
  type LockedRule,
  type MediaCapabilitiesStatus,
  type MediaDefaults,
  type MediaModelRef,
  type PixelArtCheckReport,
  type PlayableAdMode,
  type Prop3DPresetId,
  type ProviderCapability,
  type ProviderCatalogEntry,
  type RevisionCodeDiff,
  type SpeechAdapterProtocol,
  type StableObjectRef,
  type TurnQuestionnaire,
  type UserPromptImageAttachment,
  type WorkspaceEditConflict,
} from "@pressmake/protocol";
import {
  clientPointToNormalizedStageCoords,
  shouldSubmitComposerKeydown,
  type BridgeMode,
} from "./bridge-client.js";
import { CodeEditorController } from "./code-editor.js";
import { getSelectedObjectAssetSlot, getSelectedObjectTuningKeys, parseZeroKeyTuning, rebaseTuningDraft } from "./creator-flow.js";
import { RevisionEvidenceCache, evidenceFrameLabel, evidenceFrameViewport } from "./evidence.js";
import { GlbTurntableViewer, GlbViewerBudgetError } from "./glb-viewer.js";
import { createGodotStatusRequestGate } from "./godot-status.js";
import { formatRollbackTiming, measureFirstInteractiveMs } from "./rollback-feedback.js";
import { SpriteSheetPlayer } from "./sprite-animator.js";
import { SingleStageController } from "./stage-controller.js";
import { StageClipRecorder } from "./stage-recorder.js";
import {
  PROP_3D_STUDIO_PRESETS,
  SFX_STUDIO_PRESETS,
  applySkillCompletion,
  buildMcpSetupSnippets,
  canWriteSkillDraft,
  createSkillMentionBlurGate,
  filterSkillsForQuery,
  findActiveSkillTrigger,
  formatPlayableAdBudgetBadge,
  isComposerImeActive,
  parseAvoidListInput,
  parseHexPaletteInput,
  refreshArtBibleDraft,
  resolveSkillDraft,
  skillDraftKey,
  validatePlayableCtaUrlInput,
  type ArtBibleDraft,
  type ProjectSkillDraft,
} from "./workshop-helpers.js";
import type {
  ByokModelCatalogItem,
  ByokModelDiscoveryResult,
  ByokPresetDefinition,
  CasStorageUsage,
  DesktopInfo,
  GodotEnvironmentStatus,
  GodotTemplateInstallStatus,
  LanPreviewSessionInfo,
  ManagedProjectSummary,
  PressMakeDesktopBridge,
  PreviewSessionInfo,
  ProjectSkillSummary,
  ProjectedStageObject,
  RevisionDiffSummary,
  RevisionEvidenceResponse,
  StageConsoleEntry,
  StudioEngineCatalogItem,
  StudioProjectSnapshot,
  StudioTemplateCatalogItem,
  TurnExecutionResult,
  WorkbenchTab,
  WorkbenchTheme,
  WorkspaceFileEntry,
  WorkspaceMediaAssetPreview,
} from "./types.js";

type SettingsModalTab = "agent" | "providers" | "godot-4" | "mcp" | "diagnostics";
type LegacySettingsModalTarget = SettingsModalTab | AiEngineMode;
export type ProviderCapabilityFilter = "all" | "llm" | "image" | "video" | "model3d" | "audio";
export type MediaDefaultCapabilityKey = "image" | "video" | "model3d" | "speech" | "sfx" | "music";

export const MAX_COMPOSER_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_DATA_URL_LENGTH = 12 * 1024 * 1024;
export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set<UserPromptImageAttachment["mediaType"]>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export interface TurnTimelineStep {
  id: string;
  kind: "phase" | "thinking" | "tool" | "build" | "playtest" | "repair" | "asset";
  label: string;
  target?: string;
  snippet?: string;
  summary?: string;
  status: "running" | "done" | "error";
  callId?: string;
  durationMs?: number;
  startedAtMs: number;
}

export interface FailureDiagnosisRepairPayload {
  prompt: string;
  resumeFromCandidateSourceRev?: string;
  resumeCandidateBaseline?: FailedCandidateBaseline;
  resumeFailureContext: {
    stage: "validation" | "build" | "playtest";
    summary: string;
    details: string[];
    screenshotDataUrls?: string[];
  };
}

export function validateComposerAttachment(
  input: unknown,
): { ok: true; attachment: UserPromptImageAttachment } | { ok: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "附件格式无效" };
  }
  const obj = input as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id || id.length > 64) {
    return { ok: false, reason: "附件 ID 无效" };
  }
  const mediaType = typeof obj.mediaType === "string" ? obj.mediaType.toLowerCase() : "";
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mediaType as UserPromptImageAttachment["mediaType"])) {
    return { ok: false, reason: "仅支持 PNG、JPEG 或 WebP 格式图片" };
  }
  const dataUrl = typeof obj.dataUrl === "string" ? obj.dataUrl.trim() : "";
  if (dataUrl.length < 20 || dataUrl.length > MAX_ATTACHMENT_DATA_URL_LENGTH) {
    return { ok: false, reason: "图片大小超出限制" };
  }
  const prefixMatch = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!prefixMatch) {
    return { ok: false, reason: "图片必须是有效的 base64 PNG/JPEG/WebP Data URL" };
  }
  if (prefixMatch[1]!.toLowerCase() !== mediaType) {
    return { ok: false, reason: "图片 MIME 类型与 Data URL 不一致" };
  }
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 160) : undefined;
  return {
    ok: true,
    attachment: {
      id,
      ...(name ? { name } : {}),
      mediaType: mediaType as UserPromptImageAttachment["mediaType"],
      dataUrl,
    },
  };
}

export function appendComposerAttachment(
  list: readonly UserPromptImageAttachment[],
  candidate: unknown,
): { ok: true; next: UserPromptImageAttachment[] } | { ok: false; reason: string } {
  if (list.length >= MAX_COMPOSER_ATTACHMENTS) {
    return { ok: false, reason: `最多附带 ${MAX_COMPOSER_ATTACHMENTS} 张参考图片` };
  }
  const validated = validateComposerAttachment(candidate);
  if (!validated.ok) return validated;
  return { ok: true, next: [...list, validated.attachment] };
}

const MAX_RESUME_SUMMARY_CHARS = 2000;
const MAX_RESUME_DETAIL_ITEMS = 24;
const MAX_RESUME_DETAIL_CHARS = 1000;
const MAX_RESUME_SCREENSHOTS = 4;
const MAX_RESUME_SCREENSHOT_CHARS = 4 * 1024 * 1024;
const MAX_AGENT_PROMPT_CHARS = 12_000;

function truncateBoundedText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildFailureDiagnosisRepairPayload(
  diagnosis: FailedPlaytestDiagnosis,
  resumeCandidate = true,
  originalIntent?: string,
): FailureDiagnosisRepairPayload {
  const details = Array.from(
    new Set(
      [
        ...diagnosis.itemsZh,
        ...diagnosis.rawReasons,
        ...diagnosis.pageErrors,
        ...diagnosis.consoleErrors,
      ]
        .map((line) => truncateBoundedText(line, MAX_RESUME_DETAIL_CHARS))
        .filter(Boolean),
    ),
  ).slice(0, MAX_RESUME_DETAIL_ITEMS);

  const screenshotDataUrls = diagnosis.frames
    .map((f) => f.dataUrl.trim())
    .filter((u) => /^data:image\//i.test(u) && u.length <= MAX_RESUME_SCREENSHOT_CHARS)
    .slice(0, MAX_RESUME_SCREENSHOTS);

  const summary =
    truncateBoundedText(
      diagnosis.summaryZh || diagnosis.headlineZh || "候选版本未通过验收",
      MAX_RESUME_SUMMARY_CHARS,
    ) || "候选版本未通过验收";

  const issueBrief = diagnosis.itemsZh.slice(0, 4).join("；") || summary;
  const stageLabel =
    diagnosis.stage === "build"
      ? "构建编译"
      : diagnosis.stage === "validation"
        ? "静态校验"
        : "自动试玩验收";
  const candidateSourceRev = resumeCandidate && diagnosis.baseline &&
      /^[0-9a-f]{64}$/i.test(diagnosis.candidateSourceRev ?? "")
    ? diagnosis.candidateSourceRev
    : undefined;
  const prompt = truncateBoundedText(
    [
      candidateSourceRev
        ? `请基于上一轮未通过${stageLabel}的候选代码继续定向续修，只修复以下问题并确保桌面端与移动端试玩全部通过：`
        : `请基于当前项目代码处理以下${stageLabel}问题，保留当前版本中与这些问题无关的改动，并验证桌面端与移动端试玩：`,
      ...(!candidateSourceRev && originalIntent ? [`原始需求：${truncateBoundedText(originalIntent, 6000)}`] : []),
      `${diagnosis.headlineZh}：${issueBrief}`,
    ].join("\n"),
    MAX_AGENT_PROMPT_CHARS,
  );

  return {
    prompt,
    ...(candidateSourceRev && diagnosis.baseline
      ? { resumeFromCandidateSourceRev: candidateSourceRev, resumeCandidateBaseline: diagnosis.baseline }
      : {}),
    resumeFailureContext: {
      stage: diagnosis.stage,
      summary,
      details,
      ...(screenshotDataUrls.length > 0 ? { screenshotDataUrls } : {}),
    },
  };
}

export function buildRuntimeConsoleRepairPrompt(
  entries: readonly StageConsoleEntry[],
): string | null {
  const errs = entries.filter((e) => e.level === "error");
  const target = errs.length > 0 ? errs : entries.filter((e) => e.level === "warn");
  if (target.length === 0) return null;

  const seen = new Set<string>();
  const uniqueBlocks: string[] = [];
  for (const item of target) {
    const loc = item.filename
      ? `${item.filename}${item.lineno !== undefined ? `:${item.lineno}` : ""}${item.colno !== undefined ? `:${item.colno}` : ""}`
      : "";
    const sig = `${item.level}|${item.source}|${item.message}|${loc}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    const lines = [`[${item.level.toUpperCase()} · ${item.source}] ${item.message}${loc ? ` (${loc})` : ""}`];
    if (item.stack) {
      lines.push(item.stack.split("\n").slice(0, 8).join("\n"));
    }
    uniqueBlocks.push(lines.join("\n"));
    if (uniqueBlocks.length >= 6) break;
  }

  return truncateBoundedText(
    [
      "游戏在试玩舞台运行期间触发了以下实时控制台报错，请定位根因并彻底修复，保持现有玩法不变且通过桌面端与移动端自动试玩检查：",
      ...uniqueBlocks,
    ].join("\n\n"),
    MAX_AGENT_PROMPT_CHARS,
  );
}

export function formatQrSvgDataUrl(qrSvg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`;
}

export function resolveByokProfileForPreset(
  settings: AiSettings,
  presets: readonly ByokPresetDefinition[],
  presetId: ByokPresetId,
  drafts?: Readonly<Record<string, ByokProviderProfile>>,
): {
  modelId: string;
  baseUrl: string;
  apiProtocol: ByokApiProtocol | "";
  thinkingLevel: ByokThinkingLevel | "";
} {
  const preset = presets.find((p) => p.id === presetId);
  const draft = drafts && Object.hasOwn(drafts, presetId) ? drafts[presetId] : undefined;
  const savedProfile =
    settings.byok.providerProfiles && Object.hasOwn(settings.byok.providerProfiles, presetId)
      ? settings.byok.providerProfiles[presetId]
      : undefined;
  const isCurrentActive =
    settings.byok.presetId === presetId &&
    (!settings.byok.providerId || settings.byok.providerId === (preset?.providerId ?? presetId));

  const modelId =
    draft?.modelId ||
    savedProfile?.modelId ||
    (isCurrentActive ? settings.byok.modelId : "") ||
    preset?.defaultModelId ||
    "gpt-4.1";

  const baseUrl =
    draft?.baseUrl ??
    savedProfile?.baseUrl ??
    (isCurrentActive ? settings.byok.baseUrl ?? "" : "");

  const apiProtocol =
    draft?.apiProtocol ??
    savedProfile?.apiProtocol ??
    (isCurrentActive ? settings.byok.apiProtocol ?? "" : "");

  const thinkingLevel =
    draft?.thinkingLevel ??
    savedProfile?.thinkingLevel ??
    (isCurrentActive ? settings.byok.thinkingLevel ?? "" : "");

  return { modelId, baseUrl, apiProtocol, thinkingLevel };
}

export function resolveByokProfileStorageKey(byok: AiSettings["byok"]): string {
  return byok.providerId || byok.presetId;
}

export function isAiReadyForSettings(
  settings: AiSettings,
  configuredProviders: readonly string[],
): boolean {
  if (settings.activeEngine === "codex-cli") {
    return Boolean(settings.codex.enabled);
  }
  if (settings.activeEngine === "claude-code") {
    return Boolean(settings.claudeCode?.enabled);
  }
  const activeProviderId = settings.byok.providerId;
  const custom = (settings.customProviders ?? []).find((c) => c.id === activeProviderId);
  if (custom) {
    return (
      custom.enabled !== false &&
      custom.capabilities.includes("llm") &&
      (configuredProviders.includes(custom.id) || isLoopbackBaseUrl(custom.baseUrl))
    );
  }
  if (settings.providers?.[activeProviderId]?.enabled === false) {
    return false;
  }
  return configuredProviders.includes(activeProviderId);
}

export const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "openai",
  "google",
  "anthropic",
  "deepseek",
  "openrouter",
  "custom-openai",
  "codex-cli",
  "claude-code",
  "pressmake-procedural",
] as const;

export const PROVIDER_CAPABILITY_LABELS: Record<ProviderCapability, string> = {
  llm: "语言",
  image: "图片",
  video: "视频",
  model3d: "3D",
  speech: "配音",
  sfx: "音效",
  music: "音乐",
};

const AUDIO_CAPABILITIES = new Set<ProviderCapability>(["speech", "sfx", "music"]);
const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;

export function isLoopbackBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function slugifyProviderId(displayName: string): string {
  const normalized = displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  let slug = normalized.replace(/^[^a-z0-9]+/, "").slice(0, 48);
  if (slug.length < 2) {
    slug = slug.length === 1 ? `${slug}-api` : "custom-provider";
  }
  return slug;
}

export function parseModelIdList(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n,，;；]+/)) {
    const item = part.trim().slice(0, 160);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length >= 32) break;
  }
  return result;
}

export interface CustomProviderFormDraft {
  id: string;
  displayName: string;
  description?: string;
  enabled?: boolean;
  baseUrl: string;
  capabilities: readonly ProviderCapability[];
  llmProtocol?: ByokApiProtocol;
  imageProtocol?: ImageAdapterProtocol;
  speechProtocol?: SpeechAdapterProtocol;
  llmModelsRaw?: string;
  imageModelsRaw?: string;
  speechModelsRaw?: string;
  defaultSpeechVoice?: string;
}

export function validateCustomProviderDraft(
  draft: CustomProviderFormDraft,
  existingProviderIds: readonly string[],
  editingId?: string,
): { ok: true; config: CustomProviderConfig } | { ok: false; error: string } {
  const displayName = draft.displayName.trim();
  if (!displayName || displayName.length > 80) {
    return { ok: false, error: "请填写 1~80 字的服务商名称" };
  }
  const id = (draft.id.trim() || slugifyProviderId(displayName)).toLowerCase();
  if (!CUSTOM_PROVIDER_ID_RE.test(id)) {
    return { ok: false, error: "服务商 ID 需为 2~48 位小写字母、数字或 ._-，且以字母或数字开头" };
  }
  const normalizedEditing = editingId?.toLowerCase();
  if (id !== normalizedEditing) {
    if (BUILTIN_PROVIDER_IDS.includes(id)) {
      return { ok: false, error: `服务商 ID「${id}」与内置服务商重名，请更换其他 ID` };
    }
    if (existingProviderIds.some((existing) => existing.toLowerCase() === id)) {
      return { ok: false, error: `服务商 ID「${id}」已存在，请使用唯一 ID` };
    }
  }
  const baseUrl = draft.baseUrl.trim();
  if (!/^https?:\/\/\S+/i.test(baseUrl) || baseUrl.length > 512) {
    return { ok: false, error: "Base URL 必须以 http:// 或 https:// 开头" };
  }
  try {
    new URL(baseUrl);
  } catch {
    return { ok: false, error: "Base URL 格式无效，请填写完整地址（例如 https://api.example.com/v1）" };
  }
  const capabilities = Array.from(new Set(draft.capabilities));
  if (capabilities.length === 0) {
    return { ok: false, error: "请至少选择一项支持的能力（语言 / 图片 / 配音）" };
  }
  const llmModels = parseModelIdList(draft.llmModelsRaw ?? "");
  const imageModels = parseModelIdList(draft.imageModelsRaw ?? "");
  const speechModels = parseModelIdList(draft.speechModelsRaw ?? "");
  const defaultSpeechVoice = draft.defaultSpeechVoice?.trim().slice(0, 64) || undefined;
  const description = draft.description?.trim().slice(0, 200) || undefined;

  const config: CustomProviderConfig = {
    id,
    displayName,
    ...(description ? { description } : {}),
    enabled: draft.enabled ?? true,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    capabilities,
    llmProtocol: draft.llmProtocol ?? "openai-completions",
    ...(capabilities.includes("image")
      ? { imageProtocol: draft.imageProtocol ?? "openai-images" }
      : {}),
    ...(capabilities.includes("speech")
      ? { speechProtocol: draft.speechProtocol ?? "openai-speech" }
      : {}),
    llmModels: capabilities.includes("llm") ? llmModels : [],
    imageModels: capabilities.includes("image") ? imageModels : [],
    speechModels: capabilities.includes("speech") ? speechModels : [],
    ...(capabilities.includes("speech") && defaultSpeechVoice ? { defaultSpeechVoice } : {}),
  };
  return { ok: true, config };
}

export function matchesProviderCapabilityFilter(
  provider: ProviderCatalogEntry,
  filter: ProviderCapabilityFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "audio") {
    return provider.capabilities.some((cap) => AUDIO_CAPABILITIES.has(cap));
  }
  return provider.capabilities.includes(filter);
}

export function filterProvidersCatalog(
  providers: readonly ProviderCatalogEntry[],
  opts: { filter: ProviderCapabilityFilter; query?: string },
): { connected: ProviderCatalogEntry[]; available: ProviderCatalogEntry[] } {
  const q = (opts.query ?? "").trim().toLowerCase();
  const connected: ProviderCatalogEntry[] = [];
  const available: ProviderCatalogEntry[] = [];
  for (const p of providers) {
    if (!matchesProviderCapabilityFilter(p, opts.filter)) continue;
    if (q) {
      const capText = p.capabilities.map((c) => PROVIDER_CAPABILITY_LABELS[c] ?? c).join(" ");
      const haystack = [
        p.id,
        p.displayName,
        p.description,
        p.statusHint ?? "",
        capText,
        ...p.llmModels,
        ...p.imageModels,
        ...p.speechModels,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) continue;
    }
    if (p.connected) connected.push(p);
    else available.push(p);
  }
  return { connected, available };
}

export function encodeMediaModelRef(ref: MediaModelRef | null | undefined): string {
  if (!ref?.providerId || !ref?.modelId) return "";
  return `${ref.providerId}::${ref.modelId}`;
}

export function decodeMediaModelRef(raw: string): MediaModelRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const idx = trimmed.indexOf("::");
  if (idx <= 0 || idx >= trimmed.length - 2) return null;
  const providerId = trimmed.slice(0, idx).trim();
  const modelId = trimmed.slice(idx + 2).trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function applyMediaDefaultChange(
  settings: AiSettings,
  capability: MediaDefaultCapabilityKey,
  ref: MediaModelRef | null,
): AiSettings {
  const prevDefaults: MediaDefaults = { ...(settings.mediaDefaults ?? {}) };
  prevDefaults[capability] = ref;
  return {
    ...settings,
    mediaDefaults: prevDefaults,
  };
}

export function removeCustomProviderFromSettings(
  settings: AiSettings,
  providerId: string,
): AiSettings {
  const nextCustom = (settings.customProviders ?? []).filter((c) => c.id !== providerId);
  const prevDefaults = settings.mediaDefaults;
  let nextDefaults: MediaDefaults | undefined = prevDefaults ? { ...prevDefaults } : undefined;
  if (nextDefaults) {
    const keys: readonly MediaDefaultCapabilityKey[] = [
      "image",
      "video",
      "model3d",
      "speech",
      "sfx",
      "music",
    ];
    for (const k of keys) {
      if (nextDefaults[k]?.providerId === providerId) {
        nextDefaults[k] = null;
      }
    }
  }
  let nextByok = settings.byok;
  if (settings.byok.providerId === providerId) {
    const nextProfiles = { ...(settings.byok.providerProfiles ?? {}) };
    delete nextProfiles[providerId];
    nextByok = {
      presetId: "openai",
      providerId: "openai",
      modelId: nextProfiles.openai?.modelId ?? "gpt-4.1",
      providerProfiles: nextProfiles,
    };
  }
  return {
    ...settings,
    byok: nextByok,
    customProviders: nextCustom,
    ...(nextDefaults ? { mediaDefaults: nextDefaults } : {}),
  };
}

export function resolveEffectiveImageModel(
  caps: MediaCapabilitiesStatus | null,
  overrideValue: string,
): CapabilityModelOption | null {
  if (!caps) return null;
  const list = caps.availableModels.image;
  const ref = decodeMediaModelRef(overrideValue);
  if (ref) {
    const matched = list.find((m) => m.providerId === ref.providerId && m.modelId === ref.modelId);
    if (matched) return matched;
  }
  return caps.resolvedDefaults.image ?? list[0] ?? null;
}

export function resolveEffectiveSpeechModel(
  caps: MediaCapabilitiesStatus | null,
  overrideValue: string,
): CapabilityModelOption | null {
  if (!caps) return null;
  const list = caps.availableModels.speech;
  const ref = decodeMediaModelRef(overrideValue);
  if (ref) {
    const matched = list.find((m) => m.providerId === ref.providerId && m.modelId === ref.modelId);
    if (matched) return matched;
  }
  return caps.resolvedDefaults.speech ?? list[0] ?? null;
}

export function resolveSpeechVoiceOptions(model: CapabilityModelOption | null): {
  voices: readonly CapabilityVoiceOption[];
  supportsFreeform: boolean;
  defaultVoice: string;
} {
  if (!model) {
    return { voices: [], supportsFreeform: true, defaultVoice: "" };
  }
  let voices: readonly CapabilityVoiceOption[] = model.voices ?? [];
  if (voices.length === 0) {
    if (model.protocol === "gemini-tts") {
      voices = GEMINI_TTS_VOICES;
    } else if (model.protocol === "openai-speech" && model.providerId === "openai") {
      voices = OPENAI_SPEECH_VOICES;
    }
  }
  const supportsFreeform = Boolean(model.supportsFreeformVoice) || voices.length === 0 || model.protocol === "openai-speech";
  const defaultVoice =
    voices[0]?.id ?? (model.protocol === "gemini-tts" ? "Sadaltager" : "coral");
  return { voices, supportsFreeform, defaultVoice };
}

export const CUSTOM_SPEECH_VOICE_SENTINEL = "__custom__";

export function resolveTtsVoiceUiSelection(opts: {
  prevVoice: string;
  configuredDefaultVoice: string;
  voiceSpec: {
    voices: readonly CapabilityVoiceOption[];
    supportsFreeform: boolean;
    defaultVoice: string;
  };
}): {
  selectValue: string;
  useCustomInput: boolean;
  customInputValue?: string;
} {
  const { prevVoice, configuredDefaultVoice, voiceSpec } = opts;
  const trimmedConfigured = configuredDefaultVoice.trim();
  if (voiceSpec.voices.length === 0) {
    return {
      selectValue: "",
      useCustomInput: true,
      ...(trimmedConfigured ? { customInputValue: trimmedConfigured } : {}),
    };
  }
  if (prevVoice === CUSTOM_SPEECH_VOICE_SENTINEL && voiceSpec.supportsFreeform) {
    return { selectValue: CUSTOM_SPEECH_VOICE_SENTINEL, useCustomInput: true };
  }
  if (prevVoice && voiceSpec.voices.some((v) => v.id === prevVoice)) {
    return { selectValue: prevVoice, useCustomInput: false };
  }
  if (trimmedConfigured && voiceSpec.voices.some((v) => v.id === trimmedConfigured)) {
    return { selectValue: trimmedConfigured, useCustomInput: false };
  }
  if (trimmedConfigured && voiceSpec.supportsFreeform) {
    return {
      selectValue: CUSTOM_SPEECH_VOICE_SENTINEL,
      useCustomInput: true,
      customInputValue: trimmedConfigured,
    };
  }
  return { selectValue: voiceSpec.voices[0]!.id, useCustomInput: false };
}

function getDefaultCustomImageModels(proto: ImageAdapterProtocol): string[] {
  if (proto === "gemini-image") return ["gemini-2.5-flash-image"];
  if (proto === "openai-images") return ["gpt-image-1"];
  return ["default-image"];
}

function getDefaultCustomSpeechModels(proto: SpeechAdapterProtocol): string[] {
  if (proto === "gemini-tts") return ["gemini-3.1-flash-tts-preview"];
  return ["tts-1"];
}

interface BuiltinFallbackProviderSpec {
  id: string;
  displayName: string;
  description: string;
  kind: ProviderCatalogEntry["kind"];
  requiresSecret: boolean;
  capabilities: ProviderCapability[];
  baseUrl?: string;
  llmProtocol?: ByokApiProtocol;
  imageProtocol?: ImageAdapterProtocol;
  speechProtocol?: SpeechAdapterProtocol;
  llmModels: string[];
  imageModels: string[];
  speechModels: string[];
  defaultSpeechVoice?: string;
}

const FALLBACK_BUILTIN_PROVIDERS: readonly BuiltinFallbackProviderSpec[] = [
  {
    id: "openai",
    displayName: "OpenAI",
    description: "GPT 对话、GPT Image 生图与 OpenAI 语音合成",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm", "image", "speech"],
    baseUrl: "https://api.openai.com/v1",
    llmProtocol: "openai-responses",
    imageProtocol: "openai-images",
    speechProtocol: "openai-speech",
    llmModels: ["gpt-4.1", "gpt-4.1-mini", "o3"],
    imageModels: ["gpt-image-1", "gpt-image-1-mini", "dall-e-3"],
    speechModels: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
    defaultSpeechVoice: "coral",
  },
  {
    id: "google",
    displayName: "Google Gemini",
    description: "Gemini 对话、原生生图与多音色配音",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm", "image", "speech"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    llmProtocol: "google-generative-ai",
    imageProtocol: "gemini-image",
    speechProtocol: "gemini-tts",
    llmModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    imageModels: ["gemini-2.5-flash-image", "gemini-3.1-flash-image-preview"],
    speechModels: ["gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"],
    defaultSpeechVoice: "Sadaltager",
  },
  {
    id: "anthropic",
    displayName: "Anthropic (Claude)",
    description: "Claude 系列编程与游戏创作模型",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm"],
    baseUrl: "https://api.anthropic.com",
    llmProtocol: "anthropic-messages",
    llmModels: ["claude-sonnet-4-6", "claude-opus-4-6"],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    description: "高性价比代码与逻辑推理模型",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm"],
    baseUrl: "https://api.deepseek.com",
    llmProtocol: "openai-completions",
    llmModels: ["deepseek-chat", "deepseek-reasoner"],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    description: "统一聚合路由，支持多家对话与生图模型",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm", "image"],
    baseUrl: "https://openrouter.ai/api/v1",
    llmProtocol: "openai-completions",
    imageProtocol: "openrouter-chat-image",
    llmModels: ["anthropic/claude-sonnet-4", "google/gemini-2.5-pro"],
    imageModels: ["google/gemini-2.5-flash-image-preview", "openai/gpt-5-image-mini"],
    speechModels: [],
  },
  {
    id: "codex-cli",
    displayName: "Codex CLI",
    description: "复用本机已登录的 Codex CLI，免 API Key",
    kind: "local-cli",
    requiresSecret: false,
    capabilities: ["llm", "image"],
    imageProtocol: "codex-cli",
    llmModels: [],
    imageModels: ["codex-image"],
    speechModels: [],
  },
  {
    id: "claude-code",
    displayName: "Claude Code CLI",
    description: "复用本机已登录的 Claude Code CLI，免 API Key",
    kind: "local-cli",
    requiresSecret: false,
    capabilities: ["llm"],
    llmModels: [],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "pressmake-procedural",
    displayName: "内置程序化音频",
    description: "离线零依赖实时合成游戏音效（SFX）与背景音乐（BGM）",
    kind: "local-builtin",
    requiresSecret: false,
    capabilities: ["sfx", "music"],
    llmModels: [],
    imageModels: [],
    speechModels: [],
  },
];

export function buildFallbackMediaCapabilities(
  settings: AiSettings,
  configuredProviders: readonly string[],
  codexStatus?: CodexDiscoveryStatus | null,
  claudeStatus?: ClaudeCodeDiscoveryStatus | null,
): MediaCapabilitiesStatus {
  const configuredSet = new Set(configuredProviders);
  const providers: ProviderCatalogEntry[] = [];
  const availableImage: CapabilityModelOption[] = [];
  const availableSpeech: CapabilityModelOption[] = [];
  const availableSfx: CapabilityModelOption[] = [];
  const availableMusic: CapabilityModelOption[] = [];

  for (const def of FALLBACK_BUILTIN_PROVIDERS) {
    const override = settings.providers?.[def.id];
    const hasSecret = configuredSet.has(def.id);
    let connected = false;
    let enabled = override?.enabled ?? true;
    let statusHint: string | undefined;

    if (def.kind === "byok-cloud") {
      connected = hasSecret;
      statusHint = hasSecret ? "已存 Key" : "未配置 Key";
    } else if (def.id === "codex-cli") {
      const cliReady = Boolean(codexStatus?.found && codexStatus.compatible && codexStatus.signedIn);
      enabled = Boolean(settings.codex.enabled);
      connected = enabled || cliReady;
      statusHint = cliReady
        ? `本机已就绪${codexStatus?.version ? ` (${codexStatus.version})` : ""}`
        : enabled
          ? "已启用"
          : "本机 CLI 未就绪";
    } else if (def.id === "claude-code") {
      const cliReady = Boolean(claudeStatus?.found && claudeStatus.compatible && claudeStatus.signedIn);
      enabled = Boolean(settings.claudeCode?.enabled);
      connected = enabled || cliReady;
      statusHint = cliReady
        ? `本机已就绪${claudeStatus?.version ? ` (${claudeStatus.version})` : ""}`
        : enabled
          ? "已启用"
          : "本机 CLI 未就绪";
    } else if (def.kind === "local-builtin") {
      connected = true;
      enabled = override?.enabled ?? true;
      statusHint = "内置离线可用";
    }

    const imageModels =
      override?.imageModels && override.imageModels.length > 0 ? override.imageModels : def.imageModels;
    const speechModels =
      override?.speechModels && override.speechModels.length > 0 ? override.speechModels : def.speechModels;
    const baseUrl = override?.baseUrl?.trim() || def.baseUrl;
    const defaultSpeechVoice = override?.defaultSpeechVoice?.trim() || def.defaultSpeechVoice;

    providers.push({
      id: def.id,
      displayName: def.displayName,
      description: def.description,
      kind: def.kind,
      builtIn: true,
      connected,
      enabled,
      hasSecret,
      requiresSecret: def.requiresSecret,
      capabilities: [...def.capabilities],
      ...(baseUrl ? { baseUrl } : {}),
      ...(def.llmProtocol ? { llmProtocol: def.llmProtocol } : {}),
      ...(def.imageProtocol ? { imageProtocol: def.imageProtocol } : {}),
      ...(def.speechProtocol ? { speechProtocol: def.speechProtocol } : {}),
      llmModels: [...def.llmModels],
      imageModels: [...imageModels],
      speechModels: [...speechModels],
      ...(defaultSpeechVoice ? { defaultSpeechVoice } : {}),
      ...(statusHint ? { statusHint } : {}),
    });

    const codexImageAllowed = def.id !== "codex-cli" || Boolean(settings.codex.imageGenerationEnabled);
    if (connected && enabled && def.imageProtocol && codexImageAllowed) {
      for (const modelId of imageModels) {
        availableImage.push({
          providerId: def.id,
          providerName: def.displayName,
          modelId,
          displayName: modelId === "codex-image" ? "Codex 原生生图" : modelId,
          capability: "image",
          protocol: def.imageProtocol,
        });
      }
    }
    if (connected && enabled && def.speechProtocol) {
      const voices =
        def.speechProtocol === "gemini-tts"
          ? [...GEMINI_TTS_VOICES]
          : [...OPENAI_SPEECH_VOICES];
      for (const modelId of speechModels) {
        availableSpeech.push({
          providerId: def.id,
          providerName: def.displayName,
          modelId,
          displayName: modelId,
          capability: "speech",
          protocol: def.speechProtocol,
          voices,
          supportsFreeformVoice: def.speechProtocol === "openai-speech",
        });
      }
    }
    if (def.id === "pressmake-procedural" && enabled) {
      availableSfx.push({
        providerId: def.id,
        providerName: def.displayName,
        modelId: "procedural-sfx",
        displayName: "内置程序化音效",
        capability: "sfx",
        protocol: "procedural-audio",
      });
      availableMusic.push({
        providerId: def.id,
        providerName: def.displayName,
        modelId: "procedural-bgm",
        displayName: "内置程序化音乐",
        capability: "music",
        protocol: "procedural-audio",
      });
    }
  }

  for (const custom of settings.customProviders ?? []) {
    const hasSecret = configuredSet.has(custom.id);
    const keylessLoopback = isLoopbackBaseUrl(custom.baseUrl);
    const connected = hasSecret || keylessLoopback;
    const enabled = custom.enabled !== false;
    providers.push({
      id: custom.id,
      displayName: custom.displayName,
      description: custom.description?.trim() || custom.baseUrl,
      kind: "custom",
      builtIn: false,
      connected,
      enabled,
      hasSecret,
      requiresSecret: !keylessLoopback,
      capabilities: [...custom.capabilities],
      baseUrl: custom.baseUrl,
      llmProtocol: custom.llmProtocol,
      ...(custom.imageProtocol ? { imageProtocol: custom.imageProtocol } : {}),
      ...(custom.speechProtocol ? { speechProtocol: custom.speechProtocol } : {}),
      llmModels: [...(custom.llmModels ?? [])],
      imageModels: [...(custom.imageModels ?? [])],
      speechModels: [...(custom.speechModels ?? [])],
      ...(custom.defaultSpeechVoice ? { defaultSpeechVoice: custom.defaultSpeechVoice } : {}),
      statusHint: hasSecret ? "已存 Key" : keylessLoopback ? "本机免 Key" : "未配置 Key",
    });

    if (connected && enabled && custom.capabilities.includes("image")) {
      const proto = custom.imageProtocol ?? "openai-images";
      const imgs =
        custom.imageModels.length > 0
          ? custom.imageModels
          : getDefaultCustomImageModels(proto);
      for (const modelId of imgs) {
        availableImage.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "image",
          protocol: proto,
        });
      }
    }
    if (connected && enabled && custom.capabilities.includes("speech")) {
      const proto = custom.speechProtocol ?? "openai-speech";
      const speeches =
        custom.speechModels.length > 0
          ? custom.speechModels
          : getDefaultCustomSpeechModels(proto);
      const voices = proto === "gemini-tts" ? [...GEMINI_TTS_VOICES] : [...OPENAI_SPEECH_VOICES];
      for (const modelId of speeches) {
        availableSpeech.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "speech",
          protocol: proto,
          voices,
          supportsFreeformVoice: true,
        });
      }
    }
  }

  const pickDefault = (
    list: readonly CapabilityModelOption[],
    configured: MediaModelRef | null | undefined,
  ): CapabilityModelOption | null => {
    if (configured) {
      const found = list.find(
        (m) => m.providerId === configured.providerId && m.modelId === configured.modelId,
      );
      if (found) return found;
    }
    return list[0] ?? null;
  };

  const defaults = settings.mediaDefaults ?? {};
  const resolvedImage = pickDefault(availableImage, defaults.image);
  const resolvedSpeech = pickDefault(availableSpeech, defaults.speech);
  const resolvedSfx = pickDefault(availableSfx, defaults.sfx);
  const resolvedMusic = pickDefault(availableMusic, defaults.music);

  return {
    providers,
    availableModels: {
      image: availableImage,
      video: [],
      model3d: [],
      speech: availableSpeech,
      sfx: availableSfx,
      music: availableMusic,
    },
    resolvedDefaults: {
      image: resolvedImage,
      video: null,
      model3d: null,
      speech: resolvedSpeech,
      sfx: resolvedSfx,
      music: resolvedMusic,
    },
    configuredDefaults: defaults,
    imageAvailable: availableImage.length > 0,
    speechAvailable: availableSpeech.length > 0,
    sfxAvailable: availableSfx.length > 0,
    musicAvailable: availableMusic.length > 0,
    videoAvailable: false,
    model3dAvailable: false,
  };
}

const desktop: PressMakeDesktopBridge =
  typeof window !== "undefined"
    ? window.pressmakeDesktop
    : (undefined as unknown as PressMakeDesktopBridge);
const stage = new SingleStageController();
const requestGodotStatus = createGodotStatusRequestGate();
let codeEditor: CodeEditorController | null = null;

interface StreamNote {
  id: string;
  role: "user" | "agent" | "divider";
  text: string;
  subtext?: string;
  aiRevision?: number;
  images?: GeneratedTurnImage[];
  userAttachments?: UserPromptImageAttachment[];
  plan?: ExecutionPlanProposal;
  questionnaire?: TurnQuestionnaire;
  planPrompt?: string;
  planSelectedObject?: StableObjectRef;
  planUserAttachments?: UserPromptImageAttachment[];
  failedDiagnosis?: FailedPlaytestDiagnosis;
  failedIntent?: string;
  aiErrorDiagnosis?: AiRequestErrorDiagnosis;
  retryAction?: () => void;
  timeline?: TurnTimelineStep[];
  timelineDurationSec?: number;
  timelineStatus?: "done" | "error" | "cancelled";
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}

interface DeferredAbCommit {
  reqSeq: number;
  revA: number;
  revB: number;
  side: "A" | "B";
  seed: number;
  sceneId: string;
  displayedConfigValues: Record<string, number | boolean>;
}

interface PreviewMountOptions {
  projectSessionId?: string;
  revision?: number;
  seed?: number;
  sceneId?: string;
  captureFreeze?: boolean;
  abCommit?: DeferredAbCommit;
}

interface DeferredMountRequest extends PreviewMountOptions {
  requestSeq: number;
  projectSessionId: string;
  preview?: PreviewSessionInfo;
}

interface CodeDraft {
  projectSessionId: string;
  revision: number | null;
  casVersion: number;
  originalContent: string;
  originalSha256: string;
  content: string;
  diskChanged: boolean;
}

interface SlotImageDraft {
  prompt: string;
  useReference: boolean;
  model: string;
  candidate?: { id: string; dataUrl: string; casVersion: number };
}

const DEFAULT_AI_SETTINGS: AiSettings = {
  activeEngine: "pi-byok",
  byok: {
    presetId: "openai",
    providerId: "openai",
    modelId: "gpt-4.1",
    providerProfiles: {},
  },
  codex: {
    enabled: false,
    imageGenerationEnabled: true,
    webSearchMode: "cached",
    projectPermissions: {},
  },
  claudeCode: {
    ...DEFAULT_CLAUDE_CODE_SETTINGS,
  },
  providers: {},
  customProviders: [],
  mediaDefaults: {},
};

const state = {
  theme: "dark" as WorkbenchTheme,
  desktopInfo: null as DesktopInfo | null,
  managedProjects: [] as ManagedProjectSummary[],
  snapshot: null as StudioProjectSnapshot | null,
  activeTab: "game" as WorkbenchTab,
  draftValues: {} as Record<string, number | boolean>,
  dirtyKeys: new Set<string>(),
  aiPreviewPending: false,
  aiRevisionDraft: null as { revision: number; unapplied: Record<string, number | boolean> } | null,
  savedPreAbDraft: null as {
    draftValues: Record<string, number | boolean>;
    dirtyKeys: string[];
  } | null,
  pickMode: false,
  mobileAspect: false,
  stageFullscreen: false,
  lanPreview: null as LanPreviewSessionInfo | null,
  consoleOpen: false,
  consoleFilter: "all" as "all" | "error" | "warn" | "log",
  selectedObject: null as ProjectedStageObject | null,
  creatorTarget: null as { tab: "tuning"; keys: string[] } | { tab: "assets"; slotId: string | null } | null,
  evidenceCache: new RevisionEvidenceCache(closeEvictedProofDrawers),
  openProofRevs: new Set<number>(),
  revisionDiffCache: new Map<string, RevisionDiffSummary>(),
  openDiffRevs: new Set<number>(),
  diffCompareFromRev: null as number | null,
  diffCompareToRev: null as number | null,
  restoredChatHistory: [] as ChatHistoryItem[],
  restoredChatHistorySeq: 0,
  streamNotes: [] as StreamNote[],
  lastRollbackBadge: "",
  activeTurnPhase: null as string | null,
  activeTurnToken: null as string | null,
  activeTurnStartedAtMs: null as number | null,
  liveProgressTimerId: null as number | null,
  activeTurnCancelledLocally: false,
  liveStreamText: "",
  liveThinkingChars: 0,
  liveStreamSteps: [] as string[],
  liveTimeline: [] as TurnTimelineStep[],
  liveTimelineExpanded: true,
  expandedTimelineNoteIds: new Set<string>(),
  composerAttachments: [] as UserPromptImageAttachment[],
  staleFailureAttemptIds: new Set<string>(),
  isBootstrapping: false,
  isMutatingTurn: false,
  workspaceSyncPending: false,
  pendingMount: null as DeferredMountRequest | null,
  mountRequestSeq: 0,
  abRequestSeq: 0,
  diffRequestSeq: 0,
  diffFilmstripSeq: 0,
  imeComposing: false,
  aiSettings: { ...DEFAULT_AI_SETTINGS } as AiSettings,
  byokPresets: [] as ByokPresetDefinition[],
  byokModelsByPreset: new Map<ByokPresetId, ByokModelDiscoveryResult>(),
  byokModelsLoadingPreset: null as ByokPresetId | null,
  byokModelLoadSeq: 0,
  byokModelSearch: "",
  byokProfileDrafts: {} as Record<string, ByokProviderProfile>,
  modelSwitcherOpen: false,
  modelSwitcherSearch: "",
  configuredProviders: [] as string[],
  codexStatus: null as CodexDiscoveryStatus | null,
  claudeStatus: null as ClaudeCodeDiscoveryStatus | null,
  claudeProbeSequence: 0,
  claudeModelEdited: false,
  claudeEffortDraft: "" as "" | ClaudeCodeEffort,
  mediaCaps: null as MediaCapabilitiesStatus | null,
  ttsBusy: false,
  ttsPreviewCandidateId: null as string | null,
  slotImageDrafts: new Map<string, SlotImageDraft>(),
  ttsModelOverride: "",
  lastTtsVoiceModelKey: "",
  aiModalTab: "agent" as SettingsModalTab,
  agentEngineTab: "pi-byok" as AiEngineMode,
  providerFilter: "all" as ProviderCapabilityFilter,
  providerSearch: "",
  expandedProviderId: null as string | null,
  providerAddOpen: false,
  customProvIdManuallyEdited: false,
  providerTestStatusById: new Map<string, string>(),
  customLlmModelsById: new Map<string, ByokModelDiscoveryResult>(),
  aiModalProjectId: null as string | null,
  codexProbeSequence: 0,
  codexModelEdited: false,
  openAssetGenSlotId: null as string | null,
  openWorkshopPath: null as string | null,
  pixelArtCheckSeq: 0,
  pixelArtCheckingPath: null as string | null,
  pixelArtCheckByPath: new Map<string, PixelArtCheckReport & { path: string }>(),
  lightboxMode: "static" as "static" | "anim" | "glb",
  sfxPreset: "jump" as AudioPresetId,
  sfxRequestSeq: 0,
  sfxRequest: null as { projectSessionId: string; seq: number } | null,
  prop3dPreset: "crate" as Prop3DPresetId,
  prop3dRequestSeq: 0,
  prop3dRequest: null as { projectSessionId: string; seq: number } | null,
  prop3dLastPreview: null as { title: string; meta: string; glbDataUrl: string } | null,
  assetsCategory: "all" as "all" | "visual" | "audio" | "model3d",
  workspaceHasGlb: null as boolean | null,
  engineCatalog: [] as StudioEngineCatalogItem[],
  storageUsage: null as CasStorageUsage | null,
  godotStatus: null as GodotEnvironmentStatus | null,
  godotInstall: { state: "idle", receivedBytes: 0, totalBytes: 0 } as GodotTemplateInstallStatus,
  hubSearch: "",
  hubEngineFilter: "all" as "all" | "phaser-2d" | "three-3d" | "godot-4",
  hubSort: "updated" as "updated" | "name" | "size",
  hubConfirmDeleteDir: null as string | null,
  hubRenamingProjectId: null as string | null,
  newProjStarterMode: "blank" as "blank" | "template",
  newProjEngineId: "phaser-2d" as "phaser-2d" | "three-3d" | "godot-4",
  newProjTemplateFilter: "all" as "all" | StudioEngineCatalogItem["engineId"],
  newProjSkeletonId: "sunlit-cove",
  newProjNameEdited: false,
  newProjUseCustomDir: false,
  newProjCustomDir: "",
  projectSkills: [] as ProjectSkillSummary[],
  projectSkillsSeq: 0,
  projectSkillsSessionId: null as string | null,
  skillMentionOpen: false,
  skillMentionMatches: [] as ProjectSkillSummary[],
  skillMentionIndex: 0,
  skillsModalSelectedSlug: null as string | null,
  skillsModalCreatingNew: false,
  skillDrafts: new Map<string, ProjectSkillDraft>(),
  skillEditorDraft: null as ProjectSkillDraft | null,
  skillMutation: null as { projectSessionId: string } | null,
  artBiblePresetId: "custom" as ArtDirectionPresetId,
  artBibleDraft: null as ArtBibleDraft | null,
  composerMode: "execute" as "execute" | "plan",
  questionnaireAnswersById: new Map<string, Record<string, string | string[]>>(),
  submittedQuestionnaireIds: new Set<string>(),
  approvedPlanIds: new Set<string>(),
  diagnosticsOpen: false,
  projectSwitching: false,
  workspaceFiles: [] as WorkspaceFileEntry[],
  codeSelectedPath: null as string | null,
  codeDrafts: new Map<string, CodeDraft>(),
  codeLoading: false,
  codeLoadingPath: null as string | null,
  codeLoadSeq: 0,
  workspaceImages: [] as WorkspaceFileEntry[],
  mediaPreviewCache: new Map<string, WorkspaceMediaAssetPreview>(),
  mediaLoadSeq: 0,
  stageRecordingSec: 0,
  coverCaptureBusy: false,
  diagnosticsExportBusy: false,
};

let godotInstallPollTimer: ReturnType<typeof setInterval> | null = null;
let spritePlayer: SpriteSheetPlayer | null = null;
let glbViewer: GlbTurntableViewer | null = null;
let lightboxImageLoad: AbortController | null = null;
interface ActiveStageRecording {
  recorder: StageClipRecorder;
  projectId: string;
  projectSessionId: string;
  projectName: string;
  started: boolean;
  finalizing: Promise<void> | null;
}

let stageRecording: ActiveStageRecording | null = null;
let managedProjectsRefreshSeq = 0;

let mountingStage: { request: DeferredMountRequest; controller: AbortController } | null = null;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing workbench DOM node #${id}`);
  return node as T;
}

function bindWorkbenchDom() {
  return {
    appWindow: el<HTMLDivElement>("appWindow"),
    topProjectName: el<HTMLSpanElement>("top-project-name"),
    topProjectEngine: el<HTMLSpanElement>("top-project-engine"),
    stageStatePill: el<HTMLSpanElement>("stage-state-pill"),
    stageStateDot: el<HTMLSpanElement>("stage-state-dot"),
    stageStateText: el<HTMLSpanElement>("stage-state-text"),
    btnThemeToggle: el<HTMLButtonElement>("btn-theme-toggle"),
    verBtn: el<HTMLButtonElement>("verBtn"),
    verBtnDot: el<HTMLSpanElement>("verBtnDot"),
    verBtnLabel: el<HTMLSpanElement>("verBtnLabel"),
    btnExportZip: el<HTMLButtonElement>("btn-export-zip"),
    exportPopover: el<HTMLDivElement>("exportPopover"),
    exportTargetLabel: el<HTMLDivElement>("export-target-label"),
    btnExportItchZip: el<HTMLButtonElement>("btn-export-itch-zip"),
    btnExportSingleHtml: el<HTMLButtonElement>("btn-export-single-html"),
    exportSingleHtmlSub: el<HTMLSpanElement>("export-single-html-sub"),
    btnExportMraidHtml: el<HTMLButtonElement>("btn-export-mraid-html"),
    exportMraidHtmlSub: el<HTMLSpanElement>("export-mraid-html-sub"),
    exportMraidCtaInput: el<HTMLInputElement>("export-mraid-cta-input"),
    btnExportMenuSourceZip: el<HTMLButtonElement>("btn-export-menu-source-zip"),
    btnOpenProjectTop: el<HTMLButtonElement>("btn-open-project-top"),
    railProjects: el<HTMLDivElement>("rail-projects"),
    btnRailHub: el<HTMLButtonElement>("btn-rail-hub"),
    btnRailNew: el<HTMLButtonElement>("btn-rail-new"),
    btnRailAiSettings: el<HTMLButtonElement>("btn-rail-ai-settings"),
    btnRailOpen: el<HTMLButtonElement>("btn-rail-open"),
    bridgeIcon: el<HTMLButtonElement>("bridgeIcon"),
    bridgePopover: el<HTMLDivElement>("bridgePopover"),
    bridgePopTitle: el<HTMLElement>("bridge-pop-title"),
    bridgePopBody: el<HTMLParagraphElement>("bridge-pop-body"),
    bridgeCasSection: el<HTMLDivElement>("bridge-cas-section"),
    bridgeCasSize: el<HTMLSpanElement>("bridge-cas-size"),
    bridgeCasDetail: el<HTMLParagraphElement>("bridge-cas-detail"),
    btnBridgePruneCache: el<HTMLButtonElement>("btn-bridge-prune-cache"),
    btnChatCompact: el<HTMLButtonElement>("btn-chat-compact"),
    btnChatNew: el<HTMLButtonElement>("btn-chat-new"),
    turnProgressBanner: el<HTMLDivElement>("turn-progress-banner"),
    turnProgressLabel: el<HTMLSpanElement>("turn-progress-label"),
    btnCancelTurn: el<HTMLButtonElement>("btn-cancel-turn"),
    chatScroll: el<HTMLDivElement>("chat-scroll"),
    composerBox: el<HTMLDivElement>("composer-box"),
    composerPlanBanner: el<HTMLDivElement>("composer-plan-banner"),
    composerSelectionChip: el<HTMLDivElement>("composer-selection-chip"),
    composerSelectionLabel: el<HTMLSpanElement>("composer-selection-label"),
    btnClearComposerSelection: el<HTMLButtonElement>("btn-clear-composer-selection"),
    composerAttachmentsRow: el<HTMLDivElement>("composer-attachments-row"),
    composerInput: el<HTMLTextAreaElement>("composer-input"),
    inpComposerFile: el<HTMLInputElement>("inp-composer-file"),
    btnComposerAttach: el<HTMLButtonElement>("btn-composer-attach"),
    btnComposerAi: el<HTMLButtonElement>("btn-composer-ai"),
    composerAiDot: el<HTMLSpanElement>("composer-ai-dot"),
    composerModeLabel: el<HTMLSpanElement>("composer-mode-label"),
    composerAiCaret: el<HTMLSpanElement>("composer-ai-caret"),
    composerCostLabel: el<HTMLSpanElement>("composer-cost-label"),
    modelSwitcherPopover: el<HTMLDivElement>("model-switcher-popover"),
    inpSwitcherSearch: el<HTMLInputElement>("inp-switcher-search"),
    btnSwitcherRefresh: el<HTMLButtonElement>("btn-switcher-refresh"),
    btnSwitcherOpenSettings: el<HTMLButtonElement>("btn-switcher-open-settings"),
    modelSwitcherList: el<HTMLDivElement>("model-switcher-list"),
    modelSwitcherThinkingPills: el<HTMLDivElement>("model-switcher-thinking-pills"),
    btnModeExecute: el<HTMLButtonElement>("btn-mode-execute"),
    btnModePlan: el<HTMLButtonElement>("btn-mode-plan"),
    btnComposerSend: el<HTMLButtonElement>("btn-composer-send"),
    stagePane: el<HTMLElement>("stage-pane"),
    stageTabs: el<HTMLDivElement>("stage-tabs"),
    btnOpenInGodot: el<HTMLButtonElement>("btn-open-in-godot"),
    btnGodotSetup: el<HTMLButtonElement>("btn-godot-setup"),
    btnLanPreview: el<HTMLButtonElement>("btn-lan-preview"),
    btnCaptureCover: el<HTMLButtonElement>("btn-capture-cover"),
    btnRecordClip: el<HTMLButtonElement>("btn-record-clip"),
    btnStageMore: el<HTMLButtonElement>("btn-stage-more"),
    stageMorePopover: el("stage-more-popover"),
    stageMoreErrBadge: el("stage-more-err-badge"),
    stageMoreWarnBadge: el("stage-more-warn-badge"),
    btnConsoleToggle: el<HTMLButtonElement>("btn-console-toggle"),
    consoleErrBadge: el<HTMLSpanElement>("console-err-badge"),
    consoleWarnBadge: el<HTMLSpanElement>("console-warn-badge"),
    btnDiagnosticsToggle: el<HTMLButtonElement>("btn-diagnostics-toggle"),
    btnAbToggle: el<HTMLButtonElement>("btn-ab-toggle"),
    btnAspectToggle: el<HTMLButtonElement>("btn-aspect-toggle"),
    btnStageFullscreen: el<HTMLButtonElement>("btn-stage-fullscreen"),
    btnExitFullscreen: el<HTMLButtonElement>("btn-exit-fullscreen"),
    btnPickMode: el<HTMLButtonElement>("btn-pick-mode"),
    btnStageRestart: el<HTMLButtonElement>("btn-stage-restart"),
    stageDiagDrawer: el<HTMLDivElement>("stage-diag-drawer"),
    diagRevision: el<HTMLElement>("diag-revision"),
    diagPhase: el<HTMLElement>("diag-phase"),
    diagScene: el<HTMLElement>("diag-scene"),
    diagTick: el<HTMLElement>("diag-tick"),
    diagSeed: el<HTMLElement>("diag-seed"),
    diagScore: el<HTMLElement>("diag-score"),
    diagObjects: el<HTMLElement>("diag-objects"),
    diagViewport: el<HTMLElement>("diag-viewport"),
    diagBridge: el<HTMLElement>("diag-bridge"),
    stageConsoleDrawer: el<HTMLDivElement>("stage-console-drawer"),
    consoleFilterPills: el<HTMLDivElement>("console-filter-pills"),
    btnConsoleClear: el<HTMLButtonElement>("btn-console-clear"),
    btnConsoleCopy: el<HTMLButtonElement>("btn-console-copy"),
    btnConsoleSendAi: el<HTMLButtonElement>("btn-console-send-ai"),
    stageConsoleList: el<HTMLDivElement>("stage-console-list"),
    abBar: el<HTMLDivElement>("ab-bar"),
    btnAbA: el<HTMLButtonElement>("btn-ab-a"),
    btnAbB: el<HTMLButtonElement>("btn-ab-b"),
    abSeedLabel: el<HTMLSpanElement>("ab-seed-label"),
    btnAbClose: el<HTMLButtonElement>("btn-ab-close"),
    stageFrameBox: el<HTMLDivElement>("stage-frame-box"),
    stageFrame: el<HTMLIFrameElement>("stage-frame"),
    freezeOverlay: el<HTMLImageElement>("freeze-overlay"),
    pickOverlay: el<HTMLDivElement>("pick-overlay"),
    pickReticle: el<HTMLDivElement>("pick-reticle"),
    selectionChip: el<HTMLDivElement>("selection-chip"),
    selectionChipText: el<HTMLSpanElement>("selection-chip-text"),
    btnSelTune: el<HTMLButtonElement>("btn-sel-tune"),
    btnSelAsset: el<HTMLButtonElement>("btn-sel-asset"),
    btnSelClear: el<HTMLButtonElement>("btn-sel-clear"),
    godotStageBanner: el<HTMLDivElement>("godot-stage-banner"),
    godotStageTitle: el<HTMLElement>("godot-stage-title"),
    godotStageBadge: el<HTMLSpanElement>("godot-stage-badge"),
    godotStageDesc: el<HTMLParagraphElement>("godot-stage-desc"),
    godotStageProgressWrap: el<HTMLDivElement>("godot-stage-progress-wrap"),
    godotStageProgressFill: el<HTMLDivElement>("godot-stage-progress-fill"),
    godotStageProgressText: el<HTMLSpanElement>("godot-stage-progress-text"),
    btnGodotStageInstall: el<HTMLButtonElement>("btn-godot-stage-install"),
    btnGodotStageCancel: el<HTMLButtonElement>("btn-godot-stage-cancel"),
    btnGodotStageRebuild: el<HTMLButtonElement>("btn-godot-stage-rebuild"),
    btnGodotStageConfig: el<HTMLButtonElement>("btn-godot-stage-config"),
    blankStageBanner: el<HTMLDivElement>("blank-stage-banner"),
    blankStageTitle: el<HTMLElement>("blank-stage-title"),
    blankStageBadge: el<HTMLSpanElement>("blank-stage-badge"),
    blankStageDesc: el<HTMLParagraphElement>("blank-stage-desc"),
    btnBlankStartAi: el<HTMLButtonElement>("btn-blank-start-ai"),
    btnBlankStartPlan: el<HTMLButtonElement>("btn-blank-start-plan"),
    btnBlankOpenCode: el<HTMLButtonElement>("btn-blank-open-code"),
    blankIdeaChips: el<HTMLDivElement>("blank-idea-chips"),
    welcomeOverlay: el<HTMLDivElement>("welcome-overlay"),
    btnWelcomeAiPill: el<HTMLButtonElement>("btn-welcome-ai-pill"),
    welcomeAiDot: el<HTMLSpanElement>("welcome-ai-dot"),
    welcomeAiText: el<HTMLSpanElement>("welcome-ai-text"),
    welcomeQuickTemplates: el<HTMLDivElement>("welcome-quick-templates"),
    btnWelcomeStart: el<HTMLButtonElement>("btn-welcome-start"),
    btnWelcomeNew: el<HTMLButtonElement>("btn-welcome-new"),
    btnWelcomeHub: el<HTMLButtonElement>("btn-welcome-hub"),
    btnWelcomeAi: el<HTMLButtonElement>("btn-welcome-ai"),
    btnWelcomeOpen: el<HTMLButtonElement>("btn-welcome-open"),
    welcomeRecents: el<HTMLDivElement>("welcome-recents"),
    welcomeRecentsList: el<HTMLDivElement>("welcome-recents-list"),
    btnWelcomeSeeAll: el<HTMLButtonElement>("btn-welcome-see-all"),
    quickTuneStrip: el<HTMLDivElement>("quick-tune-strip"),
    quickSliders: el<HTMLDivElement>("quick-sliders"),
    btnQuickReset: el<HTMLButtonElement>("btn-quick-reset"),
    btnQuickSave: el<HTMLButtonElement>("btn-quick-save"),
    fullTuneList: el<HTMLDivElement>("full-tune-list"),
    guardrailsList: el<HTMLDivElement>("guardrails-list"),
    guardrailNewInput: el<HTMLInputElement>("guardrail-new-input"),
    btnAddGuardrail: el<HTMLButtonElement>("btn-add-guardrail"),
    inpProjectCustomInstructions: el<HTMLTextAreaElement>("inp-project-custom-instructions"),
    projectInstructionsCount: el<HTMLSpanElement>("project-instructions-count"),
    btnSaveProjectInstructions: el<HTMLButtonElement>("btn-save-project-instructions"),
    tuningFootHint: el<HTMLSpanElement>("tuning-foot-hint"),
    btnFullReset: el<HTMLButtonElement>("btn-full-reset"),
    btnFullSave: el<HTMLButtonElement>("btn-full-save"),
    assetsCatPills: el<HTMLDivElement>("assets-cat-pills"),
    assetsVisualSection: el<HTMLDivElement>("assets-visual-section"),
    assetsArtBibleSection: el<HTMLElement>("assets-art-bible-section"),
    assetsTtsSection: el<HTMLDivElement>("assets-tts-section"),
    assetsSfxSection: el<HTMLDivElement>("assets-sfx-section"),
    assets3dSection: el<HTMLDivElement>("assets-3d-section"),
    workspaceMediaSection: el<HTMLDivElement>("workspace-media-section"),
    assetsImgCapBadge: el<HTMLButtonElement>("assets-img-cap-badge"),
    assetsImgUnconfiguredBanner: el<HTMLDivElement>("assets-img-unconfigured-banner"),
    btnAssetsOpenImageProviders: el<HTMLButtonElement>("btn-assets-open-image-providers"),
    assetSlotGrid: el<HTMLDivElement>("asset-slot-grid"),
    ttsCapBadge: el<HTMLButtonElement>("tts-cap-badge"),
    ttsUnconfiguredBanner: el<HTMLDivElement>("tts-unconfigured-banner"),
    btnTtsOpenSpeechSettings: el<HTMLButtonElement>("btn-tts-open-speech-settings"),
    ttsControlsBox: el<HTMLDivElement>("tts-controls-box"),
    ttsScriptInput: el<HTMLTextAreaElement>("tts-script-input"),
    ttsModelSelect: el<HTMLSelectElement>("tts-model-select"),
    ttsVoiceSelect: el<HTMLSelectElement>("tts-voice-select"),
    ttsVoiceCustomInput: el<HTMLInputElement>("tts-voice-custom-input"),
    ttsStyleInput: el<HTMLInputElement>("tts-style-input"),
    ttsOutputPathInput: el<HTMLInputElement>("tts-output-path-input"),
    ttsStatusHint: el<HTMLSpanElement>("tts-status-hint"),
    btnTtsPreview: el<HTMLButtonElement>("btn-tts-preview"),
    btnTtsAdopt: el<HTMLButtonElement>("btn-tts-adopt"),
    ttsPreviewBox: el<HTMLDivElement>("tts-preview-box"),
    ttsPreviewMeta: el<HTMLDivElement>("tts-preview-meta"),
    ttsPreviewAudio: el<HTMLAudioElement>("tts-preview-audio"),
    sfxPresetChips: el<HTMLDivElement>("sfx-preset-chips"),
    sfxFreqInput: el<HTMLInputElement>("sfx-freq-input"),
    sfxDurationInput: el<HTMLInputElement>("sfx-duration-input"),
    sfxVolumeInput: el<HTMLInputElement>("sfx-volume-input"),
    sfxSeedInput: el<HTMLInputElement>("sfx-seed-input"),
    btnSfxRandomSeed: el<HTMLButtonElement>("btn-sfx-random-seed"),
    sfxOutputPathInput: el<HTMLInputElement>("sfx-output-path-input"),
    sfxStatusHint: el<HTMLSpanElement>("sfx-status-hint"),
    btnSfxPreview: el<HTMLButtonElement>("btn-sfx-preview"),
    btnSfxAdopt: el<HTMLButtonElement>("btn-sfx-adopt"),
    sfxPreviewBox: el<HTMLDivElement>("sfx-preview-box"),
    sfxPreviewMeta: el<HTMLDivElement>("sfx-preview-meta"),
    sfxPreviewAudio: el<HTMLAudioElement>("sfx-preview-audio"),
    prop3dPresetChips: el<HTMLDivElement>("prop3d-preset-chips"),
    prop3dPrimaryPicker: el<HTMLInputElement>("prop3d-primary-picker"),
    prop3dPrimaryInput: el<HTMLInputElement>("prop3d-primary-input"),
    prop3dAccentPicker: el<HTMLInputElement>("prop3d-accent-picker"),
    prop3dAccentInput: el<HTMLInputElement>("prop3d-accent-input"),
    prop3dScaleInput: el<HTMLInputElement>("prop3d-scale-input"),
    prop3dSeedInput: el<HTMLInputElement>("prop3d-seed-input"),
    btnProp3dRandomSeed: el<HTMLButtonElement>("btn-prop3d-random-seed"),
    prop3dOutputPathInput: el<HTMLInputElement>("prop3d-output-path-input"),
    prop3dStatusHint: el<HTMLSpanElement>("prop3d-status-hint"),
    btnProp3dPreview: el<HTMLButtonElement>("btn-prop3d-preview"),
    btnProp3dAdopt: el<HTMLButtonElement>("btn-prop3d-adopt"),
    prop3dPreviewBox: el<HTMLDivElement>("prop3d-preview-box"),
    prop3dPreviewMeta: el<HTMLDivElement>("prop3d-preview-meta"),
    btnProp3dOpenLightbox: el<HTMLButtonElement>("btn-prop3d-open-lightbox"),
    workspaceMediaList: el<HTMLDivElement>("workspace-media-list"),
    btnRefreshMediaAssets: el<HTMLButtonElement>("btn-refresh-media-assets"),
    assetLightboxModal: el<HTMLDivElement>("asset-lightbox-modal"),
    btnCloseLightbox: el<HTMLButtonElement>("btn-close-lightbox"),
    lightboxTitle: el<HTMLElement>("lightbox-title"),
    lightboxMeta: el<HTMLParagraphElement>("lightbox-meta"),
    lightboxModeRow: el<HTMLDivElement>("lightbox-mode-row"),
    btnLightboxModeStatic: el<HTMLButtonElement>("btn-lightbox-mode-static"),
    btnLightboxModeAnim: el<HTMLButtonElement>("btn-lightbox-mode-anim"),
    lightboxFrameStatus: el<HTMLSpanElement>("lightbox-frame-status"),
    lightboxImg: el<HTMLImageElement>("lightbox-img"),
    lightboxAnimWrap: el<HTMLDivElement>("lightbox-anim-wrap"),
    lightboxSpriteCanvas: el<HTMLCanvasElement>("lightbox-sprite-canvas"),
    lightboxColsInput: el<HTMLInputElement>("lightbox-cols-input"),
    lightboxRowsInput: el<HTMLInputElement>("lightbox-rows-input"),
    lightboxFpsInput: el<HTMLInputElement>("lightbox-fps-input"),
    btnLightboxPrevFrame: el<HTMLButtonElement>("btn-lightbox-prev-frame"),
    btnLightboxPlayToggle: el<HTMLButtonElement>("btn-lightbox-play-toggle"),
    btnLightboxNextFrame: el<HTMLButtonElement>("btn-lightbox-next-frame"),
    lightboxGlbWrap: el<HTMLDivElement>("lightbox-glb-wrap"),
    lightboxGlbCanvas: el<HTMLCanvasElement>("lightbox-glb-canvas"),
    lightboxGlbButtons: el<HTMLDivElement>("lightbox-glb-buttons"),
    lightboxGlbStats: el<HTMLSpanElement>("lightbox-glb-stats"),
    btnLightboxGlbSpin: el<HTMLButtonElement>("btn-lightbox-glb-spin"),
    btnLightboxGlbWire: el<HTMLButtonElement>("btn-lightbox-glb-wire"),
    btnLightboxGlbReset: el<HTMLButtonElement>("btn-lightbox-glb-reset"),
    btnCodeRefresh: el<HTMLButtonElement>("btn-code-refresh"),
    codeFileTree: el<HTMLDivElement>("code-file-tree"),
    codeActivePath: el<HTMLElement>("code-active-path"),
    codeDirtyBadge: el<HTMLSpanElement>("code-dirty-badge"),
    btnCodeFind: el<HTMLButtonElement>("btn-code-find"),
    btnExportSourceZip: el<HTMLButtonElement>("btn-export-source-zip"),
    btnCodeRevert: el<HTMLButtonElement>("btn-code-revert"),
    btnCodeSave: el<HTMLButtonElement>("btn-code-save"),
    codeEditorHost: el<HTMLDivElement>("code-editor-host"),
    codeLangBadge: el<HTMLSpanElement>("code-lang-badge"),
    codeCursorPos: el<HTMLSpanElement>("code-cursor-pos"),
    diffHeading: el<HTMLHeadingElement>("diff-heading"),
    diffMeta: el<HTMLSpanElement>("diff-meta"),
    diffControlsBar: el<HTMLDivElement>("diff-controls-bar"),
    diffFromSelect: el<HTMLSelectElement>("diff-from-select"),
    diffToSelect: el<HTMLSelectElement>("diff-to-select"),
    diffStatsPill: el<HTMLSpanElement>("diff-stats-pill"),
    diffFilmstripSection: el<HTMLDivElement>("diff-filmstrip-section"),
    diffFilmstripMeta: el<HTMLSpanElement>("diff-filmstrip-meta"),
    diffFilmstripGrid: el<HTMLDivElement>("diff-filmstrip-grid"),
    diffBody: el<HTMLDivElement>("diff-body"),
    verPopover: el<HTMLDivElement>("verPopover"),
    verList: el<HTMLDivElement>("ver-list"),
    rollbackLatencyBadge: el<HTMLSpanElement>("rollback-latency-badge"),
    aiSettingsModal: el<HTMLDivElement>("ai-settings-modal"),
    btnCloseAiModal: el<HTMLButtonElement>("btn-close-ai-modal"),
    aiModalTabs: el<HTMLDivElement>("ai-modal-tabs"),
    aiPanelAgent: el<HTMLDivElement>("ai-panel-agent"),
    aiPanelProviders: el<HTMLDivElement>("ai-panel-providers"),
    agentEngineTabs: el<HTMLDivElement>("agent-engine-tabs"),
    aiPanelCodex: el<HTMLDivElement>("ai-panel-codex"),
    aiPanelByok: el<HTMLDivElement>("ai-panel-byok"),
    aiPanelClaude: el<HTMLDivElement>("ai-panel-claude"),
    aiPanelGodot: el<HTMLDivElement>("ai-panel-godot"),
    aiPanelMcp: el<HTMLDivElement>("ai-panel-mcp"),
    aiPanelDiagnostics: el<HTMLDivElement>("ai-panel-diagnostics"),
    mcpWorkspaceLabel: el<HTMLElement>("mcp-workspace-label"),
  mcpCliPrerequisite: el<HTMLElement>("mcp-cli-prerequisite"),
    mcpClaudePre: el<HTMLPreElement>("mcp-claude-pre"),
    btnCopyMcpClaude: el<HTMLButtonElement>("btn-copy-mcp-claude"),
    mcpCodexPre: el<HTMLPreElement>("mcp-codex-pre"),
    btnCopyMcpCodex: el<HTMLButtonElement>("btn-copy-mcp-codex"),
    mcpJsonPre: el<HTMLPreElement>("mcp-json-pre"),
    btnCopyMcpJson: el<HTMLButtonElement>("btn-copy-mcp-json"),
    diagSummaryGrid: el<HTMLDivElement>("diag-summary-grid"),
    btnExportDiagnosticsZip: el<HTMLButtonElement>("btn-export-diagnostics-zip"),
    diagExportStatus: el<HTMLSpanElement>("diag-export-status"),
    inpGlobalCustomInstructions: el<HTMLTextAreaElement>("inp-global-custom-instructions"),
    globalInstructionsCount: el<HTMLSpanElement>("global-instructions-count"),
    btnSaveGlobalInstructions: el<HTMLButtonElement>("btn-save-global-instructions"),
    navBadgeAgent: el<HTMLSpanElement>("nav-badge-agent"),
    navBadgeProviders: el<HTMLSpanElement>("nav-badge-providers"),
    navBadgeCodex: el<HTMLSpanElement>("nav-badge-codex"),
    navBadgeByok: el<HTMLSpanElement>("nav-badge-byok"),
    navBadgeClaude: el<HTMLSpanElement>("nav-badge-claude"),
    navBadgeGodot: el<HTMLSpanElement>("nav-badge-godot"),
    navBadgeMcp: el<HTMLSpanElement>("nav-badge-mcp"),
    navBadgeDiagnostics: el<HTMLSpanElement>("nav-badge-diagnostics"),
    inpProviderSearch: el<HTMLInputElement>("inp-provider-search"),
    btnProviderAdd: el<HTMLButtonElement>("btn-provider-add"),
    providerCapFilters: el<HTMLDivElement>("provider-cap-filters"),
    providerAddCard: el<HTMLElement>("provider-add-card"),
    btnProviderAddClose: el<HTMLButtonElement>("btn-provider-add-close"),
    inpCustomProvName: el<HTMLInputElement>("inp-custom-prov-name"),
    inpCustomProvId: el<HTMLInputElement>("inp-custom-prov-id"),
    inpCustomProvBaseUrl: el<HTMLInputElement>("inp-custom-prov-baseurl"),
    inpCustomProvKey: el<HTMLInputElement>("inp-custom-prov-key"),
    customProvKeyHint: el<HTMLParagraphElement>("custom-prov-key-hint"),
    customProvCaps: el<HTMLDivElement>("custom-prov-caps"),
    customProvLlmFields: el<HTMLDivElement>("custom-prov-llm-fields"),
    selCustomProvLlmProto: el<HTMLSelectElement>("sel-custom-prov-llm-proto"),
    inpCustomProvLlmModels: el<HTMLInputElement>("inp-custom-prov-llm-models"),
    customProvImageFields: el<HTMLDivElement>("custom-prov-image-fields"),
    selCustomProvImageProto: el<HTMLSelectElement>("sel-custom-prov-image-proto"),
    inpCustomProvImageModels: el<HTMLInputElement>("inp-custom-prov-image-models"),
    customProvSpeechFields: el<HTMLDivElement>("custom-prov-speech-fields"),
    selCustomProvSpeechProto: el<HTMLSelectElement>("sel-custom-prov-speech-proto"),
    inpCustomProvSpeechModels: el<HTMLInputElement>("inp-custom-prov-speech-models"),
    inpCustomProvSpeechVoice: el<HTMLInputElement>("inp-custom-prov-speech-voice"),
    customProvError: el<HTMLDivElement>("custom-prov-error"),
    btnCustomProvCancel: el<HTMLButtonElement>("btn-custom-prov-cancel"),
    btnCustomProvSubmit: el<HTMLButtonElement>("btn-custom-prov-submit"),
    providerDefaultsRows: el<HTMLDivElement>("provider-defaults-rows"),
    providersConnectedSection: el<HTMLElement>("providers-connected-section"),
    providersConnectedCount: el<HTMLSpanElement>("providers-connected-count"),
    providersConnectedList: el<HTMLDivElement>("providers-connected-list"),
    providersAvailableSection: el<HTMLElement>("providers-available-section"),
    providersAvailableCount: el<HTMLSpanElement>("providers-available-count"),
    providersAvailableList: el<HTMLDivElement>("providers-available-list"),
    providersEmptyState: el<HTMLDivElement>("providers-empty-state"),
    aiModalFootHint: el<HTMLSpanElement>("ai-modal-foot-hint"),
    codexStatusTitle: el<HTMLElement>("codex-status-title"),
    codexStatusDetail: el<HTMLParagraphElement>("codex-status-detail"),
    btnCodexRecheck: el<HTMLButtonElement>("btn-codex-recheck"),
    chkCodexEnabled: el<HTMLInputElement>("chk-codex-enabled"),
    chkCodexImage: el<HTMLInputElement>("chk-codex-image"),
    selCodexModel: el<HTMLSelectElement>("sel-codex-model"),
    selCodexEffort: el<HTMLSelectElement>("sel-codex-effort"),
    inpCodexBinary: el<HTMLInputElement>("inp-codex-binary"),
    selCodexWebSearch: el<HTMLSelectElement>("sel-codex-websearch"),
    selCodexNetwork: el<HTMLSelectElement>("sel-codex-network"),
    codexMcpList: el<HTMLDivElement>("codex-mcp-list"),
    codexCapabilitiesBadge: el<HTMLSpanElement>("codex-capabilities-badge"),
    claudeStatusTitle: el<HTMLElement>("claude-status-title"),
    claudeStatusDetail: el<HTMLParagraphElement>("claude-status-detail"),
    btnClaudeRecheck: el<HTMLButtonElement>("btn-claude-recheck"),
    chkClaudeEnabled: el<HTMLInputElement>("chk-claude-enabled"),
    selClaudeModel: el<HTMLSelectElement>("sel-claude-model"),
    claudeEffortPills: el<HTMLDivElement>("claude-effort-pills"),
    selClaudePermission: el<HTMLSelectElement>("sel-claude-permission"),
    inpClaudeBinary: el<HTMLInputElement>("inp-claude-binary"),
    selByokPreset: el<HTMLSelectElement>("sel-byok-preset"),
    byokProviderGrid: el<HTMLDivElement>("byok-provider-grid"),
    byokSecretSectionTitle: el<HTMLSpanElement>("byok-secret-section-title"),
    inpByokModel: el<HTMLInputElement>("inp-byok-model"),
    inpByokModelSearch: el<HTMLInputElement>("inp-byok-model-search"),
    byokModelList: el<HTMLDivElement>("byok-model-list"),
    byokModelsSource: el<HTMLSpanElement>("byok-models-source"),
    btnByokRefreshModels: el<HTMLButtonElement>("btn-byok-refresh-models"),
    byokSelectedModelName: el<HTMLElement>("byok-selected-model-name"),
    byokSelectedModelId: el<HTMLElement>("byok-selected-model-id"),
    selByokThinking: el<HTMLSelectElement>("sel-byok-thinking"),
    byokFeedbackLine: el<HTMLDivElement>("byok-feedback-line"),
    byokModelsWarning: el<HTMLSpanElement>("byok-models-warning"),
    byokCustomEndpointBox: el<HTMLDivElement>("byok-custom-endpoint-box"),
    inpByokBaseUrl: el<HTMLInputElement>("inp-byok-baseurl"),
    selByokProtocol: el<HTMLSelectElement>("sel-byok-protocol"),
    byokKeyBadge: el<HTMLSpanElement>("byok-key-badge"),
    inpByokSecret: el<HTMLInputElement>("inp-byok-secret"),
    btnByokSaveFetch: el<HTMLButtonElement>("btn-byok-save-fetch"),
    byokKeyGuide: el<HTMLDivElement>("byok-key-guide"),
    btnByokDeleteKey: el<HTMLButtonElement>("btn-byok-delete-key"),
    btnByokTest: el<HTMLButtonElement>("btn-byok-test"),
    byokTestStatus: el<HTMLSpanElement>("byok-test-status"),
    godotStatusTitle: el<HTMLElement>("godot-status-title"),
    godotStatusDetail: el<HTMLParagraphElement>("godot-status-detail"),
    btnGodotRecheck: el<HTMLButtonElement>("btn-godot-recheck"),
    inpGodotPath: el<HTMLInputElement>("inp-godot-path"),
    btnGodotPick: el<HTMLButtonElement>("btn-godot-pick"),
    btnGodotSavePath: el<HTMLButtonElement>("btn-godot-save-path"),
    godotTplBadge: el<HTMLSpanElement>("godot-tpl-badge"),
    godotTplDetail: el<HTMLParagraphElement>("godot-tpl-detail"),
    godotTplProgressWrap: el<HTMLDivElement>("godot-tpl-progress-wrap"),
    godotTplProgressFill: el<HTMLDivElement>("godot-tpl-progress-fill"),
    godotTplProgressText: el<HTMLSpanElement>("godot-tpl-progress-text"),
    btnGodotInstallTpl: el<HTMLButtonElement>("btn-godot-install-tpl"),
    btnGodotCancelTpl: el<HTMLButtonElement>("btn-godot-cancel-tpl"),
    btnAiCancel: el<HTMLButtonElement>("btn-ai-cancel"),
    btnAiSaveApply: el<HTMLButtonElement>("btn-ai-save-apply"),
    lanPreviewModal: el<HTMLDivElement>("lan-preview-modal"),
    btnCloseLanModal: el<HTMLButtonElement>("btn-close-lan-modal"),
    lanMetaLabel: el<HTMLParagraphElement>("lan-meta-label"),
    lanStatusText: el<HTMLParagraphElement>("lan-status-text"),
    lanQrCard: el<HTMLDivElement>("lan-qr-card"),
    lanQrImg: el<HTMLImageElement>("lan-qr-img"),
    lanUrlControls: el<HTMLDivElement>("lan-url-controls"),
    lanUrlSelectWrap: el<HTMLLabelElement>("lan-url-select-wrap"),
    lanUrlSelect: el<HTMLSelectElement>("lan-url-select"),
    lanUrlInput: el<HTMLInputElement>("lan-url-input"),
    btnLanCopyUrl: el<HTMLButtonElement>("btn-lan-copy-url"),
    lanAltIpHint: el<HTMLParagraphElement>("lan-alt-ip-hint"),
    btnLanCloseKeep: el<HTMLButtonElement>("btn-lan-close-keep"),
    btnLanStop: el<HTMLButtonElement>("btn-lan-stop"),
    projectsHubModal: el<HTMLDivElement>("projects-hub-modal"),
    hubModalSub: el<HTMLParagraphElement>("hub-modal-sub"),
    btnHubOpenFolder: el<HTMLButtonElement>("btn-hub-open-folder"),
    btnHubNewProject: el<HTMLButtonElement>("btn-hub-new-project"),
    btnCloseHubModal: el<HTMLButtonElement>("btn-close-hub-modal"),
    hubSearchInput: el<HTMLInputElement>("hub-search-input"),
    hubFilterPills: el<HTMLDivElement>("hub-filter-pills"),
    hubSortSelect: el<HTMLSelectElement>("hub-sort-select"),
    hubProjectGrid: el<HTMLDivElement>("hub-project-grid"),
    newProjectModal: el<HTMLDivElement>("new-project-modal"),
    btnCloseNewProjModal: el<HTMLButtonElement>("btn-close-new-proj-modal"),
    inpNewProjName: el<HTMLInputElement>("inp-new-proj-name"),
    newProjStarterGrid: el<HTMLDivElement>("new-proj-starter-grid"),
    newProjEngineGrid: el<HTMLDivElement>("new-proj-engine-grid"),
    newProjTemplateSection: el<HTMLDivElement>("new-proj-template-section"),
    newProjTemplateGrid: el<HTMLDivElement>("new-proj-template-grid"),
    newProjLocSummary: el<HTMLSpanElement>("new-proj-loc-summary"),
    radLocManaged: el<HTMLInputElement>("rad-loc-managed"),
    radLocCustom: el<HTMLInputElement>("rad-loc-custom"),
    inpNewProjDir: el<HTMLInputElement>("inp-new-proj-dir"),
    btnPickNewProjDir: el<HTMLButtonElement>("btn-pick-new-proj-dir"),
    newProjFootHint: el<HTMLSpanElement>("new-proj-foot-hint"),
    btnCancelNewProj: el<HTMLButtonElement>("btn-cancel-new-proj"),
    btnConfirmNewProj: el<HTMLButtonElement>("btn-confirm-new-proj"),
    skillMentionPopover: el<HTMLDivElement>("skill-mention-popover"),
    skillMentionList: el<HTMLDivElement>("skill-mention-list"),
    btnMentionManageSkills: el<HTMLButtonElement>("btn-mention-manage-skills"),
    btnComposerSkills: el<HTMLButtonElement>("btn-composer-skills"),
    skillsStudioModal: el<HTMLDivElement>("skills-studio-modal"),
    btnCloseSkillsModal: el<HTMLButtonElement>("btn-close-skills-modal"),
    btnSkillNew: el<HTMLButtonElement>("btn-skill-new"),
    skillsStudioList: el<HTMLDivElement>("skills-studio-list"),
    skillEditorScopeBadge: el<HTMLSpanElement>("skill-editor-scope-badge"),
    btnSkillInsertComposer: el<HTMLButtonElement>("btn-skill-insert-composer"),
    btnSkillDelete: el<HTMLButtonElement>("btn-skill-delete"),
    inpSkillSlug: el<HTMLInputElement>("inp-skill-slug"),
    inpSkillName: el<HTMLInputElement>("inp-skill-name"),
    inpSkillDesc: el<HTMLInputElement>("inp-skill-desc"),
    inpSkillBody: el<HTMLTextAreaElement>("inp-skill-body"),
    skillEditorHint: el<HTMLSpanElement>("skill-editor-hint"),
    btnSkillSave: el<HTMLButtonElement>("btn-skill-save"),
    artBibleStatusBadge: el<HTMLSpanElement>("art-bible-status-badge"),
    artBiblePresetChips: el<HTMLDivElement>("art-bible-preset-chips"),
    artBibleStyleInput: el<HTMLTextAreaElement>("art-bible-style-input"),
    artBiblePaletteInput: el<HTMLInputElement>("art-bible-palette-input"),
    artBiblePaletteSwatches: el<HTMLDivElement>("art-bible-palette-swatches"),
    artBibleLightingInput: el<HTMLInputElement>("art-bible-lighting-input"),
    artBibleCameraInput: el<HTMLInputElement>("art-bible-camera-input"),
    artBibleAvoidInput: el<HTMLInputElement>("art-bible-avoid-input"),
    artBibleFootHint: el<HTMLSpanElement>("art-bible-foot-hint"),
    btnArtBibleClear: el<HTMLButtonElement>("btn-art-bible-clear"),
    btnArtBibleSave: el<HTMLButtonElement>("btn-art-bible-save"),
    toast: el<HTMLDivElement>("toast"),
  };
}

const dom: ReturnType<typeof bindWorkbenchDom> =
  typeof document !== "undefined"
    ? bindWorkbenchDom()
    : ({} as ReturnType<typeof bindWorkbenchDom>);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(message: string, durationMs = 2800): void {
  dom.toast.textContent = message;
  dom.toast.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.remove("visible"), durationMs);
}

function makeTurnToken(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function addNote(
  role: "user" | "agent" | "divider",
  text: string,
  opts?: Partial<
    Pick<
      StreamNote,
      | "subtext"
      | "aiRevision"
      | "images"
      | "userAttachments"
      | "plan"
      | "questionnaire"
      | "planPrompt"
      | "planSelectedObject"
      | "planUserAttachments"
      | "failedDiagnosis"
      | "failedIntent"
      | "aiErrorDiagnosis"
      | "retryAction"
      | "timeline"
      | "timelineDurationSec"
      | "timelineStatus"
      | "actionLabel"
      | "onAction"
      | "secondaryActionLabel"
      | "onSecondaryAction"
    >
  >,
): void {
  state.streamNotes.push({
    id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role,
    text,
    ...(opts?.subtext ? { subtext: opts.subtext } : {}),
    ...(opts?.aiRevision !== undefined ? { aiRevision: opts.aiRevision } : {}),
    ...(opts?.images?.length ? { images: opts.images } : {}),
    ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
    ...(opts?.plan ? { plan: opts.plan } : {}),
    ...(opts?.questionnaire ? { questionnaire: opts.questionnaire } : {}),
    ...(opts?.planPrompt ? { planPrompt: opts.planPrompt } : {}),
    ...(opts?.planSelectedObject ? { planSelectedObject: opts.planSelectedObject } : {}),
    ...(opts?.planUserAttachments?.length ? { planUserAttachments: opts.planUserAttachments } : {}),
    ...(opts?.failedDiagnosis ? { failedDiagnosis: opts.failedDiagnosis } : {}),
    ...(opts?.failedIntent ? { failedIntent: opts.failedIntent } : {}),
    ...(opts?.aiErrorDiagnosis ? { aiErrorDiagnosis: opts.aiErrorDiagnosis } : {}),
    ...(opts?.retryAction ? { retryAction: opts.retryAction } : {}),
    ...(opts?.timeline?.length ? { timeline: opts.timeline } : {}),
    ...(opts?.timelineDurationSec !== undefined ? { timelineDurationSec: opts.timelineDurationSec } : {}),
    ...(opts?.timelineStatus ? { timelineStatus: opts.timelineStatus } : {}),
    ...(opts?.actionLabel && opts?.onAction
      ? { actionLabel: opts.actionLabel, onAction: opts.onAction }
      : {}),
    ...(opts?.secondaryActionLabel && opts?.onSecondaryAction
      ? { secondaryActionLabel: opts.secondaryActionLabel, onSecondaryAction: opts.onSecondaryAction }
      : {}),
  });
  if (state.streamNotes.length > 40) {
    state.streamNotes.splice(0, state.streamNotes.length - 40);
  }
  renderStream();
}

function showWorkspaceEditConflict(snap: StudioProjectSnapshot, conflict: WorkspaceEditConflict): void {
  const { changedFiles, changedFileCount, reason } = conflict;
  const hiddenCount = changedFileCount - changedFiles.length;
  const files = changedFiles.length
    ? `涉及 ${changedFileCount} 个文件：${changedFiles.join("、")}${hiddenCount > 0 ? `，另有 ${hiddenCount} 个` : ""}。`
    : "";
  const title = reason === "sync_pending" ? "工作区待同步，本次操作已暂停。"
    : reason === "unverifiable" ? "无法确认工作区文件，本次操作已暂停。"
    : "检测到外部文件修改，本次操作已暂停。";
  const isCurrent = () => state.snapshot?.projectSessionId === snap.projectSessionId && !state.projectSwitching;
  const reveal = () => {
    if (isCurrent()) {
      void desktop.revealProjectInFolder({ workspaceDir: snap.workspaceDir }).catch((err) => {
        showToast(`无法显示项目目录：${err instanceof Error ? err.message : String(err)}`);
      });
    }
  };
  addNote("agent", title, {
    subtext: `${files}磁盘上的文件已保留。可打开项目目录，先备份外部修改。`,
    actionLabel: "打开项目目录",
    onAction: reveal,
    ...(reason !== "sync_pending" ? {
      secondaryActionLabel: "在代码中查看",
      onSecondaryAction: () => {
        if (!isCurrent()) return;
        const codePath = changedFiles.find((file) => /\.(?:[cm]?[jt]sx?|gd|json|md|txt|html|css)$/i.test(file));
        if (codePath) void jumpToCodeFile(codePath, snap.projectSessionId);
        else setActiveTab("code");
      },
    } : {}),
  });
  showToast(title, 4200);
}

function showWorkspaceRecoveryBackup(snap: StudioProjectSnapshot): void {
  const backupDir = snap.workspaceBackupDir;
  if (!backupDir) return;
  const backupPath = `${snap.workspaceDir.replace(/[/\\]$/, "")}/${backupDir}`;
  addNote("agent", "工作区已恢复同步，同步前的文件已保留。", {
    subtext: backupPath,
    actionLabel: "复制备份路径",
    onAction: () => void copyTextWithToast(backupPath, "工作区备份路径"),
  });
}

function syncWindowsTitlebarOverlayInset(): void {
  const nav = navigator as Navigator & {
    windowControlsOverlay?: {
      visible?: boolean;
      getTitlebarAreaRect?: () => { x: number; width: number };
      addEventListener?: (type: string, listener: () => void) => void;
    };
  };
  const rect = nav.windowControlsOverlay?.getTitlebarAreaRect?.();
  if (rect && rect.width > 0 && window.innerWidth > rect.width) {
    const rightInset = Math.max(120, Math.ceil(window.innerWidth - (rect.x + rect.width)) + 12);
    dom.appWindow.style.setProperty("--pm-win-overlay-right", `${rightInset}px`);
  }
}

async function applyTheme(theme: WorkbenchTheme): Promise<{ ok: boolean; theme: WorkbenchTheme }> {
  const res = await desktop.setWindowTheme({ theme });
  if (!res?.ok) {
    throw new Error(`Native window theme update failed for "${theme}"`);
  }
  state.theme = res.theme;
  dom.appWindow.setAttribute("data-theme", res.theme);
  dom.btnThemeToggle.textContent = res.theme === "dark" ? "暖白" : "暗色";
  codeEditor?.setTheme(res.theme);
  try {
    window.localStorage.setItem("pressmake.theme", res.theme);
  } catch {
    // ignore
  }
  return res;
}

function hasUsableStageBox(): boolean {
  if (state.activeTab !== "game") return false;
  const rect = dom.stageFrameBox.getBoundingClientRect();
  return rect.width >= 16 && rect.height >= 16 && getComputedStyle(dom.stageFrameBox).visibility === "visible";
}

function setActiveTab(tab: WorkbenchTab, refreshCode = true): void {
  state.activeTab = tab;
  dom.stagePane.dataset.activeTab = tab;
  if (tab !== "game") {
    setStageMoreOpen(false);
    cancelStageRecording();
  }
  if (tab !== "game" && mountingStage) {
    const { request, controller } = mountingStage;
    if (isCurrentMount(request)) state.pendingMount = request;
    controller.abort();
  }
  for (const btn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  const views: Record<WorkbenchTab, string> = {
    game: "view-game",
    tuning: "view-tuning",
    assets: "view-assets",
    code: "view-code",
    diff: "view-diff",
  };
  for (const [k, id] of Object.entries(views)) {
    el(id).classList.toggle("active", k === tab);
  }
  if (tab === "game" && state.pendingMount) {
    const deferred = state.pendingMount;
    window.requestAnimationFrame(() => {
      if (state.pendingMount !== deferred || !hasUsableStageBox()) return;
      state.pendingMount = null;
      void mountPreviewRequest(deferred).catch((err) => {
        if (isCurrentMount(deferred) && !/superseded/i.test(String(err))) {
          showToast(`预览启动失败：${err instanceof Error ? err.message : String(err)}`, 3600);
        }
      });
    });
  }
  if (tab === "assets") {
    void refreshWorkspaceMediaSection();
  }
  if (tab === "code" && refreshCode) {
    void refreshCodeExplorer();
  }
  if (tab === "diff") {
    void refreshDiffPanel();
  }
}

function formatSpecValue(value: number | boolean, unit?: string): string {
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, "");
  return unit ? `${rounded}${unit === "x" ? "x" : ` ${unit}`}` : rounded;
}

function isSyncPendingSnapshot(snap: StudioProjectSnapshot | null): boolean {
  if (!snap) return false;
  return state.workspaceSyncPending || Boolean(snap.syncState.pendingSyncSourceRev) ||
    snap.syncState.syncedCasVersion < snap.pointers.casVersion;
}

function syncDraftFromSnapshot(draft: Record<string, number | boolean> = {}): Record<string, number | boolean> {
  const cfg = state.snapshot?.config;
  state.draftValues = cfg ? { ...cfg.values } : {};
  state.dirtyKeys.clear();
  const { compatible, unapplied } = rebaseTuningDraft(draft, cfg?.specs ?? []);
  for (const [key, value] of Object.entries(compatible)) setDraftParam(key, value);
  return unapplied;
}

function setDraftParam(key: string, value: number | boolean): void {
  state.draftValues[key] = value;
  if (state.snapshot?.config?.values[key] === value) state.dirtyKeys.delete(key);
  else state.dirtyKeys.add(key);
}

function getEffectiveValue(key: string, fallback: number | boolean): number | boolean {
  const ab = stage.getAbState();
  if (ab?.active && ab.displayedConfigValues && key in ab.displayedConfigValues) {
    return ab.displayedConfigValues[key]!;
  }
  if (key in state.draftValues) return state.draftValues[key]!;
  if (state.snapshot?.config && key in state.snapshot.config.values) {
    return state.snapshot.config.values[key]!;
  }
  return fallback;
}

function getDirtyPatch(): Record<string, number | boolean> {
  const patch: Record<string, number | boolean> = {};
  for (const key of state.dirtyKeys) {
    if (key in state.draftValues) {
      patch[key] = state.draftValues[key]!;
    }
  }
  return patch;
}

function isAnyWriteRunning(): boolean {
  return state.isBootstrapping || state.isMutatingTurn;
}

function getEffectiveMediaCapabilities(): MediaCapabilitiesStatus {
  if (state.mediaCaps && Array.isArray(state.mediaCaps.providers) && state.mediaCaps.providers.length > 0) {
    return state.mediaCaps;
  }
  return buildFallbackMediaCapabilities(
    state.aiSettings,
    state.configuredProviders,
    state.codexStatus,
    state.claudeStatus,
  );
}

function getConnectedCustomLlmProviders(): CustomProviderConfig[] {
  return (state.aiSettings.customProviders ?? []).filter(
    (c) =>
      c.enabled !== false &&
      c.capabilities.includes("llm") &&
      (state.configuredProviders.includes(c.id) || isLoopbackBaseUrl(c.baseUrl)),
  );
}

function isAiReady(): boolean {
  return isAiReadyForSettings(state.aiSettings, state.configuredProviders);
}

function hasAnySwitcherCandidate(): boolean {
  if (isAiReady()) return true;
  if (
    state.configuredProviders.some(
      (id) =>
        state.aiSettings.providers?.[id]?.enabled !== false &&
        !(state.aiSettings.customProviders ?? []).some((c) => c.id === id && c.enabled === false),
    )
  ) {
    return true;
  }
  if (getConnectedCustomLlmProviders().length > 0) return true;
  if (state.aiSettings.codex.enabled || (state.codexStatus?.found && state.codexStatus.compatible && state.codexStatus.signedIn)) {
    return true;
  }
  if (state.aiSettings.claudeCode?.enabled || (state.claudeStatus?.found && state.claudeStatus.compatible && state.claudeStatus.signedIn)) {
    return true;
  }
  return false;
}

function isImageGenerationAvailable(): boolean {
  return getEffectiveMediaCapabilities().imageAvailable;
}

function isSpeechGenerationAvailable(): boolean {
  return getEffectiveMediaCapabilities().speechAvailable;
}

function formatCompactTokens(total: number): string {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k`;
  return String(total);
}

function resolveByokModelDisplayName(presetId: ByokPresetId, modelId: string): string {
  const catalog = state.byokModelsByPreset.get(presetId);
  const found = catalog?.models.find((m) => m.id === modelId);
  return found?.name ?? modelId;
}

function getActiveConversationModelSummary(): string {
  const ready = isAiReady();
  if (state.aiSettings.activeEngine === "codex-cli") {
    const modelId = state.aiSettings.codex.modelId || "Codex 默认模型";
    const codexFound = state.codexStatus?.models.find((m) => m.id === modelId);
    const modelLabel = codexFound?.displayName ?? modelId;
    const eff = state.aiSettings.codex.reasoningEffort;
    const effSuffix = eff ? ` · ${THINKING_SHORT_LABELS[eff] ?? eff}` : "";
    return state.aiSettings.codex.enabled
      ? `本机 Codex · ${modelLabel}${effSuffix}`
      : "本机 Codex（未开启）";
  }
  if (state.aiSettings.activeEngine === "claude-code") {
    const cc = state.aiSettings.claudeCode;
    const modelId = cc?.modelId || "Claude 默认模型";
    const found = state.claudeStatus?.models.find((m) => m.id === modelId);
    const modelLabel = found?.displayName ?? modelId;
    const eff = cc?.effort;
    const effSuffix = eff ? ` · ${THINKING_SHORT_LABELS[eff] ?? eff}` : "";
    return cc?.enabled ? `Claude Code · ${modelLabel}${effSuffix}` : "Claude Code（未开启）";
  }
  const custom = (state.aiSettings.customProviders ?? []).find(
    (c) => c.id === state.aiSettings.byok.providerId,
  );
  const preset = state.byokPresets.find((p) => p.id === state.aiSettings.byok.presetId);
  const label = custom?.displayName ?? preset?.displayName ?? state.aiSettings.byok.providerId;
  const modelLabel = custom
    ? state.customLlmModelsById.get(custom.id)?.models.find((m) => m.id === state.aiSettings.byok.modelId)?.name ??
      state.aiSettings.byok.modelId
    : resolveByokModelDisplayName(state.aiSettings.byok.presetId, state.aiSettings.byok.modelId);
  const tl = state.aiSettings.byok.thinkingLevel;
  const tlSuffix = tl ? ` · ${THINKING_SHORT_LABELS[tl] ?? tl}` : "";
  return ready ? `${label} · ${modelLabel}${tlSuffix}` : "未连接 AI · 点击设置";
}

const THINKING_SHORT_LABELS: Record<string, string> = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
};

function updateAiFooterChrome(): void {
  const ready = isAiReady();
  const canOpenSwitcher = hasAnySwitcherCandidate();
  dom.composerAiDot.className = ready ? "status-dot" : "status-dot amber";
  dom.composerAiCaret.classList.toggle("hidden", !canOpenSwitcher);
  dom.composerModeLabel.textContent = getActiveConversationModelSummary();
  dom.welcomeAiDot.className = ready ? "status-dot" : "status-dot amber";
  dom.welcomeAiText.textContent = ready
    ? `AI 已就绪 · ${getActiveConversationModelSummary()}`
    : "未连接 AI · 设置";

  const cost = state.snapshot?.costSummary;
  if (!cost || (cost.totalInputTokens === 0 && cost.totalOutputTokens === 0 && cost.imageGenerations === 0)) {
    const caps = getEffectiveMediaCapabilities();
    if (state.aiSettings.activeEngine === "codex-cli" && state.aiSettings.codex.enabled) {
      dom.composerCostLabel.textContent = caps.imageAvailable ? "本机 Codex · 生图已就绪" : "本机 Codex CLI";
    } else if (state.aiSettings.activeEngine === "claude-code" && state.aiSettings.claudeCode?.enabled) {
      dom.composerCostLabel.textContent = "本机 Claude Code CLI";
    } else if (caps.imageAvailable && caps.speechAvailable) {
      dom.composerCostLabel.textContent = "AI 生图 / 配音已就绪";
    } else if (caps.imageAvailable) {
      dom.composerCostLabel.textContent = "AI 生图已就绪";
    } else if (caps.speechAvailable) {
      dom.composerCostLabel.textContent = "AI 配音已就绪";
    } else {
      dom.composerCostLabel.textContent = "";
    }
  } else {
    const totalTok = cost.totalInputTokens + cost.totalOutputTokens;
    const parts: string[] = [];
    if (totalTok > 0) parts.push(`${formatCompactTokens(totalTok)} tokens`);
    if (cost.totalUsd > 0) parts.push(`$${cost.totalUsd.toFixed(4)}`);
    if (cost.imageGenerations > 0) parts.push(`生图 ${cost.imageGenerations}`);
    dom.composerCostLabel.textContent = parts.join(" · ");
  }
}

interface QuickSliderDescriptor {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  unit?: string;
}

const FALLBACK_QUICK_SPECS: readonly QuickSliderDescriptor[] = [
  { key: "turnRate", label: "舵向灵敏度", min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1, unit: "rad/s" },
  { key: "boostMultiplier", label: "冲刺倍率", min: 1.25, max: 2.2, step: 0.05, defaultValue: 1.65, unit: "x" },
];

function isBlankUninitializedProject(snap: StudioProjectSnapshot | null): boolean {
  return Boolean(snap && snap.project.skeletonId === "blank" && snap.pointers.previewRev === null);
}

function getQuickSliderSpecs(): QuickSliderDescriptor[] {
  if (!state.snapshot) return [...FALLBACK_QUICK_SPECS];
  const specs = state.snapshot.config?.specs ?? [];
  const numeric = specs
    .filter((s): s is Extract<typeof s, { type: "number" }> => s.type === "number")
    .slice(0, 3)
    .map((s) => ({
      key: s.key,
      label: s.label,
      min: s.min,
      max: s.max,
      step: s.step,
      defaultValue: s.defaultValue,
      ...(s.unit ? { unit: s.unit } : {}),
    }));
  if (numeric.length > 0) return numeric;
  return state.snapshot.config ? [] : [...FALLBACK_QUICK_SPECS];
}

function renderQuickSliders(disabled: boolean): void {
  const descriptors = getQuickSliderSpecs();
  if (descriptors.length === 0) {
    if (dom.quickSliders.dataset.sig !== "__empty__") {
      dom.quickSliders.dataset.sig = "__empty__";
      dom.quickSliders.innerHTML = "";
      const empty = document.createElement("span");
      empty.className = "quick-sliders-empty";
      empty.textContent = "暂无可调参数 · 对话生成或修改玩法后，这里会自动出现实时手感滑条";
      dom.quickSliders.appendChild(empty);
    }
    return;
  }
  const signature = descriptors.map((d) => `${d.key}:${d.min}:${d.max}:${d.step}`).join("|");
  if (dom.quickSliders.dataset.sig !== signature) {
    dom.quickSliders.dataset.sig = signature;
    dom.quickSliders.innerHTML = "";
    for (const d of descriptors) {
      const item = document.createElement("div");
      item.className = "quick-slider-item";
      const label = document.createElement("label");
      label.htmlFor = `quick-${d.key}`;
      label.textContent = d.label;
      const input = document.createElement("input");
      input.id = `quick-${d.key}`;
      input.type = "range";
      input.min = String(d.min);
      input.max = String(d.max);
      input.step = String(d.step);
      input.dataset.quickKey = d.key;
      const valSpan = document.createElement("span");
      valSpan.className = "val";
      valSpan.id = `quick-${d.key}-val`;
      input.addEventListener("input", () => {
        const nextVal = Number(input.value);
        valSpan.textContent = formatSpecValue(nextVal, d.unit);
        void handleLiveParamChange(d.key, nextVal);
      });
      item.append(label, input, valSpan);
      dom.quickSliders.appendChild(item);
    }
  }

  for (const d of descriptors) {
    const input = document.getElementById(`quick-${d.key}`) as HTMLInputElement | null;
    const valSpan = document.getElementById(`quick-${d.key}-val`);
    const curVal = Number(getEffectiveValue(d.key, d.defaultValue));
    if (input) {
      input.disabled = disabled;
      input.value = String(curVal);
    }
    if (valSpan) {
      valSpan.textContent = formatSpecValue(curVal, d.unit);
    }
  }
}

function updateStatusChrome(): void {
  updateCodeEditorChrome();
  renderDiagnosticsDrawer();
  renderStageConsoleDrawer();
  const snap = state.snapshot;
  const currentPreview = stage.getCurrentPreview();
  const ab = stage.getAbState();
  const inAb = Boolean(ab?.active);
  const bridgeMode = stage.getBridgeMode();
  const isLegacy = bridgeMode === "legacy";
  const syncPending = isSyncPendingSnapshot(snap);

  // Strictly reflect the ACTUAL mounted revision on stage (never lie "v1" while running draft rev=null!)
  const mountedRev = currentPreview ? currentPreview.revision : (snap?.pointers.previewRev ?? null);
  const hasDirty = !inAb && state.dirtyKeys.size > 0;
  const hasProject = Boolean(snap);
  const canCommit = Boolean(
    snap &&
      snap.pointers.previewRev !== null &&
      !isAnyWriteRunning() &&
      !inAb &&
      !syncPending &&
      !state.aiPreviewPending &&
      !snap.needsRepair,
  );

  dom.stagePane.dataset.hasProject = String(hasProject);
  dom.quickTuneStrip.classList.toggle("hidden", !hasProject);
  dom.topProjectName.textContent = snap ? snap.project.name : "Press Make";
  dom.topProjectEngine.textContent = snap ? engineDisplayName(snap.project.engineId) : "多引擎";
  const isGodot = snap?.project.engineId === "godot-4";
  dom.btnOpenInGodot.classList.toggle("hidden", !isGodot);
  dom.btnGodotSetup.classList.toggle("hidden", !isGodot);

  const isBlankPreV1 = isBlankUninitializedProject(snap);
  const chatOpsDisabled = !hasProject || isAnyWriteRunning() || state.projectSwitching;
  dom.btnChatCompact.disabled = chatOpsDisabled;
  dom.btnChatNew.disabled = chatOpsDisabled;
  dom.verBtn.disabled = !hasProject || (snap?.revisions.length ?? 0) === 0;
  dom.verBtnLabel.textContent = !hasProject ? "历史" : mountedRev !== null ? `v${mountedRev}` : isBlankPreV1 ? "空白" : "草稿";
  const quickDisabled = state.projectSwitching || state.isBootstrapping;
  for (const card of dom.welcomeQuickTemplates.querySelectorAll<HTMLButtonElement>("[data-quick-skeleton]")) {
    card.disabled = quickDisabled;
  }
  dom.btnStageRestart.disabled = !currentPreview;
  dom.btnStageFullscreen.disabled = !currentPreview;
  dom.btnStageFullscreen.classList.toggle("active", state.stageFullscreen);
  dom.btnLanPreview.disabled = !hasProject || (!currentPreview && snap?.pointers.previewRev === null);
  dom.btnLanPreview.classList.toggle("active", Boolean(state.lanPreview?.active));
  dom.btnCaptureCover.disabled = !currentPreview || state.coverCaptureBusy || state.projectSwitching;
  const recordingActive = Boolean(stageRecording?.started && !stageRecording.finalizing);
  const recordParent = stageRecording
    ? (state.stageFullscreen ? dom.btnExitFullscreen.parentElement! : dom.btnStageMore.parentElement!)
    : dom.stageMorePopover;
  if (dom.btnRecordClip.parentElement !== recordParent) {
    const before = recordParent === dom.stageMorePopover ? dom.btnConsoleToggle
      : state.stageFullscreen ? dom.btnExitFullscreen : dom.btnStageMore;
    recordParent.insertBefore(dom.btnRecordClip, before);
  }
  dom.btnRecordClip.disabled = state.projectSwitching || (stageRecording
    ? !recordingActive : !currentPreview);
  dom.btnRecordClip.classList.toggle("is-recording", recordingActive);
  dom.btnRecordClip.classList.toggle("fullscreen-record", Boolean(stageRecording && state.stageFullscreen));
  dom.btnRecordClip.textContent = recordingActive
    ? `停止录制 · ${formatRecordingTimer(state.stageRecordingSec)}`
    : stageRecording?.finalizing ? "正在保存录屏…" : stageRecording ? "正在启动录屏…" : "录制";
  dom.btnPickMode.disabled = !currentPreview || bridgeMode !== "connected";
  dom.btnExportZip.disabled =
    !hasProject || isAnyWriteRunning() || state.projectSwitching || syncPending || Boolean(snap?.needsRepair);
  if (dom.exportPopover.classList.contains("open")) {
    renderExportPopover();
  }
  dom.btnAbToggle.disabled =
    !snap || snap.revisions.length < 2 || isAnyWriteRunning() || syncPending;
  dom.btnAspectToggle.disabled = inAb;

  // Honest, creator-friendly status pill
  dom.stageStateDot.className = "status-dot";
  if (!snap) {
    dom.stageStateText.textContent = "准备就绪";
  } else if (snap.needsRepair) {
    dom.stageStateDot.classList.add("rose");
    dom.stageStateText.textContent = "需要修复";
  } else if (syncPending) {
    dom.stageStateDot.classList.add("rose");
    dom.stageStateText.textContent = "待恢复同步";
  } else if (inAb && ab) {
    dom.stageStateDot.classList.add("amber");
    dom.stageStateText.textContent = `对比中 · ${ab.showing} (v${ab.showing === "A" ? ab.revA : ab.revB})`;
  } else if (isAnyWriteRunning()) {
    dom.stageStateDot.classList.add("pulse");
    dom.stageStateText.textContent = state.activeTurnPhase
      ? `${state.activeTurnPhase}…`
      : "正在更新…";
  } else if (isBlankPreV1 && !currentPreview) {
    dom.stageStateDot.classList.add("amber");
    dom.stageStateText.textContent = "空白项目 · 待首版构建";
  } else if (state.aiPreviewPending) {
    dom.stageStateDot.classList.add("amber");
    dom.stageStateText.textContent = `v${snap.pointers.previewRev} 可试玩${mountedRev === null ? "" : ` · 当前 v${mountedRev}`}`;
  } else if (hasDirty || currentPreview?.isPrebuiltSample || mountedRev === null) {
    dom.stageStateDot.classList.add("amber");
    dom.stageStateText.textContent =
      mountedRev === null
        ? snap.pointers.previewRev !== null
          ? `试玩草稿（v${snap.pointers.previewRev} 已就绪）`
          : "试玩草稿"
        : `试玩草稿（基于 v${mountedRev}）`;
  } else {
    dom.stageStateText.textContent = `已保存 v${mountedRev}`;
  }

  dom.verBtnDot.className =
    syncPending || snap?.needsRepair
      ? "status-dot rose"
      : hasDirty || mountedRev === null
        ? "status-dot amber"
        : "status-dot";

  const showProgress = isAnyWriteRunning();
  dom.turnProgressBanner.classList.toggle("open", showProgress);
  if (showProgress) {
    dom.turnProgressLabel.textContent = state.activeTurnPhase
      ? `${state.activeTurnPhase}（当前游戏仍可继续试玩）`
      : "正在后台生成与检查，当前游戏仍可继续试玩…";
  }

  // Live tuning sliders stay ENABLED during background v1 bootstrap (`isBootstrapping`)!
  // Locked during read-only A/B compare, explicit mutation turn, or sync recovery!
  const canEditValues = Boolean(
    currentPreview && snap && !state.isMutatingTurn && !state.aiPreviewPending && !inAb && !syncPending && !snap.needsRepair,
  );
  const canLiveHotPatch = canEditValues && bridgeMode === "connected";
  renderQuickSliders(!canEditValues || isLegacy);

  if (inAb) {
    dom.tuningFootHint.textContent = "版本对比中：已锁定参数与视口，退出对比后恢复编辑";
  } else if (state.aiPreviewPending) {
    dom.tuningFootHint.textContent = `试玩 v${snap?.pointers.previewRev} 后可继续调参`;
  } else if (isLegacy) {
    dom.tuningFootHint.textContent = "旧版游戏暂不支持实时拖动生效，调完后点击保存即可应用";
  } else if (syncPending) {
    dom.tuningFootHint.textContent = "工作区同步尚未完成，重新打开项目即可自动恢复";
  } else if (canLiveHotPatch) {
    dom.tuningFootHint.textContent = "拖动滑条即刻在画面中生效，满意后保存为新版本";
  } else {
    dom.tuningFootHint.textContent = "保存后将自动试玩检查并生成新版本";
  }

  const nextRevNum = Math.max(0, ...(snap?.revisions.map((r) => r.revision) ?? [])) + 1;
  dom.btnQuickReset.disabled = !hasDirty || state.isMutatingTurn || state.aiPreviewPending || inAb || syncPending;
  dom.btnQuickSave.disabled = !hasDirty || !canCommit;
  dom.btnQuickSave.textContent = syncPending
    ? "待恢复"
    : inAb
      ? "对比中"
      : canCommit
        ? `保存为 v${nextRevNum}`
        : state.isBootstrapping
          ? "初始化中…"
          : "等待就绪";

  dom.btnFullReset.disabled = dom.btnQuickReset.disabled;
  dom.btnFullSave.disabled = dom.btnQuickSave.disabled;
  dom.btnFullSave.textContent = dom.btnQuickSave.textContent;

  dom.abBar.classList.toggle("open", inAb);
  dom.btnAbToggle.classList.toggle("active", inAb);
  if (inAb && ab) {
    dom.btnAbA.textContent = `A · v${ab.revA}`;
    dom.btnAbB.textContent = `B · v${ab.revB}`;
    dom.btnAbA.classList.toggle("active", ab.showing === "A");
    dom.btnAbB.classList.toggle("active", ab.showing === "B");
    dom.abSeedLabel.textContent = `同随机起点 · seed=${ab.seed}`;
  }

  renderBlankStageBanner();
  updateAiFooterChrome();
}

function engineDisplayName(engineId: string): string {
  if (engineId === "three-3d") return "Three.js 3D";
  if (engineId === "godot-4") return "Godot 4";
  return "Phaser 2D";
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "--";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)} 天前`;
  return new Date(ts).toLocaleDateString();
}

function renderRail(): void {
  dom.railProjects.innerHTML = "";
  const activeId = state.snapshot?.project.projectId;
  for (const proj of state.managedProjects.filter((p) => !p.missing).slice(0, 8)) {
    const btn = document.createElement("button");
    btn.className = "game-thumb";
    if (proj.projectId === activeId) btn.classList.add("active");
    btn.title = `${proj.name} · ${engineDisplayName(proj.engineId)} (${formatBytes(proj.diskBytes)})`;
    btn.textContent = (proj.name.trim()[0] || "S").toUpperCase();
    btn.addEventListener("click", () => {
      if (proj.projectId === state.snapshot?.project.projectId) return;
      void openProjectByPath(proj.workspaceDir);
    });
    dom.railProjects.appendChild(btn);
  }
  renderWelcomeRecents();
  if (dom.projectsHubModal.classList.contains("open")) {
    renderProjectsHubGrid();
  }
}

function renderWelcomeRecents(): void {
  const valid = state.managedProjects.filter((p) => !p.missing);
  dom.welcomeRecents.classList.toggle("hidden", valid.length === 0);
  if (valid.length === 0) return;
  dom.welcomeRecentsList.innerHTML = "";
  for (const proj of valid.slice(0, 4)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "welcome-recent-item";
    const meta = document.createElement("div");
    meta.className = "welcome-recent-meta";
    const nameEl = document.createElement("span");
    nameEl.className = "welcome-recent-name";
    nameEl.textContent = proj.name;
    const subEl = document.createElement("span");
    subEl.className = "welcome-recent-sub";
    const revStr = proj.previewRev ? `v${proj.previewRev}` : "草稿";
    subEl.textContent = `${engineDisplayName(proj.engineId)} · ${revStr} · ${formatBytes(proj.diskBytes)}`;
    meta.append(nameEl, subEl);
    btn.appendChild(meta);
    btn.addEventListener("click", () => void openProjectByPath(proj.workspaceDir));
    dom.welcomeRecentsList.appendChild(btn);
  }
}

function renderStoragePopoverSection(): void {
  const snap = state.snapshot;
  const usage = state.storageUsage;
  dom.bridgeCasSection.classList.toggle("hidden", !snap);
  if (!snap) return;
  if (!usage) {
    dom.bridgeCasSize.textContent = "统计中…";
    dom.bridgeCasDetail.textContent = "已自动节省重复文件空间（历史版本随时可回退）";
    dom.btnBridgePruneCache.disabled = true;
    return;
  }
  dom.bridgeCasSize.textContent = formatBytes(usage.totalBytes);
  dom.bridgeCasDetail.textContent = `历史快照 ${usage.sourceSnapshotCount} 个 · 构建缓存 ${usage.artifactCount} 份 · 可清理释放约 ${formatBytes(usage.reclaimableBytes)}`;
  dom.btnBridgePruneCache.disabled = isAnyWriteRunning();
}

async function refreshStorageUsage(): Promise<void> {
  const snap = state.snapshot;
  if (!snap) {
    state.storageUsage = null;
    renderStoragePopoverSection();
    return;
  }
  try {
    state.storageUsage = await desktop.getProjectStorageStats({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
  } catch {
    state.storageUsage = null;
  }
  renderStoragePopoverSection();
}

async function handlePruneProjectCache(): Promise<void> {
  const snap = state.snapshot;
  if (!snap || isAnyWriteRunning()) return;
  dom.btnBridgePruneCache.disabled = true;
  try {
    const res = await desktop.pruneProjectCache({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    state.storageUsage = res.usageAfter;
    renderStoragePopoverSection();
    await refreshManagedProjects();
    showToast(
      res.freedBytes > 0
        ? `已释放 ${formatBytes(res.freedBytes)} 缓存（所有历史版本仍可随时按需回退）`
        : "当前项目缓存已处于最精简状态",
      3600,
    );
  } catch (err) {
    showToast(`清理缓存失败：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    renderStoragePopoverSection();
  }
}

function openProjectsHub(): void {
  state.hubConfirmDeleteDir = null;
  state.hubRenamingProjectId = null;
  dom.projectsHubModal.classList.add("open");
  dom.projectsHubModal.setAttribute("aria-hidden", "false");
  renderProjectsHubGrid();
  void refreshManagedProjects().then(() => renderProjectsHubGrid());
}

function closeProjectsHub(): void {
  state.hubConfirmDeleteDir = null;
  state.hubRenamingProjectId = null;
  dom.projectsHubModal.classList.remove("open");
  dom.projectsHubModal.setAttribute("aria-hidden", "true");
}

function renderProjectsHubGrid(): void {
  const q = state.hubSearch.trim().toLowerCase();
  const filtered = state.managedProjects
    .filter((p) => {
      if (state.hubEngineFilter !== "all" && p.engineId !== state.hubEngineFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.workspaceDir.toLowerCase().includes(q) ||
        p.engineId.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      if (state.hubSort === "name") return a.name.localeCompare(b.name);
      if (state.hubSort === "size") return (b.diskBytes ?? 0) - (a.diskBytes ?? 0);
      return Date.parse(b.updatedAt || "0") - Date.parse(a.updatedAt || "0");
    });

  const totalBytes = state.managedProjects.reduce((acc, p) => acc + (p.diskBytes ?? 0), 0);
  dom.hubModalSub.textContent = `共 ${state.managedProjects.length} 个项目 · 总占用 ${formatBytes(totalBytes)} · 删除操作安全移入系统废纸篓`;

  dom.hubProjectGrid.innerHTML = "";
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "hub-empty";
    empty.textContent =
      state.managedProjects.length === 0
        ? "还没有游戏项目，点击右上角「+ 新建项目」创建 Phaser 2D、Three.js 3D 或 Godot 4 游戏吧。"
        : "没有匹配当前筛选条件的项目。";
    dom.hubProjectGrid.appendChild(empty);
    return;
  }

  const activeId = state.snapshot?.project.projectId;
  for (const proj of filtered) {
    const isActive = Boolean(activeId && proj.projectId === activeId && !proj.missing);
    const card = document.createElement("div");
    card.className = `proj-card${isActive ? " active" : ""}`;

    const cover = document.createElement("div");
    cover.className = "proj-cover";
    cover.setAttribute("data-engine", proj.engineId);
    if (proj.coverDataUrl) {
      const img = document.createElement("img");
      img.src = proj.coverDataUrl;
      img.alt = proj.name;
      cover.appendChild(img);
    }
    const badges = document.createElement("div");
    badges.className = "proj-cover-badges";
    const engineBadge = document.createElement("span");
    engineBadge.className = "proj-badge";
    engineBadge.textContent = engineDisplayName(proj.engineId);
    badges.appendChild(engineBadge);
    if (proj.missing) {
      const warn = document.createElement("span");
      warn.className = "proj-badge warn";
      warn.textContent = "目录已移动";
      badges.appendChild(warn);
    } else if (isActive) {
      const cur = document.createElement("span");
      cur.className = "proj-badge active";
      cur.textContent = "当前打开";
      badges.appendChild(cur);
    } else if (proj.isExternal) {
      const ext = document.createElement("span");
      ext.className = "proj-badge";
      ext.textContent = "外部目录";
      badges.appendChild(ext);
    }
    cover.appendChild(badges);
    card.appendChild(cover);

    const body = document.createElement("div");
    body.className = "proj-card-body";

    if (isActive && state.hubRenamingProjectId === proj.projectId) {
      const renameRow = document.createElement("div");
      renameRow.className = "proj-rename-row";
      const inp = document.createElement("input");
      inp.className = "text-field";
      inp.value = proj.name;
      inp.maxLength = 80;
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "primary-btn";
      saveBtn.textContent = "保存";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "outline-btn";
      cancelBtn.textContent = "取消";
      const commitRename = async () => {
        const nextName = inp.value.trim();
        if (!nextName || !state.snapshot) return;
        try {
          const updated = await desktop.renameProject({
            projectId: state.snapshot.project.projectId,
            projectSessionId: state.snapshot.projectSessionId,
            name: nextName,
          });
          if (state.snapshot?.projectSessionId !== updated.projectSessionId) return;
          setProjectSnapshot(updated);
          state.hubRenamingProjectId = null;
          updateStatusChrome();
          await refreshManagedProjects();
          showToast(`项目已重命名为「${nextName}」`);
        } catch (err) {
          showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
        }
      };
      saveBtn.addEventListener("click", () => void commitRename());
      cancelBtn.addEventListener("click", () => {
        state.hubRenamingProjectId = null;
        renderProjectsHubGrid();
      });
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") void commitRename();
        if (ev.key === "Escape") {
          state.hubRenamingProjectId = null;
          renderProjectsHubGrid();
        }
      });
      renameRow.append(inp, saveBtn, cancelBtn);
      body.appendChild(renameRow);
    } else {
      const title = document.createElement("div");
      title.className = "proj-card-title";
      title.textContent = proj.name;
      title.title = proj.name;
      body.appendChild(title);
    }

    const meta = document.createElement("div");
    meta.className = "proj-card-meta";
    const revSpan = document.createElement("span");
    revSpan.textContent = proj.previewRev
      ? `v${proj.previewRev}（共 ${proj.revisionCount ?? 1} 版）`
      : "尚未生成 v1";
    const sizeSpan = document.createElement("span");
    sizeSpan.textContent = `${formatBytes(proj.diskBytes)} · ${formatRelativeTime(proj.updatedAt)}`;
    meta.append(revSpan, sizeSpan);
    body.appendChild(meta);

    const pathEl = document.createElement("div");
    pathEl.className = "proj-card-path";
    pathEl.textContent = proj.workspaceDir;
    pathEl.title = proj.workspaceDir;
    body.appendChild(pathEl);

    if (state.hubConfirmDeleteDir === proj.workspaceDir) {
      const confirmRow = document.createElement("div");
      confirmRow.className = "proj-delete-confirm";
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "danger-btn";
      confirmBtn.textContent = proj.missing ? "确认移除记录" : "确认移入废纸篓";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "outline-btn";
      cancelBtn.textContent = "取消";
      confirmBtn.addEventListener("click", async () => {
        const closingActive = isActive && !state.projectSwitching &&
          state.snapshot?.project.projectId === proj.projectId;
        if (closingActive) {
          state.projectSwitching = true;
          resetWorkspacePanels();
        }
        try {
          const res = await desktop.deleteProject({
            workspaceDir: proj.workspaceDir,
            projectId: proj.projectId,
            mode: proj.missing ? "remove_recent" : "trash",
          });
          state.hubConfirmDeleteDir = null;
          if (res.closedActive) {
            await resetToNoProjectState();
          }
          await refreshManagedProjects();
          showToast(
            proj.missing
              ? `已从最近列表中移除「${proj.name}」`
              : `已将「${proj.name}」安全移入系统废纸篓`,
          );
        } catch (err) {
          showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 4200);
        } finally {
          if (closingActive) {
            state.projectSwitching = false;
            void refreshProjectSkills(state.snapshot);
            if (state.activeTab === "code") void refreshCodeExplorer();
            if (state.activeTab === "assets") void refreshWorkspaceMediaSection();
            updateStatusChrome();
          }
        }
      });
      cancelBtn.addEventListener("click", () => {
        state.hubConfirmDeleteDir = null;
        renderProjectsHubGrid();
      });
      confirmRow.append(confirmBtn, cancelBtn);
      body.appendChild(confirmRow);
    } else {
      const actions = document.createElement("div");
      actions.className = "proj-card-actions";
      if (proj.missing) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "danger-btn";
        removeBtn.textContent = "从列表移除";
        removeBtn.addEventListener("click", () => {
          state.hubConfirmDeleteDir = proj.workspaceDir;
          renderProjectsHubGrid();
        });
        actions.appendChild(removeBtn);
      } else {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = isActive ? "outline-btn" : "primary-btn";
        openBtn.textContent = isActive ? "继续编辑" : "打开";
        openBtn.addEventListener("click", () => {
          closeProjectsHub();
          if (!isActive) void openProjectByPath(proj.workspaceDir);
        });
        actions.appendChild(openBtn);

        if (isActive) {
          const renameBtn = document.createElement("button");
          renameBtn.type = "button";
          renameBtn.className = "outline-btn";
          renameBtn.textContent = "重命名";
          renameBtn.addEventListener("click", () => {
            state.hubRenamingProjectId = proj.projectId;
            renderProjectsHubGrid();
          });
          actions.appendChild(renameBtn);

          const pruneBtn = document.createElement("button");
          pruneBtn.type = "button";
          pruneBtn.className = "outline-btn";
          pruneBtn.textContent = "清理缓存";
          pruneBtn.addEventListener("click", () => void handlePruneProjectCache());
          actions.appendChild(pruneBtn);
        }

        const dupBtn = document.createElement("button");
        dupBtn.type = "button";
        dupBtn.className = "outline-btn";
        dupBtn.textContent = "克隆";
        dupBtn.addEventListener("click", async () => {
          dupBtn.disabled = true;
          try {
            const copyName = `${proj.name.slice(0, 68)} 副本`;
            await desktop.duplicateProject({
              sourceWorkspaceDir: proj.workspaceDir,
              newName: copyName,
            });
            await refreshManagedProjects();
            showToast(`已克隆为新项目「${copyName}」`);
          } catch (err) {
            showToast(`克隆失败：${err instanceof Error ? err.message : String(err)}`, 4200);
          } finally {
            dupBtn.disabled = false;
          }
        });
        actions.appendChild(dupBtn);

        const revealBtn = document.createElement("button");
        revealBtn.type = "button";
        revealBtn.className = "outline-btn";
        revealBtn.textContent = "显示目录";
        revealBtn.addEventListener("click", () => {
          void desktop.revealProjectInFolder({ workspaceDir: proj.workspaceDir }).catch((err) => {
            showToast(`打开目录失败：${err instanceof Error ? err.message : String(err)}`);
          });
        });
        actions.appendChild(revealBtn);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "danger-btn";
        delBtn.textContent = "删除";
        delBtn.addEventListener("click", () => {
          state.hubConfirmDeleteDir = proj.workspaceDir;
          renderProjectsHubGrid();
        });
        actions.appendChild(delBtn);
      }
      body.appendChild(actions);
    }

    card.appendChild(body);
    dom.hubProjectGrid.appendChild(card);
  }
}

const FALLBACK_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = [
  {
    skeletonId: "sunlit-cove",
    engineId: "phaser-2d",
    name: "Sunlit Cove",
    nameZh: "阳光海湾",
    genre: "航海竞速",
    aspect: "16:9",
    tagline: "驾驶双体帆船穿越金色航标环，权衡安全水道与 2× 礁石险道",
    defaultSceneId: "cove-main",
    palette: ["#0EA5E9", "#FFD166", "#FF6B6B"],
    highlights: ["实时手感滑条", "中途二选一升级"],
    starterPromptRecipes: [
      "在海面加入动态漩涡与连击加速特效，并在穿过航标环时触发金色粒子",
      "增加暴风雨夜航模式，给帆船加上探照灯光束和闪电氛围音效",
      "新增一种可拾取的磁铁道具，自动吸附附近 220px 内的航标环积分",
    ],
  },
  {
    skeletonId: "neon-survivor",
    engineId: "phaser-2d",
    name: "Neon Survivor",
    nameZh: "霓虹幸存者",
    genre: "弹幕割草",
    aspect: "16:9",
    tagline: "自动索敌射击 + 霓虹弹幕清屏 + 波次肉鸽升级",
    defaultSceneId: "neon-arena",
    palette: ["#0B1026", "#22D3EE", "#F43F5E"],
    highlights: ["自动索敌射击", "脉冲清屏大招"],
    starterPromptRecipes: [
      "新增追踪导弹与环绕激光盾两种升级技能，并加入第 3 波精英 Boss",
      "强化击杀顿帧、屏幕微震与像素数字飘字，让割草反馈更爽快",
      "加入地面能量补给箱，击破后掉落全屏磁铁或限时狂暴射速",
    ],
  },
  {
    skeletonId: "pixel-dash",
    engineId: "phaser-2d",
    name: "Pixel Dash",
    nameZh: "像素跃迁",
    genre: "横版跳跃",
    aspect: "16:9",
    tagline: "土狼时间 + 跳跃缓冲 + 空中冲刺的 3C 手感横版跑酷",
    defaultSceneId: "rooftop-run",
    palette: ["#1E1B4B", "#34D399", "#FBBF24"],
    highlights: ["土狼时间 & 缓冲", "空中冲刺穿障"],
    starterPromptRecipes: [
      "加入二段跳残影与踩踏弹跳弹簧垫，让屋顶连跳更流畅",
      "增加可收集的隐藏金色星币路线，并加入实时速通计时器与 S 级评价",
      "把视觉主题改成赛博雨夜像素都市，加入雨滴粒子和霓虹招牌",
    ],
  },
  {
    skeletonId: "gate-rush",
    engineId: "phaser-2d",
    name: "Gate Rush",
    nameZh: "算术军团",
    genre: "9:16 竖屏试玩",
    aspect: "9:16",
    tagline: "单指左右滑动穿过 +5 / ×2 蓝色增益门，壮大军团击溃终点 Boss",
    defaultSceneId: "gate-highway",
    palette: ["#0F172A", "#38BDF8", "#FB7185"],
    highlights: ["9:16 竖屏触控", "增益算术门"],
    starterPromptRecipes: [
      "加入可射击的红色炸药桶与金枪升级门，让前排士兵火力翻倍",
      "强化士兵增殖弹跳动画和 Boss 血条击退感，加上爽快数字弹出",
      "新增两段加速坡道与连胜倍率，适合打包成 2MB 内的单文件试玩广告",
    ],
  },
  {
    skeletonId: "skyward-drift",
    engineId: "three-3d",
    name: "Skyward Drift",
    nameZh: "云端滑翔 3D",
    genre: "3D 低多边形飞行",
    aspect: "16:9",
    tagline: "驾驶低多边形滑翔翼掠过浮空群岛，穿越金色气流环直抵圣殿",
    defaultSceneId: "sky-archipelago",
    palette: ["#1D4E89", "#7BDFF2", "#FFD166"],
    highlights: ["Three.js 3D 追尾视角", "3D 射线点击选中"],
    starterPromptRecipes: [
      "给滑翔翼添加双翼气流尾迹拖尾与穿过金环时的镜头速度线爆发",
      "新增黄昏金色晚霞光照预设与浮空风车岛装饰模型",
      "增加高空加速环链，连续穿过 3 个气流环触发超级俯冲倍率",
    ],
  },
  {
    skeletonId: "voxel-arena",
    engineId: "three-3d",
    name: "Voxel Arena",
    nameZh: "方块防御 3D",
    genre: "3D 方块塔防竞技",
    aspect: "16:9",
    tagline: "驾驶方格机甲巡防浮空要塞，自动激光与脉冲震荡守护星核",
    defaultSceneId: "voxel-bastion",
    palette: ["#0F172A", "#38BDF8", "#FB7185"],
    highlights: ["等距 3D 浮空要塞", "自动激光 + 脉冲"],
    starterPromptRecipes: [
      "新增可在要塞四角部署的自动炮塔与第 3 波巨型体素母舰 Boss",
      "加入击毁无人机时的体素方块爆裂碎片特效和连击能量条",
      "增加护盾充能水晶拾取物与机甲冲刺残影，提升 3D 战斗打击感",
    ],
  },
  {
    skeletonId: "lantern-hopper",
    engineId: "godot-4",
    name: "Lantern Hopper",
    nameZh: "灯笼跳跃",
    genre: "Godot 4 动作",
    aspect: "16:9",
    tagline: "原生 Godot 4.3+ GDScript 示例，支持本地 Godot 编辑器双向协作",
    defaultSceneId: "lantern-main",
    palette: ["#1E1B4B", "#F59E0B", "#EC4899"],
    highlights: ["纯 GDScript 工程", "17 MB Web 模板"],
    starterPromptRecipes: [
      "给灯笼主角增加跳跃蓄力缩放动画与落地萤火虫粒子特效",
      "新增移动浮木平台与高分连跳奖励机制",
      "加入夜空渐变背景与收集灯笼时的清脆风铃音阶递增",
    ],
  },
];

export function resolveTemplatesForEngine(
  catalog: readonly StudioEngineCatalogItem[],
  engineId: "phaser-2d" | "three-3d" | "godot-4",
): StudioTemplateCatalogItem[] {
  const matched = catalog.find((e) => e.engineId === engineId);
  if (matched?.templates && matched.templates.length > 0) {
    return [...matched.templates];
  }
  return FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === engineId);
}

export function findCatalogTemplateBySkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): StudioTemplateCatalogItem | undefined {
  if (!skeletonId || skeletonId === "blank") return undefined;
  for (const engine of catalog) {
    const found = engine.templates?.find((t) => t.skeletonId === skeletonId);
    if (found) return found;
  }
  return FALLBACK_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
}

export function resolveStarterPromptRecipes(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): string[] {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  if (tpl && tpl.starterPromptRecipes.length > 0) {
    return [...tpl.starterPromptRecipes];
  }
  return [
    "设计一个像素风俯视角地牢冒险游戏，带自动攻击、宝箱掉落与 3 个关卡",
    "做一个 9:16 竖屏节奏躲避小游戏，单指滑动控制角色并配清脆合成音效",
    "创建一个 Three.js 3D 低多边形赛道竞速游戏，带加速垫与计时排行榜",
  ];
}

export function applyStarterPrompt(draft: string, prompt: string, recipes: readonly string[]): string {
  const trimmed = draft.trim();
  if (!trimmed || recipes.includes(trimmed)) return prompt;
  if (draft.split("\n").some((line) => line.trim() === prompt)) return draft;
  return draft + (draft.endsWith("\n") ? "" : "\n") + prompt;
}

export function isPortraitSkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): boolean {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  return tpl?.aspect === "9:16";
}

function applyStageAspectForSkeleton(skeletonId?: string): void {
  const portrait = isPortraitSkeleton(state.engineCatalog, skeletonId);
  state.mobileAspect = portrait;
  dom.stageFrameBox.classList.toggle("mobile-aspect", portrait);
  dom.btnAspectToggle.classList.toggle("active", portrait);
}

function getDefaultNewProjectName(
  engineId: "phaser-2d" | "three-3d" | "godot-4",
  mode: "blank" | "template",
  skeletonId?: string,
): string {
  const matched = state.engineCatalog.find((e) => e.engineId === engineId);
  if (mode === "blank") {
    if (matched?.blankProjectName) return matched.blankProjectName;
    if (engineId === "three-3d") return "My 3D Game";
    if (engineId === "godot-4") return "My Godot Game";
    return "My 2D Game";
  }
  const tpl = findCatalogTemplateBySkeleton(state.engineCatalog, skeletonId);
  if (tpl && tpl.engineId === engineId) return tpl.name;
  if (matched?.defaultProjectName) return matched.defaultProjectName;
  if (engineId === "three-3d") return "Skyward Drift";
  if (engineId === "godot-4") return "Lantern Hopper";
  return "Sunlit Cove";
}

function renderNewProjectEngineCards(): void {
  const catalog: StudioEngineCatalogItem[] = state.engineCatalog.length
    ? state.engineCatalog
    : [
        {
          engineId: "phaser-2d",
          displayName: "Phaser 2D",
          tagline: "内置 4 款可玩 2D 模板（航海/割草/横版跑酷/9:16 试玩），免 Key 试玩调参",
          defaultSkeletonId: "sunlit-cove",
          defaultProjectName: "Sunlit Cove",
          blankSkeletonId: "blank",
          blankProjectName: "My 2D Game",
          blankTagline: "纯净 Phaser 3 空白画布骨架，无预设玩法与素材，适合从零创作",
          requiresLocalRuntime: false,
          templates: FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === "phaser-2d"),
        },
        {
          engineId: "three-3d",
          displayName: "Three.js 3D",
          tagline: "内置 2 款 3D 可玩模板（云端滑翔 / 方块防御），支持 3D 点选与实时调参",
          defaultSkeletonId: "skyward-drift",
          defaultProjectName: "Skyward Drift",
          blankSkeletonId: "blank",
          blankProjectName: "My 3D Game",
          blankTagline: "纯净 Three.js WebGL 空白场景骨架，无预设关卡，自由搭建 3D 玩法",
          requiresLocalRuntime: false,
          templates: FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === "three-3d"),
        },
        {
          engineId: "godot-4",
          displayName: "Godot 4",
          tagline: "内置 Lantern Hopper 示例（需本机 Godot 4.3+ 与 17 MB Web 模板）",
          defaultSkeletonId: "lantern-hopper",
          defaultProjectName: "Lantern Hopper",
          blankSkeletonId: "blank",
          blankProjectName: "My Godot Game",
          blankTagline: "纯净 Godot 4.3+ Compatibility 空白工程，随时用 AI 或本地 Godot 编辑",
          requiresLocalRuntime: true,
          templates: FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === "godot-4"),
        },
      ];

  for (const btn of dom.newProjStarterGrid.querySelectorAll<HTMLButtonElement>("[data-starter-mode]")) {
    const selected = btn.dataset.starterMode === state.newProjStarterMode;
    btn.classList.toggle("selected", selected);
    btn.setAttribute("aria-pressed", String(selected));
  }

  const isBlank = state.newProjStarterMode === "blank";
  const engineTemplates = resolveTemplatesForEngine(catalog, state.newProjEngineId);
  if (!engineTemplates.some((t) => t.skeletonId === state.newProjSkeletonId)) {
    state.newProjSkeletonId = engineTemplates[0]?.skeletonId ?? "sunlit-cove";
  }

  dom.inpNewProjName.placeholder = `例如：${getDefaultNewProjectName(state.newProjEngineId, state.newProjStarterMode, state.newProjSkeletonId)}`;
  el("new-proj-template-badge").textContent = isAiReady() ? "可试玩" : "推荐入门";
  el("new-proj-engine-label").textContent = isBlank ? "选择游戏引擎" : "按引擎筛选";

  dom.newProjEngineGrid.innerHTML = "";
  dom.newProjEngineGrid.classList.toggle("template-engine-filters", !isBlank);
  const templates = catalog.flatMap((item) => resolveTemplatesForEngine(catalog, item.engineId));
  if (!isBlank) {
    const filters = [
      { id: "all" as const, label: `全部 (${templates.length})` },
      ...catalog.map((item) => ({
        id: item.engineId,
        label: `${item.displayName} (${resolveTemplatesForEngine(catalog, item.engineId).length})`,
      })),
    ];
    for (const { id, label } of filters) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.templateEngine = id;
      const active = state.newProjTemplateFilter === id;
      btn.className = `filter-pill${active ? " active" : ""}`;
      btn.setAttribute("aria-pressed", String(active));
      btn.textContent = label;
      btn.addEventListener("click", () => {
        if (active) return;
        state.newProjTemplateFilter = id;
        if (id !== "all" && state.newProjEngineId !== id) {
          state.newProjEngineId = id;
          state.newProjSkeletonId = resolveTemplatesForEngine(catalog, id)[0]?.skeletonId ?? "sunlit-cove";
          if (!state.newProjNameEdited) {
            dom.inpNewProjName.value = getDefaultNewProjectName(id, "template", state.newProjSkeletonId);
          }
        }
        renderNewProjectEngineCards();
        dom.newProjEngineGrid.querySelector<HTMLButtonElement>(`[data-template-engine="${id}"]`)?.focus();
      });
      dom.newProjEngineGrid.appendChild(btn);
    }
  }
  for (const item of isBlank ? catalog : []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `engine-card${state.newProjEngineId === item.engineId ? " selected" : ""}`;
    let badgeText = "零依赖";
    if (item.engineId === "godot-4") {
      if (state.godotStatus?.available) badgeText = `Godot ${state.godotStatus.version ?? "4"} 已就绪`;
      else if (state.godotStatus?.found && state.godotStatus.problem === null) badgeText = "缺 17MB 模板";
      else badgeText = "需本机 Godot 4.3+";
    }
    const head = document.createElement("div");
    head.className = "engine-card-head";
    const nameSpan = document.createElement("span");
    nameSpan.className = "engine-card-name";
    nameSpan.textContent = item.displayName;
    const badgeSpan = document.createElement("span");
    badgeSpan.className = "secret-badge";
    badgeSpan.textContent = badgeText;
    head.append(nameSpan, badgeSpan);
    const descSpan = document.createElement("span");
    descSpan.className = "engine-card-desc";
    descSpan.textContent = item.blankTagline ?? item.tagline;
    btn.append(head, descSpan);
    btn.addEventListener("click", () => {
      if (state.newProjEngineId === item.engineId) return;
      state.newProjEngineId = item.engineId;
      const nextTemplates = resolveTemplatesForEngine(catalog, item.engineId);
      state.newProjSkeletonId = nextTemplates[0]?.skeletonId ?? item.defaultSkeletonId;
      if (!state.newProjNameEdited) {
        dom.inpNewProjName.value = getDefaultNewProjectName(
          item.engineId,
          state.newProjStarterMode,
          state.newProjSkeletonId,
        );
      }
      renderNewProjectEngineCards();
    });
    dom.newProjEngineGrid.appendChild(btn);
  }

  dom.newProjTemplateSection.classList.toggle("hidden", isBlank);
  dom.newProjTemplateGrid.innerHTML = "";
  if (!isBlank) {
    const filter = state.newProjTemplateFilter;
    const visibleTemplates = filter === "all" ? templates : resolveTemplatesForEngine(catalog, filter);
    el("new-proj-template-count").textContent = `${visibleTemplates.length} 套 · 支持实时调参`;
    for (const tpl of visibleTemplates) {
      const card = document.createElement("button");
      card.type = "button";
      card.dataset.skeletonId = tpl.skeletonId;
      card.className = `template-card${state.newProjSkeletonId === tpl.skeletonId ? " selected" : ""}`;
      card.setAttribute("aria-pressed", String(state.newProjSkeletonId === tpl.skeletonId));
      if (tpl.palette[0]) {
        card.style.setProperty("--tpl-accent", tpl.palette[0]);
      }

      const top = document.createElement("div");
      top.className = "template-card-top";
      const title = document.createElement("span");
      title.className = "template-card-title";
      title.textContent = `${tpl.nameZh} · ${tpl.name}`;
      const badges = document.createElement("div");
      badges.className = "template-card-badges";
      const genrePill = document.createElement("span");
      genrePill.className = "template-genre-pill";
      genrePill.textContent = tpl.genre;
      badges.appendChild(genrePill);
      if (!tpl.genre.includes(tpl.aspect)) {
        const aspectPill = document.createElement("span");
        aspectPill.className = `template-aspect-pill${tpl.aspect === "9:16" ? " portrait" : ""}`;
        aspectPill.textContent = tpl.aspect;
        badges.appendChild(aspectPill);
      }
      top.append(title, badges);

      const desc = document.createElement("span");
      desc.className = "template-card-desc";
      desc.textContent = tpl.tagline;

      const meta = document.createElement("div");
      meta.className = "template-card-meta";
      const engineTag = document.createElement("span");
      engineTag.className = "template-aspect-pill";
      engineTag.textContent = tpl.engineId === "godot-4" && !state.godotStatus?.available
        ? "需本机 Godot 4.3+ 与 Web 模板"
        : engineDisplayName(tpl.engineId);
      const dots = document.createElement("span");
      dots.className = "template-palette-dots";
      for (const hex of tpl.palette) {
        const dot = document.createElement("span");
        dot.className = "template-palette-dot";
        dot.style.background = hex;
        dots.appendChild(dot);
      }
      meta.append(engineTag, dots);

      card.append(top, desc, meta);
      card.addEventListener("click", () => {
        state.newProjEngineId = tpl.engineId;
        state.newProjSkeletonId = tpl.skeletonId;
        if (!state.newProjNameEdited) {
          dom.inpNewProjName.value = tpl.name;
        }
        renderNewProjectEngineCards();
        dom.newProjTemplateGrid.querySelector<HTMLButtonElement>(".template-card.selected")?.focus();
      });
      dom.newProjTemplateGrid.appendChild(card);
    }
  }

  const activeTpl = engineTemplates.find((t) => t.skeletonId === state.newProjSkeletonId);
  dom.newProjFootHint.textContent = isBlank
    ? state.newProjEngineId === "godot-4"
      ? "从本机 Godot 4.3+ 编辑器或已连接的 AI 开始创作。"
      : isAiReady()
        ? "用对话或代码从零创作。"
        : "空白项目可用代码编辑。首次体验推荐选择演示模板，开玩和调参都无需连接 AI。"
    : state.newProjEngineId === "godot-4"
      ? "Lantern Hopper 需要本机 Godot 4.3+。创建后可在应用内下载 Web 模板。"
      : activeTpl?.aspect === "9:16"
        ? `已选「${activeTpl.nameZh}」（9:16 竖屏），创建后自动切换竖屏舞台并支持单文件试玩导出`
        : `已选「${activeTpl?.nameZh ?? "演示模板"}」，创建后即可立刻开玩并实时调手感`;
}

function updateNewProjectLocationUi(): void {
  dom.radLocManaged.checked = !state.newProjUseCustomDir;
  dom.radLocCustom.checked = state.newProjUseCustomDir;
  dom.btnPickNewProjDir.classList.toggle("hidden", !state.newProjUseCustomDir);
  if (state.newProjUseCustomDir) {
    dom.inpNewProjDir.value = state.newProjCustomDir;
    dom.inpNewProjDir.placeholder = "点击右侧选择一个空文件夹（可在系统弹窗内新建目录）";
    dom.newProjLocSummary.textContent = state.newProjCustomDir
      ? `自定义目录：${state.newProjCustomDir}`
      : "自定义目录（待选择）";
  } else {
    dom.inpNewProjDir.value = state.desktopInfo?.managedProjectsRoot ?? "Documents/PressMakeProjects";
    dom.newProjLocSummary.textContent = "默认项目目录（点击可修改）";
  }
}

let newProjectModalRequest = 0;

async function openNewProjectModal(
  initialEngine?: "phaser-2d" | "three-3d" | "godot-4",
  initialMode: "blank" | "template" = isAiReady() ? "blank" : "template",
): Promise<void> {
  const request = ++newProjectModalRequest;
  closeProjectsHub();
  if (state.engineCatalog.length === 0) {
    const catalog = await desktop.listEngineCatalog().catch(() => []);
    if (request !== newProjectModalRequest) return;
    state.engineCatalog = catalog;
  }
  state.newProjStarterMode = initialMode;
  state.newProjEngineId = initialEngine ?? "phaser-2d";
  state.newProjTemplateFilter = initialEngine ?? "all";
  const initialTemplates = resolveTemplatesForEngine(state.engineCatalog, state.newProjEngineId);
  state.newProjSkeletonId = initialTemplates[0]?.skeletonId ?? "sunlit-cove";
  state.newProjNameEdited = false;
  state.newProjUseCustomDir = false;
  state.newProjCustomDir = "";
  dom.inpNewProjName.value = getDefaultNewProjectName(
    state.newProjEngineId,
    state.newProjStarterMode,
    state.newProjSkeletonId,
  );
  updateNewProjectLocationUi();
  renderNewProjectEngineCards();
  dom.newProjectModal.classList.add("open");
  dom.newProjectModal.setAttribute("aria-hidden", "false");
  void refreshGodotStatus().then(() => {
    if (request === newProjectModalRequest) renderNewProjectEngineCards();
  });
}

function closeNewProjectModal(): void {
  newProjectModalRequest += 1;
  dom.newProjectModal.classList.remove("open");
  dom.newProjectModal.setAttribute("aria-hidden", "true");
}

function renderGodotUi(): void {
  const st = state.godotStatus;
  const inst = state.godotInstall;
  const isRunning = inst.state === "running";
  const pct =
    inst.totalBytes > 0 ? Math.min(100, Math.round((inst.receivedBytes / inst.totalBytes) * 100)) : 0;

  if (!st) {
    dom.godotStatusTitle.textContent = "正在检测本机 Godot 4…";
    dom.godotStatusDetail.textContent = "支持 macOS 应用目录 / Homebrew 及 Windows Release / WinGet / Scoop / Steam 自动发现。";
    dom.godotTplBadge.textContent = "检测中";
  } else if (!st.found) {
    dom.godotStatusTitle.textContent = "未检测到本机 Godot 4.3+";
    dom.godotStatusDetail.textContent = st.details ?? "请安装标准版 Godot 4.3+ 或点击「浏览」指定可执行文件。";
    dom.godotTplBadge.textContent = "未安装 Godot";
  } else if (st.problem !== null) {
    dom.godotStatusTitle.textContent = `检测到不兼容版本 · Godot ${st.version ?? ""}`;
    dom.godotStatusDetail.textContent = st.details ?? "请使用 Godot 4.3+ 标准版（非 .NET/Mono）。";
    dom.godotTplBadge.textContent = "版本不兼容";
  } else if (st.webTemplatesInstalled) {
    dom.godotStatusTitle.textContent = `已就绪 · Godot ${st.version ?? "4"}`;
    dom.godotStatusDetail.textContent = `可执行文件：${st.executablePath ?? ""}${st.selfContained ? "（便携模式）" : ""}`;
    dom.godotTplBadge.textContent = "已安装";
    dom.godotTplDetail.textContent = `模板目录：${st.templatesFolder ?? ""}`;
  } else {
    dom.godotStatusTitle.textContent = `已检测到 Godot ${st.version ?? "4"}（待下载 Web 模板）`;
    dom.godotStatusDetail.textContent = `可执行文件：${st.executablePath ?? ""}`;
    dom.godotTplBadge.textContent = isRunning ? "下载中" : "未安装";
    dom.godotTplDetail.textContent = `将通过 HTTP Range 仅提取约 17 MB 单线程 Web 模板到：${st.templatesFolder ?? ""}`;
  }

  dom.godotTplProgressWrap.classList.toggle("hidden", !isRunning && inst.state !== "failed");
  dom.godotStageProgressWrap.classList.toggle("hidden", !isRunning && inst.state !== "failed");
  dom.godotTplProgressFill.style.width = `${pct}%`;
  dom.godotStageProgressFill.style.width = `${pct}%`;
  const progText = isRunning
    ? inst.totalBytes > 0
      ? `正在下载 ${inst.currentFile ?? "Web 模板"}：${formatBytes(inst.receivedBytes)} / ${formatBytes(inst.totalBytes)} (${pct}%)`
      : "正在解析官方模板索引（HTTP Range）…"
    : inst.state === "failed"
      ? `下载失败：${inst.error ?? "请检查网络或代理设置"}`
      : "";
  dom.godotTplProgressText.textContent = progText;
  dom.godotStageProgressText.textContent = progText;

  const canInstall = Boolean(st?.found && st.problem === null && !st.webTemplatesInstalled && !isRunning);
  dom.btnGodotInstallTpl.disabled = !canInstall;
  dom.btnGodotCancelTpl.classList.toggle("hidden", !isRunning);
  updateSettingsNavBadges();

  // Stage setup overlay (only shown for Godot 4 project when no preview is mounted yet;
  // for a blank Godot 4 project, show it only when Godot runtime or Web templates still need setup!)
  const snap = state.snapshot;
  const isBlankGodot = isBlankUninitializedProject(snap) && snap?.project.engineId === "godot-4";
  const showStageBanner = Boolean(
    snap &&
      snap.project.engineId === "godot-4" &&
      !stage.getCurrentPreview() &&
      (!isBlankGodot || !st?.available || isRunning),
  );
  dom.godotStageBanner.classList.toggle("hidden", !showStageBanner);
  if (showStageBanner) {
    dom.godotStageBadge.textContent = st?.version ? `Godot ${st.version}` : "Godot 4";
    if (state.isBootstrapping) {
      dom.godotStageTitle.textContent = "正在通过本机 Godot 导出并自动试玩 v1…";
      dom.godotStageDesc.textContent = "首次导出会执行 60 帧无头检查与单线程 Web 构建，随后立即在右侧舞台呈现。";
    } else if (!st?.found || st.problem !== null) {
      dom.godotStageTitle.textContent = "请先关联本机 Godot 4.3+ 标准版";
      dom.godotStageDesc.textContent =
        st?.details ?? "未检测到本机 Godot 4.3+，请点击下方「配置 Godot 路径」指定应用或可执行文件。";
    } else if (!st.webTemplatesInstalled) {
      dom.godotStageTitle.textContent = `已找到 Godot ${st.version ?? "4"} · 点击下载 17 MB Web 模板`;
      dom.godotStageDesc.textContent = isBlankGodot
        ? "下载约 17 MB 的单线程 Web 模板后，即可在 Press Make 舞台中自动导出与试玩你的 Godot 4 游戏。"
        : "只需下载约 17 MB 的单线程 Web 模板（无需 1 GB 完整包），完成后立即自动构建并试玩 Lantern Hopper。";
    } else {
      dom.godotStageTitle.textContent = `Godot ${st.version ?? "4"} 与 Web 模板已就绪`;
      dom.godotStageDesc.textContent = "点击「构建并试玩 v1」运行 60 帧脚本检查与 Web 导出，即可在舞台中直接试玩与调参。";
    }
    dom.btnGodotStageInstall.classList.toggle("hidden", !canInstall);
    dom.btnGodotStageCancel.classList.toggle("hidden", !isRunning);
    dom.btnGodotStageRebuild.classList.toggle("hidden", isBlankGodot);
    dom.btnGodotStageRebuild.disabled = !st?.available || isAnyWriteRunning();
  }
  renderBlankStageBanner();
}

function renderBlankStageBanner(): void {
  const snap = state.snapshot;
  const godotBannerVisible = !dom.godotStageBanner.classList.contains("hidden");
  const show = Boolean(
    isBlankUninitializedProject(snap) && !stage.getCurrentPreview() && !godotBannerVisible,
  );
  dom.blankStageBanner.classList.toggle("hidden", !show);
  if (show && snap) {
    dom.blankStageTitle.textContent = `${snap.project.name} · 空白项目已就绪`;
    dom.blankStageBadge.textContent = `${engineDisplayName(snap.project.engineId)} · 空白`;
    dom.blankStageDesc.textContent = isAnyWriteRunning()
      ? `正在${state.activeTurnPhase ?? "生成首版游戏"}… 完成后将自动通过双视口试玩并保存为 v1。`
      : "这是一个纯净的空白项目，没有预设游戏玩法或锁定规则。在左侧直接告诉 AI 你想做什么游戏（推荐先用 Plan 模式规划方案），或切到「代码」页开始编写；首版构建并通过双视口自动试玩后将自动保存为 v1 并呈现在此舞台。";
    dom.btnBlankStartAi.disabled = isAnyWriteRunning();
    dom.btnBlankStartPlan.disabled = isAnyWriteRunning();
    dom.btnBlankOpenCode.disabled = isAnyWriteRunning();
  }
}

async function refreshGodotStatus(overridePath?: string): Promise<GodotEnvironmentStatus | null> {
  try {
    return await requestGodotStatus(
      async () => {
        const [status, installStatus] = await Promise.all([
          desktop.probeGodotStatus(overridePath !== undefined ? { godotPath: overridePath } : undefined),
          desktop.getGodotTemplateInstallStatus().catch(() => null),
        ]);
        return { ...status, installStatus };
      },
      ({ installStatus, ...status }) => {
        state.godotStatus = status;
        if (overridePath === undefined && document.activeElement !== dom.inpGodotPath) {
          dom.inpGodotPath.value = status.configuredPath;
        }
        if (installStatus) state.godotInstall = installStatus;
        renderGodotUi();
      },
    );
  } catch {
    return null;
  }
}

function saveGodotPath(godotPath: string): Promise<GodotEnvironmentStatus | null> {
  return requestGodotStatus(() => desktop.saveGodotPath({ godotPath }), (status) => {
    state.godotStatus = status;
    renderGodotUi();
  });
}

function stopGodotInstallPolling(): void {
  if (godotInstallPollTimer) {
    clearInterval(godotInstallPollTimer);
    godotInstallPollTimer = null;
  }
}

function startGodotInstallPolling(): void {
  stopGodotInstallPolling();
  godotInstallPollTimer = setInterval(() => {
    void desktop.getGodotTemplateInstallStatus().then(async (inst) => {
      state.godotInstall = inst;
      renderGodotUi();
      if (inst.state !== "running") {
        stopGodotInstallPolling();
        const st = await refreshGodotStatus();
        if (inst.state === "done" && st?.available) {
          showToast("Godot Web 导出模板安装完成！");
          if (
            state.snapshot?.project.engineId === "godot-4" &&
            state.snapshot.project.skeletonId !== "blank" &&
            state.snapshot.pointers.previewRev === null &&
            !isAnyWriteRunning()
          ) {
            await runBackgroundV1Bootstrap(state.snapshot);
          }
        }
      }
    });
  }, 450);
}

async function handleStartGodotTemplateInstall(): Promise<void> {
  try {
    const inst = await desktop.installGodotWebTemplates();
    state.godotInstall = inst;
    renderGodotUi();
    if (inst.state === "running") {
      startGodotInstallPolling();
    } else if (inst.state === "done") {
      await refreshGodotStatus();
      showToast("Godot Web 导出模板已就绪");
    }
  } catch (err) {
    showToast(`启动下载失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function handleCancelGodotTemplateInstall(): Promise<void> {
  stopGodotInstallPolling();
  state.godotInstall = await desktop.cancelGodotTemplateInstall().catch(() => state.godotInstall);
  renderGodotUi();
  showToast("已取消 Web 模板下载");
}

async function handleOpenProjectInGodot(): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.project.engineId !== "godot-4") return;
  try {
    await desktop.openProjectInGodot({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    showToast("已在本地 Godot 编辑器中打开当前项目");
  } catch (err) {
    showToast(`打开 Godot 失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

function renderGuardrailsSection(): void {
  dom.guardrailsList.innerHTML = "";
  const snap = state.snapshot;
  const rules = snap?.constraints?.lockedRules ?? [];
  const canSaveInstructions = Boolean(
    snap?.constraints && !snap.needsRepair && !snap.busyByOtherProcess && !state.projectSwitching &&
      !isAnyWriteRunning() &&
      !stage.getAbState()?.active &&
      !isSyncPendingSnapshot(snap),
  );
  const canMutate = canSaveInstructions && snap?.pointers.previewRev !== null;
  dom.btnAddGuardrail.disabled = !canMutate;
  dom.guardrailNewInput.disabled = !canMutate;
  dom.inpProjectCustomInstructions.disabled = !canSaveInstructions;
  dom.btnSaveProjectInstructions.disabled = !canSaveInstructions;
  if (document.activeElement !== dom.inpProjectCustomInstructions) {
    dom.inpProjectCustomInstructions.value = state.snapshot?.constraints?.customInstructions ?? "";
  }
  dom.projectInstructionsCount.textContent = `${dom.inpProjectCustomInstructions.value.length} / 4000`;

  if (rules.length === 0) {
    const empty = document.createElement("div");
    empty.className = "agent-muted";
    empty.textContent = "当前没有钉选护栏，AI 可自由改写玩法与画面。";
    dom.guardrailsList.appendChild(empty);
    return;
  }

  for (const rule of rules) {
    const row = document.createElement("div");
    row.className = "guardrail-item";
    const text = document.createElement("span");
    text.textContent = `${rule.statement}`;
    const unpinBtn = document.createElement("button");
    unpinBtn.className = "text-link";
    unpinBtn.textContent = "解除";
    unpinBtn.disabled = !canMutate;
    unpinBtn.addEventListener("click", () => {
      const remaining = rules.filter((r) => r.id !== rule.id);
      void handleUpdateLockedRules(remaining);
    });
    row.append(text, unpinBtn);
    dom.guardrailsList.appendChild(row);
  }
}

function renderTuningPanel(): void {
  dom.fullTuneList.innerHTML = "";
  const specs = state.snapshot?.config?.specs ?? [];
  if (specs.length === 0) {
    const p = document.createElement("p");
    p.className = "agent-muted";
    p.textContent = "打开或创建项目后即可热调全部手感与关卡参数。";
    dom.fullTuneList.appendChild(p);
    renderGuardrailsSection();
    return;
  }

  const inAb = Boolean(stage.getAbState()?.active);
  const syncPending = isSyncPendingSnapshot(state.snapshot);
  const disabled = inAb || state.isMutatingTurn || state.aiPreviewPending || syncPending || Boolean(state.snapshot?.needsRepair);

  for (const spec of specs) {
    const item = document.createElement("div");
    item.className = "tune-item";
    item.dataset.tuningRow = spec.key;
    item.classList.toggle("creator-target-focus", state.creatorTarget?.tab === "tuning" && state.creatorTarget.keys.includes(spec.key));
    const row = document.createElement("div");
    row.className = "tune-row";

    const label = document.createElement("span");
    label.textContent = spec.label;
    const valSpan = document.createElement("span");
    const curVal = getEffectiveValue(spec.key, spec.defaultValue);
    valSpan.textContent = formatSpecValue(curVal, spec.type === "number" ? spec.unit : undefined);

    row.append(label, valSpan);
    item.appendChild(row);

    if (spec.type === "boolean") {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = Boolean(curVal);
      check.disabled = disabled;
      check.addEventListener("change", () => {
        valSpan.textContent = formatSpecValue(check.checked);
        void handleLiveParamChange(spec.key, check.checked);
      });
      item.appendChild(check);
    } else {
      const slider = document.createElement("input");
      slider.className = "tune-slider";
      slider.type = "range";
      slider.min = String(spec.min ?? 0);
      slider.max = String(spec.max ?? 100);
      slider.step = String(spec.step ?? 0.1);
      slider.value = String(curVal);
      slider.disabled = disabled;
      slider.dataset.tuneKey = spec.key;
      slider.addEventListener("input", () => {
        const nextNum = Number(slider.value);
        valSpan.textContent = formatSpecValue(nextNum, spec.unit);
        void handleLiveParamChange(spec.key, nextNum);
      });
      item.appendChild(slider);
    }

    dom.fullTuneList.appendChild(item);
  }
  renderGuardrailsSection();
}

function formatAudioDuration(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec <= 0) return "--";
  if (sec < 10) return `${sec.toFixed(2)}s`;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function setLightboxFrameStatus(status: string, hasFrame = false): void {
  dom.lightboxFrameStatus.textContent = status;
  dom.btnLightboxPlayToggle.disabled = !hasFrame;
  dom.btnLightboxPrevFrame.disabled = !hasFrame;
  dom.btnLightboxNextFrame.disabled = !hasFrame;
}

function setLightboxMode(mode: "static" | "anim"): void {
  lightboxImageLoad?.abort();
  lightboxImageLoad = null;
  state.lightboxMode = mode;
  const isAnim = mode === "anim";
  dom.btnLightboxModeStatic.classList.toggle("active", !isAnim);
  dom.btnLightboxModeStatic.setAttribute("aria-selected", String(!isAnim));
  dom.btnLightboxModeAnim.classList.toggle("active", isAnim);
  dom.btnLightboxModeAnim.setAttribute("aria-selected", String(isAnim));
  dom.lightboxImg.classList.toggle("hidden", isAnim);
  dom.lightboxAnimWrap.classList.toggle("hidden", !isAnim);

  if (isAnim && spritePlayer) {
    const img = dom.lightboxImg;
    const applyFromLoadedImage = () => {
      if (!spritePlayer) return;
      const guessed = spritePlayer.setImage(img, true);
      dom.lightboxColsInput.value = String(guessed.cols);
      dom.lightboxRowsInput.value = String(guessed.rows);
      const fps = Number(dom.lightboxFpsInput.value) || 8;
      spritePlayer.setFps(fps);
      if (guessed.cols * guessed.rows > 1) {
        spritePlayer.play();
      }
    };
    const showLoadError = () => {
      spritePlayer?.dispose();
      setLightboxFrameStatus("无法加载雪碧图");
    };
    if (img.complete) {
      if (img.naturalWidth > 0) applyFromLoadedImage();
      else showLoadError();
    } else {
      setLightboxFrameStatus("正在加载雪碧图…");
      const loading = new AbortController();
      lightboxImageLoad = loading;
      const complete = (apply: () => void) => () => {
        loading.abort();
        lightboxImageLoad = null;
        apply();
      };
      img.addEventListener("load", complete(applyFromLoadedImage), { signal: loading.signal });
      img.addEventListener("error", complete(showLoadError), { signal: loading.signal });
    }
  } else {
    spritePlayer?.dispose();
    setLightboxFrameStatus("");
    dom.btnLightboxPlayToggle.textContent = "播放";
  }
}

function openAssetLightbox(title: string, meta: string, dataUrl: string): void {
  glbViewer?.clear();
  dom.lightboxGlbWrap.classList.add("hidden");
  dom.lightboxModeRow.classList.remove("hidden");
  dom.lightboxTitle.textContent = title;
  dom.lightboxMeta.textContent = meta;
  setLightboxMode("static");
  dom.lightboxImg.src = dataUrl;
  dom.assetLightboxModal.classList.add("open");
  dom.assetLightboxModal.setAttribute("aria-hidden", "false");
}

function openGlbLightbox(title: string, meta: string, glbDataUrl: string): void {
  lightboxImageLoad?.abort();
  lightboxImageLoad = null;
  spritePlayer?.dispose();
  state.lightboxMode = "glb";
  dom.lightboxTitle.textContent = title;
  dom.lightboxMeta.textContent = meta;
  dom.lightboxModeRow.classList.add("hidden");
  dom.lightboxImg.classList.add("hidden");
  dom.lightboxImg.removeAttribute("src");
  dom.lightboxAnimWrap.classList.add("hidden");
  dom.lightboxGlbWrap.classList.remove("hidden");
  dom.lightboxGlbCanvas.classList.remove("hidden");
  dom.lightboxGlbButtons.classList.remove("hidden");
  dom.lightboxGlbStats.textContent = "正在解析 glTF 2.0 几何体…";
  dom.assetLightboxModal.classList.add("open");
  dom.assetLightboxModal.setAttribute("aria-hidden", "false");
  if (glbViewer) {
    glbViewer.setAutoSpin(true);
    glbViewer.setWireframe(false);
    dom.btnLightboxGlbSpin.classList.add("active");
    dom.btnLightboxGlbWire.classList.remove("active");
    glbViewer.loadGlbDataUrl(glbDataUrl);
  }
}

function closeAssetLightbox(): void {
  glbViewer?.clear();
  dom.lightboxGlbWrap.classList.add("hidden");
  dom.lightboxModeRow.classList.remove("hidden");
  setLightboxMode("static");
  dom.assetLightboxModal.classList.remove("open");
  dom.assetLightboxModal.setAttribute("aria-hidden", "true");
  dom.lightboxImg.removeAttribute("src");
}

function mediaCacheKey(snap: StudioProjectSnapshot, relPath: string): string {
  return JSON.stringify([snap.projectSessionId, snap.pointers.previewRev, snap.pointers.casVersion, relPath]);
}

function isVisualSlotKind(kind: string): boolean {
  return kind === "sprite" || kind === "spritesheet" || kind === "poster";
}

function populateImageSwatch(
  swatch: HTMLButtonElement,
  snap: StudioProjectSnapshot,
  relPath: string,
  title: string,
  subEl?: HTMLElement,
  fallbackDimText?: string,
): void {
  const renderImg = (preview: WorkspaceMediaAssetPreview) => {
    if (preview.kind !== "image" || !preview.dataUrl) return;
    swatch.replaceChildren();
    const img = document.createElement("img");
    img.src = preview.dataUrl;
    img.alt = title;
    swatch.appendChild(img);
    swatch.title = "点击放大预览原图";
    const dimLabel = preview.width && preview.height ? `${preview.width}×${preview.height}` : fallbackDimText ?? "";
    if (subEl && !fallbackDimText && dimLabel) {
      subEl.textContent = `${dimLabel} · ${relPath}`;
    }
    swatch.onclick = () => {
      openAssetLightbox(
        title,
        `${dimLabel ? `${dimLabel} · ` : ""}${formatBytes(preview.bytes)} · ${relPath}`,
        preview.dataUrl!,
      );
    };
  };

  const key = mediaCacheKey(snap, relPath);
  const cached = state.mediaPreviewCache.get(key);
  if (cached) {
    renderImg(cached);
    return;
  }
  const placeholder = document.createElement("span");
  placeholder.className = "slot-swatch-placeholder";
  placeholder.textContent = "🖼";
  swatch.replaceChildren(placeholder);
  swatch.title = "正在加载缩略图…";

  const ext = relPath.toLowerCase();
  if (!/\.(png|jpg|jpeg|webp)$/.test(ext) || state.activeTab !== "assets") {
    swatch.title = relPath;
    return;
  }
  void desktop
    .readWorkspaceMediaAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
    })
    .then((payload) => {
      if (!isCurrentWorkspaceRevision(snap) || !swatch.isConnected) return;
      state.mediaPreviewCache.set(key, payload);
      renderImg(payload);
    })
    .catch(() => {
      if (!swatch.isConnected) return;
      swatch.title = "暂无法预览该图片";
    });
}

function populateTtsModelAndVoiceSelects(): void {
  const caps = getEffectiveMediaCapabilities();
  const speechModels = caps.availableModels.speech;

  // Validate current override still exists in availableModels.speech
  if (state.ttsModelOverride) {
    const ref = decodeMediaModelRef(state.ttsModelOverride);
    const exists = Boolean(
      ref && speechModels.some((m) => m.providerId === ref.providerId && m.modelId === ref.modelId),
    );
    if (!exists) {
      state.ttsModelOverride = "";
    }
  }

  // Populate #tts-model-select
  dom.ttsModelSelect.innerHTML = "";
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  const resolvedDef = caps.resolvedDefaults.speech;
  defaultOpt.textContent = resolvedDef
    ? `默认（${resolvedDef.providerName} · ${resolvedDef.displayName}）`
    : "默认（未配置配音模型）";
  dom.ttsModelSelect.appendChild(defaultOpt);
  for (const m of speechModels) {
    const opt = document.createElement("option");
    opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
    opt.textContent = `${m.providerName} · ${m.displayName}`;
    dom.ttsModelSelect.appendChild(opt);
  }
  dom.ttsModelSelect.value = state.ttsModelOverride;
  dom.ttsModelSelect.disabled = speechModels.length === 0;

  // Populate dynamic voice selector for currently effective speech model
  const activeModel = resolveEffectiveSpeechModel(caps, state.ttsModelOverride);
  const activeModelKey = activeModel
    ? encodeMediaModelRef({ providerId: activeModel.providerId, modelId: activeModel.modelId })
    : "";
  const modelChanged = activeModelKey !== state.lastTtsVoiceModelKey;
  state.lastTtsVoiceModelKey = activeModelKey;

  const voiceSpec = resolveSpeechVoiceOptions(activeModel);
  const prevVoice = modelChanged ? "" : dom.ttsVoiceSelect.value;
  const prevCustom = dom.ttsVoiceCustomInput.value.trim();

  const configuredDefaultVoice =
    state.aiSettings.mediaDefaults?.defaultSpeechVoice ||
    caps.providers.find((p) => p.id === activeModel?.providerId)?.defaultSpeechVoice ||
    voiceSpec.defaultVoice;

  const selection = resolveTtsVoiceUiSelection({
    prevVoice,
    configuredDefaultVoice,
    voiceSpec,
  });

  dom.ttsVoiceSelect.innerHTML = "";
  if (voiceSpec.voices.length === 0) {
    dom.ttsVoiceSelect.classList.add("hidden");
    dom.ttsVoiceCustomInput.classList.remove("hidden");
    if (selection.customInputValue && (modelChanged || !prevCustom)) {
      dom.ttsVoiceCustomInput.value = selection.customInputValue;
    } else if (!prevCustom && voiceSpec.defaultVoice) {
      dom.ttsVoiceCustomInput.placeholder = `输入音色 ID（如 ${voiceSpec.defaultVoice}、af_heart）`;
    }
    return;
  }

  dom.ttsVoiceSelect.classList.remove("hidden");
  for (const v of voiceSpec.voices) {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = v.tone ? `${v.label} · ${v.tone}` : v.label;
    dom.ttsVoiceSelect.appendChild(opt);
  }
  if (voiceSpec.supportsFreeform) {
    const customOpt = document.createElement("option");
    customOpt.value = CUSTOM_SPEECH_VOICE_SENTINEL;
    customOpt.textContent = "自定义音色名…";
    dom.ttsVoiceSelect.appendChild(customOpt);
  }

  dom.ttsVoiceSelect.value = selection.selectValue;
  dom.ttsVoiceCustomInput.classList.toggle("hidden", !selection.useCustomInput);
  if (selection.useCustomInput && selection.customInputValue && (modelChanged || !prevCustom)) {
    dom.ttsVoiceCustomInput.value = selection.customInputValue;
  }
}

function getSelectedTtsVoiceValue(activeModel: CapabilityModelOption | null): string | undefined {
  const voiceSpec = resolveSpeechVoiceOptions(activeModel);
  if (voiceSpec.voices.length === 0 || dom.ttsVoiceSelect.value === CUSTOM_SPEECH_VOICE_SENTINEL) {
    const custom = dom.ttsVoiceCustomInput.value.trim();
    return custom || voiceSpec.defaultVoice || undefined;
  }
  return dom.ttsVoiceSelect.value.trim() || voiceSpec.defaultVoice || undefined;
}

function renderMediaCapabilitiesUi(): void {
  const caps = getEffectiveMediaCapabilities();
  populateTtsModelAndVoiceSelects();

  // Image capability header badge & neutral unconfigured banner
  const resolvedImg = caps.resolvedDefaults.image;
  if (caps.imageAvailable && resolvedImg) {
    dom.assetsImgCapBadge.textContent = `默认生图 · ${resolvedImg.providerName} / ${resolvedImg.displayName}`;
    dom.assetsImgCapBadge.classList.add("saved");
    dom.assetsImgCapBadge.classList.remove("warn");
  } else {
    dom.assetsImgCapBadge.textContent = "未连接生图服务商";
    dom.assetsImgCapBadge.classList.remove("saved");
    dom.assetsImgCapBadge.classList.add("warn");
  }
  dom.assetsImgUnconfiguredBanner.classList.toggle("hidden", caps.imageAvailable);

  // Speech capability status & neutral unconfigured banner
  const speechReady = caps.speechAvailable;
  const activeSpeechModel = resolveEffectiveSpeechModel(caps, state.ttsModelOverride);
  dom.ttsCapBadge.textContent =
    speechReady && activeSpeechModel
      ? `${activeSpeechModel.providerName} · ${activeSpeechModel.displayName}`
      : "未连接配音服务商";
  dom.ttsCapBadge.classList.toggle("saved", speechReady);
  dom.ttsCapBadge.classList.toggle("warn", !speechReady);
  dom.ttsUnconfiguredBanner.classList.toggle("hidden", speechReady);

  const snap = state.snapshot;
  const syncPending = isSyncPendingSnapshot(snap);
  const inAb = Boolean(stage.getAbState()?.active);
  const canAdopt = Boolean(
    speechReady &&
      snap &&
      !state.ttsBusy &&
      !isAnyWriteRunning() &&
      !inAb &&
      !syncPending &&
      !snap.needsRepair &&
      (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
  );
  dom.btnTtsPreview.disabled = !speechReady || !snap || state.ttsBusy;
  dom.btnTtsAdopt.disabled = !canAdopt;
  dom.ttsStatusHint.textContent = state.ttsBusy
    ? `正在合成配音${activeSpeechModel ? `（${activeSpeechModel.providerName} · ${activeSpeechModel.displayName}）` : ""}…`
    : speechReady && activeSpeechModel
      ? `当前模型：${activeSpeechModel.providerName} · ${activeSpeechModel.displayName}（支持 WAV / MP3 试听与导入）`
      : "先连接一个支持配音的服务商，即可生成游戏旁白与角色台词";
}

async function refreshMediaCapabilities(): Promise<void> {
  if (typeof desktop.getMediaCapabilities !== "function") {
    state.mediaCaps = null;
    renderMediaCapabilitiesUi();
    updateAiFooterChrome();
    if (dom.aiSettingsModal.classList.contains("open")) {
      renderProvidersPanel();
      updateSettingsNavBadges();
    }
    return;
  }
  try {
    state.mediaCaps = await desktop.getMediaCapabilities();
  } catch {
    state.mediaCaps = null;
  }
  renderMediaCapabilitiesUi();
  updateAiFooterChrome();
  if (dom.aiSettingsModal.classList.contains("open")) {
    renderProvidersPanel();
    updateSettingsNavBadges();
  }
}

async function handleGenerateTts(adoptIntoProject: boolean): Promise<void> {
  const snap = state.snapshot;
  if (!snap) {
    showToast("请先打开或创建一个项目");
    return;
  }
  if (typeof desktop.generateTtsAsset !== "function") {
    showToast("当前宿主暂不支持 AI 配音");
    return;
  }
  const caps = getEffectiveMediaCapabilities();
  if (!caps.speechAvailable) {
    showToast("先连接一个支持配音的服务商");
    void openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
    return;
  }
  const text = dom.ttsScriptInput.value.trim();
  if (!text) {
    showToast("请先输入配音台词或旁白文本");
    dom.ttsScriptInput.focus();
    return;
  }
  const activeSpeechModel = resolveEffectiveSpeechModel(caps, state.ttsModelOverride);
  const voice = getSelectedTtsVoiceValue(activeSpeechModel);
  const stylePrompt = dom.ttsStyleInput.value.trim() || undefined;
  const rawPath = dom.ttsOutputPathInput.value.trim() || "assets/audio/voice_01.wav";
  const outputPath = /\.(wav|mp3)$/i.test(rawPath) ? rawPath : `${rawPath}.wav`;
  if (adoptIntoProject && isAnyWriteRunning()) {
    showToast("当前有其他写入任务正在运行，请稍候");
    return;
  }

  const turnToken = adoptIntoProject ? makeTurnToken("tts") : undefined;
  state.ttsBusy = true;
  if (adoptIntoProject && turnToken) {
    state.isMutatingTurn = true;
    state.activeTurnToken = turnToken;
    state.activeTurnPhase = `AI 配音${activeSpeechModel ? `（${activeSpeechModel.displayName}）` : ""}并导入项目`;
    updateStatusChrome();
  }
  renderMediaCapabilitiesUi();

  try {
    const res = await desktop.generateTtsAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      text,
      ...(activeSpeechModel ? { providerId: activeSpeechModel.providerId, model: activeSpeechModel.modelId } : {}),
      ...(voice ? { voice } : {}),
      ...(stylePrompt ? { stylePrompt } : {}),
      ...(adoptIntoProject ? {
        outputPath,
        ...(state.ttsPreviewCandidateId ? { previewCandidateId: state.ttsPreviewCandidateId } : {}),
      } : {}),
      adoptIntoProject,
      ...(adoptIntoProject
        ? {
            expectedRevision: snap.pointers.previewRev ?? 0,
            expectedCasVersion: snap.pointers.casVersion,
            ...(turnToken ? { turnToken } : {}),
          }
        : {}),
    });

    if (state.snapshot?.projectSessionId !== snap.projectSessionId || state.projectSwitching) return;
    state.ttsPreviewCandidateId = res.previewCandidateId ?? null;
    dom.ttsPreviewAudio.src = `data:${res.tts.mediaType};base64,${res.tts.bytesBase64}`;
    const formatBadge = res.tts.mediaType === "audio/mpeg" ? "MP3" : "WAV";
    dom.ttsPreviewMeta.textContent = `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatBadge} · ${formatAudioDuration(res.tts.durationSec)}${res.tts.sampleRate ? ` · ${res.tts.sampleRate}Hz` : ""}${res.outputPath ? ` · ${res.outputPath}` : ""}`;
    dom.ttsPreviewBox.classList.remove("hidden");

    if (adoptIntoProject) {
      await refreshSnapshot();
      renderAssetsPanel();
      renderVersionPopover();
      resetWorkspaceMedia();
      void refreshWorkspaceMediaSection();
      const tr = res.turnResult;
      if (tr?.workspaceConflict) return;
      if (tr?.committed && tr.revision) {
        addNote("agent", `已生成 AI 配音并写入 ${res.outputPath ?? outputPath}（保存为 v${tr.revision.revision}）。`, {
          subtext: `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatAudioDuration(res.tts.durationSec)}`,
        });
        await mountPreviewRevision({ revision: tr.revision.revision, captureFreeze: true });
        showToast(`配音已导入项目（v${tr.revision.revision}）`);
      } else if (tr && !tr.committed) {
        showToast(`配音已试听，但导入版本未通过校验：${tr.errorMessage ?? "已保留旧版"}`, 4200);
      } else {
        showToast(`配音已写入 ${res.outputPath ?? outputPath}`);
      }
    } else {
      showToast(`已生成试听音频（${formatAudioDuration(res.tts.durationSec)}）`);
    }
  } catch (err) {
    showToast(`AI 配音生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  } finally {
    state.ttsBusy = false;
    if (adoptIntoProject && turnToken && state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
    }
    updateStatusChrome();
    renderMediaCapabilitiesUi();
  }
}

function renderProceduralSfxStudio(): void {
  dom.sfxPresetChips.replaceChildren();
  for (const preset of SFX_STUDIO_PRESETS) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `sfx-preset-chip${state.sfxPreset === preset.id ? " active" : ""}`;
    chip.dataset.sfxPreset = preset.id;
    chip.textContent = preset.labelZh;
    chip.addEventListener("click", () => {
      state.sfxPreset = preset.id;
      dom.sfxFreqInput.value = String(preset.defaultFrequencyHz);
      dom.sfxDurationInput.value = String(preset.defaultDurationSec);
      dom.sfxOutputPathInput.value = `assets/audio/${preset.defaultFileName}`;
      renderProceduralSfxStudio();
    });
    dom.sfxPresetChips.appendChild(chip);
  }
  const snap = state.snapshot;
  const syncPending = isSyncPendingSnapshot(snap);
  const inAb = Boolean(stage.getAbState()?.active);
  const busy = Boolean(snap && state.sfxRequest?.projectSessionId === snap.projectSessionId);
  const canPreview = Boolean(snap && !busy);
  const canAdopt = Boolean(
    canPreview &&
      snap &&
      !isAnyWriteRunning() &&
      !inAb &&
      !syncPending &&
      !snap.needsRepair &&
      (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
  );
  dom.btnSfxPreview.disabled = !canPreview;
  dom.btnSfxAdopt.disabled = !canAdopt;
  const activeDesc = SFX_STUDIO_PRESETS.find((p) => p.id === state.sfxPreset);
  dom.sfxStatusHint.textContent = busy
    ? `正在合成「${activeDesc?.labelZh ?? state.sfxPreset}」…`
    : "点击「即时试听」不会写入磁盘；满意后点击「保存并接入项目」自动验证入库";
}

async function handleSynthesizeProceduralAudio(adoptIntoProject: boolean): Promise<void> {
  const snap = state.snapshot;
  if (!snap) {
    showToast("请先打开或创建一个项目");
    return;
  }
  if (state.projectSwitching || state.sfxRequest?.projectSessionId === snap.projectSessionId) return;
  if (typeof desktop.synthesizeProceduralAudio !== "function") {
    showToast("当前宿主暂不支持程序化音效合成");
    return;
  }
  if (adoptIntoProject && isAnyWriteRunning()) {
    showToast("当前有其他写入任务正在运行，请稍候");
    return;
  }
  const origSessionId = snap.projectSessionId;
  const seq = ++state.sfxRequestSeq;
  const isCurrent = () => !state.projectSwitching && state.snapshot?.projectSessionId === origSessionId &&
    state.sfxRequest?.seq === seq;
  const durationSec = Math.max(0.05, Math.min(8, Number(dom.sfxDurationInput.value) || 0.22));
  const frequencyHz = Math.max(60, Math.min(4000, Number(dom.sfxFreqInput.value) || 440));
  const volume = Math.max(0.05, Math.min(1, Number(dom.sfxVolumeInput.value) || 0.65));
  const seed = Math.max(0, Math.min(1_000_000, Math.round(Number(dom.sfxSeedInput.value) || 0)));
  const rawOut = dom.sfxOutputPathInput.value.trim() || `assets/audio/sfx_${state.sfxPreset}.wav`;
  const outputPath = rawOut.toLowerCase().endsWith(".wav") ? rawOut : `${rawOut}.wav`;

  const turnToken = adoptIntoProject ? makeTurnToken("sfx") : undefined;
  state.sfxRequest = { projectSessionId: origSessionId, seq };
  if (adoptIntoProject && turnToken) {
    state.isMutatingTurn = true;
    state.activeTurnToken = turnToken;
    state.activeTurnPhase = `保存程序化音效（${state.sfxPreset}）`;
    updateStatusChrome();
  }
  renderProceduralSfxStudio();

  try {
    const res = await desktop.synthesizeProceduralAudio({
      projectId: snap.project.projectId,
      projectSessionId: origSessionId,
      preset: state.sfxPreset,
      durationSec,
      frequencyHz,
      volume,
      seed,
      ...(adoptIntoProject
        ? {
            outputPath,
            adoptIntoProject: true,
            expectedRevision: snap.pointers.previewRev ?? 0,
            expectedCasVersion: snap.pointers.casVersion,
            ...(turnToken ? { turnToken } : {}),
          }
        : { adoptIntoProject: false }),
    });
    if (!isCurrent()) return;
    const latest = adoptIntoProject ? await refreshSnapshot(origSessionId) : null;
    if (!isCurrent()) return;
    const syncPending = Boolean(adoptIntoProject && res.committed &&
      (res.workspaceSyncPending || res.turnResult?.workspaceSyncPending || isSyncPendingSnapshot(latest)));
    if (syncPending) state.workspaceSyncPending = true;

    dom.sfxPreviewAudio.src = res.wavDataUrl;
    const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
    dom.sfxPreviewMeta.textContent = `${res.preset} · ${formatAudioDuration(res.durationSec)} · ${res.sampleRate}Hz · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存试听）"}`;
    dom.sfxPreviewBox.classList.remove("hidden");
    void dom.sfxPreviewAudio.play().catch(() => {});

    if (adoptIntoProject) {
      resetWorkspaceMedia();
      renderAssetsPanel();
      renderVersionPopover();
      void refreshWorkspaceMediaSection();
      if (res.committed && res.revision) {
        if (syncPending) {
          addNote("agent", `音效已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
          showToast("音效版本已保存，工作区待恢复同步", 4200);
        } else {
          addNote("agent", `已合成程序化音效并写入 ${res.outputPath ?? outputPath}（保存为 v${res.revision.revision}）。`, {
            subtext: `预设 ${res.preset} · ${formatAudioDuration(res.durationSec)} · ${formatBytes(res.bytes)}`,
          });
          await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          if (isCurrent()) showToast(`音效已保存并接入项目（v${res.revision.revision}）`);
        }
      } else {
        showToast(`音效未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
      }
    } else {
      showToast(`已生成程序化试听音频（${formatAudioDuration(res.durationSec)}）`);
    }
  } catch (err) {
    if (isCurrent()) {
      showToast(`程序化音效合成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  } finally {
    const shouldRender = isCurrent();
    if (state.sfxRequest?.seq === seq) state.sfxRequest = null;
    if (adoptIntoProject && turnToken && state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
    }
    if (shouldRender) {
      updateStatusChrome();
      renderProceduralSfxStudio();
    }
  }
}

function renderProcedural3DStudio(): void {
  dom.prop3dPresetChips.replaceChildren();
  for (const preset of PROP_3D_STUDIO_PRESETS) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `sfx-preset-chip${state.prop3dPreset === preset.id ? " active" : ""}`;
    chip.dataset.prop3dPreset = preset.id;
    chip.textContent = preset.labelZh;
    chip.addEventListener("click", () => {
      state.prop3dPreset = preset.id;
      dom.prop3dPrimaryInput.value = preset.defaultPrimaryHex;
      dom.prop3dPrimaryPicker.value = preset.defaultPrimaryHex;
      dom.prop3dAccentInput.value = preset.defaultAccentHex;
      dom.prop3dAccentPicker.value = preset.defaultAccentHex;
      dom.prop3dOutputPathInput.value = `assets/models/${preset.defaultFileName}`;
      renderProcedural3DStudio();
    });
    dom.prop3dPresetChips.appendChild(chip);
  }
  const snap = state.snapshot;
  const syncPending = isSyncPendingSnapshot(snap);
  const inAb = Boolean(stage.getAbState()?.active);
  const busy = Boolean(snap && state.prop3dRequest?.projectSessionId === snap.projectSessionId);
  const canPreview = Boolean(snap && !busy && typeof desktop.generateProcedural3DProp === "function");
  const canAdopt = Boolean(
    canPreview &&
      snap &&
      !isAnyWriteRunning() &&
      !inAb &&
      !syncPending &&
      !snap.needsRepair &&
      (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
  );
  dom.btnProp3dPreview.disabled = !canPreview;
  dom.btnProp3dAdopt.disabled = !canAdopt;
  const activeDesc = PROP_3D_STUDIO_PRESETS.find((p) => p.id === state.prop3dPreset);
  dom.prop3dStatusHint.textContent = busy
    ? `正在生成 3D 道具「${activeDesc?.labelZh ?? state.prop3dPreset}」…`
    : "点击「即时 3D 预览」直接打开 360° 旋转台；满意后一键保存并验证入库";
}

function normalizeHexInput(raw: string, fallback: string): string {
  const cleaned = raw.trim().toUpperCase();
  if (/^#[0-9A-F]{6}$/.test(cleaned)) return cleaned;
  if (/^[0-9A-F]{6}$/.test(cleaned)) return `#${cleaned}`;
  return fallback;
}

async function handleGenerateProcedural3DProp(adoptIntoProject: boolean): Promise<void> {
  const snap = state.snapshot;
  if (!snap) {
    showToast("请先打开或创建一个项目");
    return;
  }
  if (state.projectSwitching || state.prop3dRequest?.projectSessionId === snap.projectSessionId) return;
  if (typeof desktop.generateProcedural3DProp !== "function") {
    showToast("当前宿主暂不支持程序化 3D 道具生成");
    return;
  }
  if (adoptIntoProject && isAnyWriteRunning()) {
    showToast("当前有其他写入任务正在运行，请稍候");
    return;
  }
  const origSessionId = snap.projectSessionId;
  const seq = ++state.prop3dRequestSeq;
  const isCurrent = () =>
    !state.projectSwitching &&
    state.snapshot?.projectSessionId === origSessionId &&
    state.prop3dRequest?.seq === seq;
  const presetDesc = PROP_3D_STUDIO_PRESETS.find((p) => p.id === state.prop3dPreset);
  const primaryHex = normalizeHexInput(dom.prop3dPrimaryInput.value, presetDesc?.defaultPrimaryHex ?? "#B47B46");
  const accentHex = normalizeHexInput(dom.prop3dAccentInput.value, presetDesc?.defaultAccentHex ?? "#475569");
  dom.prop3dPrimaryInput.value = primaryHex;
  dom.prop3dPrimaryPicker.value = primaryHex;
  dom.prop3dAccentInput.value = accentHex;
  dom.prop3dAccentPicker.value = accentHex;
  const scale = Math.max(0.2, Math.min(10, Number(dom.prop3dScaleInput.value) || 1));
  const seed = Math.max(0, Math.min(1_000_000, Math.round(Number(dom.prop3dSeedInput.value) || 0)));
  const rawOut = dom.prop3dOutputPathInput.value.trim() || `assets/models/prop_${state.prop3dPreset}.glb`;
  const outputPath = rawOut.toLowerCase().endsWith(".glb") ? rawOut : `${rawOut}.glb`;

  const turnToken = adoptIntoProject ? makeTurnToken("prop3d") : undefined;
  state.prop3dRequest = { projectSessionId: origSessionId, seq };
  if (adoptIntoProject && turnToken) {
    state.isMutatingTurn = true;
    state.activeTurnToken = turnToken;
    state.activeTurnPhase = `保存程序化 3D 模型（${state.prop3dPreset}）`;
    updateStatusChrome();
  }
  renderProcedural3DStudio();

  try {
    const res = await desktop.generateProcedural3DProp({
      projectId: snap.project.projectId,
      projectSessionId: origSessionId,
      preset: state.prop3dPreset,
      primaryHex,
      accentHex,
      scale,
      seed,
      ...(adoptIntoProject
        ? {
            outputPath,
            adoptIntoProject: true,
            expectedRevision: snap.pointers.previewRev ?? 0,
            expectedCasVersion: snap.pointers.casVersion,
            ...(turnToken ? { turnToken } : {}),
          }
        : { adoptIntoProject: false }),
    });
    if (!isCurrent()) return;
    const latest = adoptIntoProject ? await refreshSnapshot(origSessionId) : null;
    if (!isCurrent()) return;
    const syncPending = Boolean(
      adoptIntoProject &&
        res.committed &&
        (res.workspaceSyncPending || res.turnResult?.workspaceSyncPending || isSyncPendingSnapshot(latest)),
    );
    if (syncPending) state.workspaceSyncPending = true;

    const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
    const dims = res.report.bounds
      ? ` · 尺寸 ${res.report.bounds.size.map((n) => n.toFixed(1)).join("×")}`
      : "";
    const metaText = `${presetDesc?.labelZh ?? res.preset} · ${res.report.triangleCount} 三角面 · ${res.report.materialCount} 材质${dims} · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存预览）"}`;
    dom.prop3dPreviewMeta.textContent = metaText;
    dom.prop3dPreviewBox.classList.remove("hidden");
    state.prop3dLastPreview = {
      title: `🧊 ${presetDesc?.labelZh ?? res.preset} (${res.preset}.glb)`,
      meta: metaText,
      glbDataUrl: res.glbDataUrl,
    };

    if (adoptIntoProject) {
      resetWorkspaceMedia();
      renderAssetsPanel();
      renderVersionPopover();
      void refreshWorkspaceMediaSection();
      if (res.committed && res.revision) {
        if (syncPending) {
          addNote("agent", `3D 道具已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
          showToast("3D 模型版本已保存，工作区待恢复同步", 4200);
        } else {
          addNote("agent", `已生成程序化 3D 模型并写入 ${res.outputPath ?? outputPath}（保存为 v${res.revision.revision}）。`, {
            subtext: metaText,
          });
          await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          if (isCurrent()) showToast(`3D 模型已保存并接入项目（v${res.revision.revision}）`);
        }
      } else {
        showToast(`3D 模型未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
      }
    } else {
      openGlbLightbox(state.prop3dLastPreview.title, metaText, res.glbDataUrl);
    }
  } catch (err) {
    if (isCurrent()) {
      showToast(`程序化 3D 模型生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  } finally {
    const shouldRender = isCurrent();
    if (state.prop3dRequest?.seq === seq) state.prop3dRequest = null;
    if (adoptIntoProject && turnToken && state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
    }
    if (shouldRender) {
      updateStatusChrome();
      renderProcedural3DStudio();
    }
  }
}

async function handleCheckPixelArt(relPath: string): Promise<void> {
  const snap = state.snapshot;
  if (!snap || state.projectSwitching || typeof desktop.checkWorkspacePixelArt !== "function") return;
  const seq = ++state.pixelArtCheckSeq;
  const isCurrent = () => seq === state.pixelArtCheckSeq && isCurrentWorkspaceRevision(snap);
  state.pixelArtCheckingPath = relPath;
  renderAssetsPanel();
  try {
    const report = await desktop.checkWorkspacePixelArt({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
    });
    if (!isCurrent()) return;
    state.pixelArtCheckByPath.set(relPath, report);
    showToast(
      report.passed
        ? `像素画体检通过（逻辑网格 ${report.logicalWidth}×${report.logicalHeight}，${report.paletteSize} 色）`
        : `发现像素画问题：${report.items.filter((i) => i.status === "fail").map((i) => i.labelZh).join("、")}`,
      3600,
    );
  } catch (err) {
    if (isCurrent()) {
      showToast(`像素画体检失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    }
  } finally {
    if (seq === state.pixelArtCheckSeq) state.pixelArtCheckingPath = null;
    if (isCurrent()) renderAssetsPanel();
  }
}

async function handleWorkshopProcess(
  inputPath: string,
  params: Omit<
    Parameters<PressMakeDesktopBridge["processWorkspaceImage"]>[0],
    "projectId" | "projectSessionId" | "inputPath" | "expectedRevision" | "expectedCasVersion" | "turnToken"
  >,
  actionLabel: string,
): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.pointers.previewRev === null) {
    showToast("请等待项目初始化完成后再处理图片");
    return;
  }
  if (typeof desktop.processWorkspaceImage !== "function") {
    showToast("当前宿主暂不支持图片工坊处理");
    return;
  }
  if (isAnyWriteRunning()) {
    showToast("当前有其他写入任务正在运行，请稍候");
    return;
  }
  const origSessionId = snap.projectSessionId;
  const turnToken = makeTurnToken("img-op");
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnPhase = `图片工坊：${actionLabel}`;
  updateStatusChrome();
  renderAssetsPanel();

  try {
    const res = await desktop.processWorkspaceImage({
      projectId: snap.project.projectId,
      projectSessionId: origSessionId,
      inputPath,
      ...params,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken,
    });
    if (state.snapshot?.projectSessionId !== origSessionId) return;
    const latest = await refreshSnapshot(origSessionId);
    if (state.snapshot?.projectSessionId !== origSessionId) return;
    const syncPending = Boolean(res.committed && (res.workspaceSyncPending || isSyncPendingSnapshot(latest)));
    if (syncPending) state.workspaceSyncPending = true;
    resetWorkspaceMedia();
    renderAssetsPanel();
    renderVersionPopover();
    void refreshWorkspaceMediaSection();
    if (res.committed && res.revision) {
      if (syncPending) {
        addNote("agent", `图片工坊「${actionLabel}」已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
        showToast("图片版本已保存，工作区待恢复同步", 4200);
      } else {
        addNote("agent", `图片工坊「${actionLabel}」已完成（${inputPath}，保存为 v${res.revision.revision}）。`);
        await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
        if (state.snapshot?.projectSessionId === origSessionId) {
          showToast(`已${actionLabel}并提交新版本（v${res.revision.revision}）`);
        }
      }
    } else {
      showToast(`${actionLabel}未通过验证门禁：${res.errorMessage ?? "已保留旧版"}`, 4200);
    }
  } catch (err) {
    if (state.snapshot?.projectSessionId === origSessionId) {
      showToast(`${actionLabel}失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  } finally {
    if (state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
    }
    updateStatusChrome();
    if (state.snapshot?.projectSessionId === origSessionId) {
      renderAssetsPanel();
    }
  }
}

function buildSpriteWorkshopDrawer(
  relPath: string,
  actionsDisabled: boolean,
  defaultW?: number,
  defaultH?: number,
): HTMLDivElement {
  const box = document.createElement("div");
  box.className = "sprite-workshop-box";

  const quickRow = document.createElement("div");
  quickRow.className = "sprite-workshop-actions";

  const tolLabel = document.createElement("label");
  tolLabel.style.display = "inline-flex";
  tolLabel.style.alignItems = "center";
  tolLabel.style.gap = "4px";
  tolLabel.style.fontSize = "11px";
  tolLabel.style.color = "var(--pm-text-2)";
  const tolSpan = document.createElement("span");
  tolSpan.textContent = "容差";
  const tolInput = document.createElement("input");
  tolInput.type = "number";
  tolInput.min = "0";
  tolInput.max = "120";
  tolInput.value = "28";
  tolInput.className = "text-field sprite-workshop-num";
  tolLabel.append(tolSpan, tolInput);

  const btnBgRemove = document.createElement("button");
  btnBgRemove.type = "button";
  btnBgRemove.className = "outline-btn";
  btnBgRemove.textContent = "抠图去背景";
  btnBgRemove.disabled = actionsDisabled;
  btnBgRemove.addEventListener("click", () => {
    const tol = Math.max(0, Math.min(255, Number(tolInput.value) || 28));
    void handleWorkshopProcess(relPath, { op: "bg_remove", tolerance: tol, feather: 6 }, "抠图去背景");
  });

  const btnTrim = document.createElement("button");
  btnTrim.type = "button";
  btnTrim.className = "outline-btn";
  btnTrim.textContent = "自动裁边";
  btnTrim.disabled = actionsDisabled;
  btnTrim.addEventListener("click", () => {
    void handleWorkshopProcess(relPath, { op: "trim", padding: 2 }, "自动裁边");
  });

  const pixelGridSelect = document.createElement("select");
  pixelGridSelect.className = "text-field";
  pixelGridSelect.style.height = "25px";
  pixelGridSelect.style.fontSize = "11px";
  pixelGridSelect.style.width = "auto";
  for (const [val, label] of [
    ["auto", "网格:自动"],
    ["16", "16×16"],
    ["32", "32×32"],
    ["64", "64×64"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    pixelGridSelect.appendChild(opt);
  }

  const btnFixPixel = document.createElement("button");
  btnFixPixel.type = "button";
  btnFixPixel.className = "primary-btn";
  btnFixPixel.textContent = "像素画修复";
  btnFixPixel.disabled = actionsDisabled;
  btnFixPixel.addEventListener("click", () => {
    const chosen = pixelGridSelect.value;
    const dim = chosen === "auto" ? undefined : Number(chosen);
    void handleWorkshopProcess(
      relPath,
      {
        op: "fix_pixel_art",
        ...(dim ? { targetWidth: dim, targetHeight: dim } : {}),
        preserveScale: true,
      },
      "像素画修复",
    );
  });

  const btnCheckPixel = document.createElement("button");
  btnCheckPixel.type = "button";
  btnCheckPixel.className = "outline-btn";
  btnCheckPixel.textContent = state.pixelArtCheckingPath === relPath ? "体检中…" : "像素画体检";
  btnCheckPixel.disabled = !state.snapshot || state.pixelArtCheckingPath === relPath;
  btnCheckPixel.addEventListener("click", () => {
    void handleCheckPixelArt(relPath);
  });

  quickRow.append(tolLabel, btnBgRemove, btnTrim, pixelGridSelect, btnFixPixel, btnCheckPixel);

  // Row 2: Grid split + Resize
  const row2 = document.createElement("div");
  row2.className = "sprite-workshop-row";

  const colsInput = document.createElement("input");
  colsInput.type = "number";
  colsInput.min = "1";
  colsInput.max = "32";
  colsInput.value = "4";
  colsInput.className = "text-field sprite-workshop-num";
  const rowsInput = document.createElement("input");
  rowsInput.type = "number";
  rowsInput.min = "1";
  rowsInput.max = "32";
  rowsInput.value = "1";
  rowsInput.className = "text-field sprite-workshop-num";
  const splitLabel = document.createElement("label");
  splitLabel.append("切帧 ", colsInput, "×", rowsInput);

  const btnSplit = document.createElement("button");
  btnSplit.type = "button";
  btnSplit.className = "outline-btn";
  btnSplit.style.height = "24px";
  btnSplit.style.fontSize = "11px";
  btnSplit.textContent = "雪碧图切帧";
  btnSplit.disabled = actionsDisabled;
  btnSplit.addEventListener("click", () => {
    const cols = Math.max(1, Math.min(32, Math.round(Number(colsInput.value) || 4)));
    const rows = Math.max(1, Math.min(32, Math.round(Number(rowsInput.value) || 1)));
    void handleWorkshopProcess(relPath, { op: "grid_split", cols, rows, skipEmpty: true }, `雪碧图切帧 (${cols}×${rows})`);
  });

  const wInput = document.createElement("input");
  wInput.type = "number";
  wInput.min = "4";
  wInput.max = "2048";
  wInput.value = String(defaultW && defaultW > 0 ? defaultW : 64);
  wInput.className = "text-field sprite-workshop-num";
  const hInput = document.createElement("input");
  hInput.type = "number";
  hInput.min = "4";
  hInput.max = "2048";
  hInput.value = String(defaultH && defaultH > 0 ? defaultH : 64);
  hInput.className = "text-field sprite-workshop-num";
  const interpSelect = document.createElement("select");
  interpSelect.className = "text-field";
  interpSelect.style.height = "24px";
  interpSelect.style.fontSize = "11px";
  interpSelect.style.width = "auto";
  for (const [val, lbl] of [
    ["nearest", "最近邻(像素)"],
    ["bilinear", "双线性"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = lbl;
    interpSelect.appendChild(o);
  }
  const resizeLabel = document.createElement("label");
  resizeLabel.append("缩放 ", wInput, "×", hInput);

  const btnResize = document.createElement("button");
  btnResize.type = "button";
  btnResize.className = "outline-btn";
  btnResize.style.height = "24px";
  btnResize.style.fontSize = "11px";
  btnResize.textContent = "应用缩放";
  btnResize.disabled = actionsDisabled;
  btnResize.addEventListener("click", () => {
    const width = Math.max(4, Math.min(2048, Math.round(Number(wInput.value) || 64)));
    const height = Math.max(4, Math.min(2048, Math.round(Number(hInput.value) || 64)));
    const interpolation = interpSelect.value === "bilinear" ? "bilinear" : "nearest";
    void handleWorkshopProcess(relPath, { op: "resize", width, height, interpolation }, `缩放至 ${width}×${height}`);
  });

  row2.append(splitLabel, btnSplit, resizeLabel, interpSelect, btnResize);
  box.append(quickRow, row2);

  // Pixel-art inspection report (read-only)
  const report = state.pixelArtCheckByPath.get(relPath);
  if (report) {
    const reportEl = document.createElement("div");
    reportEl.className = "pixel-check-report";
    const head = document.createElement("div");
    head.className = "pixel-check-head";
    const summary = document.createElement("strong");
    summary.textContent = `${report.passed ? "✓ 像素画体检通过" : "⚠ 检测到像素画瑕疵"} · 逻辑网格 ${report.logicalWidth}×${report.logicalHeight} · ${report.scale}x · ${report.paletteSize} 色`;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "outline-btn";
    clearBtn.style.height = "20px";
    clearBtn.style.fontSize = "10px";
    clearBtn.textContent = "收起报告";
    clearBtn.addEventListener("click", () => {
      state.pixelArtCheckByPath.delete(relPath);
      renderAssetsPanel();
    });
    head.append(summary, clearBtn);

    const grid = document.createElement("div");
    grid.className = "pixel-check-grid";
    for (const item of report.items) {
      const pill = document.createElement("div");
      const statusCls = item.status === "fail" ? "is-fail" : item.status === "pass" ? "is-pass" : "";
      const icon = item.status === "fail" ? "✕" : item.status === "pass" ? "✓" : "•";
      pill.className = `pixel-check-pill ${statusCls}`.trim();
      const nameEl = document.createElement("strong");
      nameEl.textContent = `${icon} ${item.labelZh}`;
      const detailEl = document.createElement("span");
      detailEl.textContent = item.expected ? `${item.value}（期望 ${item.expected}）` : item.value;
      pill.append(nameEl, detailEl);
      grid.appendChild(pill);
    }
    reportEl.append(head, grid);
    box.appendChild(reportEl);
  }

  return box;
}

function renderArtBiblePaletteSwatches(rawValue: string): void {
  const { colors } = parseHexPaletteInput(rawValue);
  dom.artBiblePaletteSwatches.innerHTML = "";
  for (const hex of colors) {
    const pill = document.createElement("span");
    pill.className = "art-palette-swatch";
    const dot = document.createElement("span");
    dot.className = "art-palette-dot";
    dot.style.background = hex;
    const label = document.createElement("span");
    label.textContent = hex;
    pill.append(dot, label);
    dom.artBiblePaletteSwatches.appendChild(pill);
  }
}

function loadArtBibleDraft(draft: ArtBibleDraft | null): void {
  state.artBibleDraft = draft;
  const art = draft?.artDirection;
  state.artBiblePresetId = art?.presetId ?? "custom";
  dom.artBibleStyleInput.value = art?.stylePrompt ?? "";
  dom.artBiblePaletteInput.value = art?.paletteHex?.join(", ") ?? "";
  dom.artBibleLightingInput.value = art?.lighting ?? "";
  dom.artBibleCameraInput.value = art?.cameraStyle ?? "";
  dom.artBibleAvoidInput.value = art?.avoidList?.join(", ") ?? "";
  renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
}

function artBibleDraftForSnapshot(snap: StudioProjectSnapshot | null): ArtBibleDraft | null {
  const pending = snap && snap.syncState.syncedCasVersion < snap.pointers.casVersion;
  const previouslySaved = state.artBibleDraft?.projectSessionId === snap?.projectSessionId &&
    state.artBibleDraft?.waitingForCasVersion === snap?.pointers.casVersion ? state.artBibleDraft?.artDirection : null;
  return snap && {
    projectSessionId: snap.projectSessionId,
    revision: snap.pointers.previewRev,
    casVersion: snap.pointers.casVersion,
    artDirection: (pending ? previouslySaved : snap.constraints?.artDirection) ?? null,
  };
}

function holdArtBibleForSnapshot(snap: StudioProjectSnapshot, artDirection: ArtDirection | null): void {
  if (state.snapshot?.projectSessionId !== snap.projectSessionId ||
      state.snapshot.pointers.casVersion > snap.pointers.casVersion) return;
  loadArtBibleDraft({ ...artBibleDraftForSnapshot(snap)!, artDirection, waitingForCasVersion: snap.pointers.casVersion + 1 });
}

function canEditArtBible(snap: StudioProjectSnapshot | null): boolean {
  const draft = state.artBibleDraft;
  return Boolean(snap && draft?.projectSessionId === snap.projectSessionId &&
    draft.revision === snap.pointers.previewRev && draft.casVersion === snap.pointers.casVersion &&
    draft.waitingForCasVersion === undefined && !state.projectSwitching && !isAnyWriteRunning() &&
    !stage.getAbState()?.active && !isSyncPendingSnapshot(snap) && !snap.needsRepair);
}

function renderArtBibleCard(): void {
  const snap = state.snapshot;
  const savedArt = state.artBibleDraft?.artDirection;
  const canEdit = canEditArtBible(snap);

  if (savedArt) {
    const presetMeta = ART_DIRECTION_PRESETS.find((p) => p.id === savedArt.presetId);
    dom.artBibleStatusBadge.textContent = presetMeta ? `已启用 · ${presetMeta.labelZh}` : "已启用 · 自定义";
    dom.artBibleStatusBadge.classList.add("saved");
  } else {
    dom.artBibleStatusBadge.textContent = state.artBibleDraft?.waitingForCasVersion !== undefined
      ? "等待版本更新" : snap ? "未设定" : "需打开项目";
    dom.artBibleStatusBadge.classList.remove("saved");
  }

  dom.artBiblePresetChips.innerHTML = "";
  for (const preset of ART_DIRECTION_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `art-preset-chip${state.artBiblePresetId === preset.id ? " active" : ""}`;
    btn.textContent = preset.labelZh;
    btn.title = preset.taglineZh;
    btn.disabled = !canEdit;
    btn.addEventListener("click", () => {
      if (!canEditArtBible(state.snapshot)) return;
      state.artBiblePresetId = preset.id;
      dom.artBibleStyleInput.value = preset.stylePrompt;
      dom.artBiblePaletteInput.value = preset.paletteHex.join(", ");
      dom.artBibleLightingInput.value = preset.lighting;
      dom.artBibleCameraInput.value = preset.cameraStyle;
      dom.artBibleAvoidInput.value = preset.avoidList.join(", ");
      renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
      renderArtBibleCard();
    });
    dom.artBiblePresetChips.appendChild(btn);
  }

  dom.artBibleStyleInput.disabled = !canEdit;
  dom.artBiblePaletteInput.disabled = !canEdit;
  dom.artBibleLightingInput.disabled = !canEdit;
  dom.artBibleCameraInput.disabled = !canEdit;
  dom.artBibleAvoidInput.disabled = !canEdit;
  dom.btnArtBibleSave.disabled = !canEdit || !desktop.updateArtDirection;
  dom.btnArtBibleClear.disabled = !canEdit || !savedArt || !desktop.updateArtDirection;
  renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
}

async function handleSaveArtBible(clear = false): Promise<void> {
  const snap = state.snapshot;
  if (!snap || !canEditArtBible(snap) || !desktop.updateArtDirection) return;
  if (clear && !state.artBibleDraft?.artDirection) return;

  let payload: ArtDirection | null = null;
  if (!clear) {
    const { colors, invalid, excessCount } = parseHexPaletteInput(dom.artBiblePaletteInput.value);
    if (invalid.length || excessCount) {
      showToast([
        invalid.length ? `色板格式有误（需 #RRGGBB）：${invalid.join(", ")}` : "",
        excessCount ? `色板最多 8 色，超出 ${excessCount} 色` : "",
      ].filter(Boolean).join("。"), 4000);
      return;
    }
    const stylePrompt = dom.artBibleStyleInput.value.trim();
    const lighting = dom.artBibleLightingInput.value.trim();
    const cameraStyle = dom.artBibleCameraInput.value.trim();
    const avoidList = parseAvoidListInput(dom.artBibleAvoidInput.value);
    if (!stylePrompt && colors.length === 0 && !lighting && !cameraStyle && avoidList.length === 0) {
      showToast("请先选择预设或填写至少一项画风圣经内容");
      return;
    }
    payload = {
      presetId: state.artBiblePresetId,
      stylePrompt,
      paletteHex: colors,
      lighting,
      cameraStyle,
      avoidList,
    };
  }

  const sessionId = snap.projectSessionId;
  const turnToken = `artbible-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnPhase = clear ? "清除画风圣经" : "保存画风圣经";
  updateStatusChrome();
  renderArtBibleCard();

  try {
    const res = await desktop.updateArtDirection({
      projectId: snap.project.projectId,
      projectSessionId: sessionId,
      artDirection: payload,
      expectedRevision: snap.pointers.previewRev ?? 0,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken,
    });
    if (state.snapshot?.projectSessionId !== sessionId) return;
    if (res.committed) {
      holdArtBibleForSnapshot(snap, payload);
      const latest = await refreshSnapshot(sessionId);
      if (state.snapshot?.projectSessionId !== sessionId) return;
      renderAssetsPanel();
      renderVersionPopover();
      if (latest && latest.pointers.casVersion > snap.pointers.casVersion && latest.pointers.previewRev !== null) {
        addNote(
          "agent",
          clear
            ? `已清除项目画风圣经（保存为 v${latest.pointers.previewRev}）。`
            : `已保存项目画风圣经（v${latest.pointers.previewRev}）。后续 AI 对话与生图会带上这套设定。`,
        );
      }
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latest)) {
        showToast("画风设置已写入版本，重新打开项目可恢复工作区同步。");
      } else {
        showToast(clear ? "画风圣经已清除" : "画风圣经已保存");
      }
    } else {
      showToast(`保存画风圣经未通过：${res.errorMessage ?? "请稍后重试"}`, 4000);
    }
  } catch (err) {
    if (state.snapshot?.projectSessionId === sessionId) {
      showToast(`保存画风圣经失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    }
  } finally {
    if (state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
    }
    updateStatusChrome();
    renderArtBibleCard();
  }
}

async function refreshProjectSkills(snap: StudioProjectSnapshot | null): Promise<void> {
  const seq = ++state.projectSkillsSeq;
  if (!snap || !desktop.listProjectSkills) return;
  const sessionId = snap.projectSessionId;
  try {
    const res = await desktop.listProjectSkills({
      projectId: snap.project.projectId,
      projectSessionId: sessionId,
    });
    if (seq !== state.projectSkillsSeq || state.snapshot?.projectSessionId !== sessionId) return;
    state.projectSkillsSessionId = sessionId;
    state.projectSkills = res.skills;
    if (document.activeElement === dom.composerInput && !state.imeComposing) updateSkillMentionFromComposer();
    if (dom.skillsStudioModal.classList.contains("open")) renderSkillsStudioModal();
  } catch {
    // Keep this session's last catalog and its unsaved drafts if refreshing fails.
  }
}

const skillMentionBlur = createSkillMentionBlurGate(
  () => document.activeElement === dom.composerInput,
  closeSkillMentionPopover,
);

function resetProjectSkillContext(): void {
  ++state.projectSkillsSeq;
  state.projectSkillsSessionId = null;
  state.projectSkills = [];
  state.skillsModalSelectedSlug = null;
  state.skillsModalCreatingNew = false;
  state.skillEditorDraft = null;
  state.skillMutation = null;
  closeSkillsStudioModal();
  closeSkillMentionPopover();
  renderSkillsStudioModal();
}

function closeSkillMentionPopover(): void {
  skillMentionBlur.cancel();
  state.skillMentionOpen = false;
  state.skillMentionMatches = [];
  state.skillMentionIndex = 0;
  dom.skillMentionPopover?.classList.add("hidden");
}

function skillScopeLabel(scope: ProjectSkillSummary["scope"]): string {
  if (scope === "project") return "项目自定义";
  if (scope === "engine") return "引擎技能";
  return "工坊技能";
}

function renderSkillMentionPopover(): void {
  if (!state.skillMentionOpen || state.skillMentionMatches.length === 0) {
    dom.skillMentionPopover.classList.add("hidden");
    return;
  }
  dom.skillMentionPopover.classList.remove("hidden");
  dom.skillMentionList.innerHTML = "";
  const clampedIdx = Math.max(0, Math.min(state.skillMentionMatches.length - 1, state.skillMentionIndex));
  state.skillMentionIndex = clampedIdx;
  state.skillMentionMatches.forEach((skill, idx) => {
    const item = document.createElement("button");
    item.type = "button";
    item.role = "option";
    item.className = `skill-mention-item${idx === clampedIdx ? " active" : ""}`;
    item.setAttribute("aria-selected", idx === clampedIdx ? "true" : "false");
    const top = document.createElement("div");
    top.className = "skill-mention-top";
    const slugEl = document.createElement("span");
    slugEl.className = "skill-mention-slug";
    slugEl.textContent = `$${skill.slug}`;
    const badge = document.createElement("span");
    badge.className = "secret-badge";
    badge.textContent = skillScopeLabel(skill.scope);
    top.append(slugEl, badge);
    const desc = document.createElement("span");
    desc.className = "skill-mention-desc";
    desc.textContent = skill.description || skill.name;
    item.append(top, desc);
    item.addEventListener("mousedown", (e) => {
      e.preventDefault();
      insertSelectedSkillMention(skill.slug);
    });
    dom.skillMentionList.appendChild(item);
  });
}

function currentProjectSkills(): ProjectSkillSummary[] {
  return !state.projectSwitching && state.projectSkillsSessionId === state.snapshot?.projectSessionId
    ? state.projectSkills : [];
}

function liveSkillMention() {
  const { value, selectionStart, selectionEnd } = dom.composerInput;
  return selectionStart !== null && selectionStart === selectionEnd
    ? findActiveSkillTrigger(value, selectionStart) : null;
}

function insertSelectedSkillMention(slug: string, explicitInsert = false): boolean {
  const skills = currentProjectSkills();
  if (state.imeComposing || !skills.some((skill) => skill.slug === slug)) return false;
  const trigger = liveSkillMention();
  if (!trigger) {
    if (!explicitInsert) return false;
    const cur = dom.composerInput.value;
    const prefix = cur && !/\s$/.test(cur) ? `${cur} ` : cur;
    dom.composerInput.value = `${prefix}$${slug} `;
    dom.composerInput.focus();
    dom.composerInput.setSelectionRange(dom.composerInput.value.length, dom.composerInput.value.length);
    closeSkillMentionPopover();
    return true;
  }
  if (!explicitInsert && !filterSkillsForQuery(skills, trigger.query).slice(0, 8).some((skill) => skill.slug === slug)) return false;
  const { nextText, nextCursor } = applySkillCompletion(dom.composerInput.value, trigger, slug);
  dom.composerInput.value = nextText;
  dom.composerInput.focus();
  dom.composerInput.setSelectionRange(nextCursor, nextCursor);
  closeSkillMentionPopover();
  return true;
}

function updateSkillMentionFromComposer(): void {
  const trigger = liveSkillMention();
  if (!trigger) {
    closeSkillMentionPopover();
    return;
  }
  const matches = filterSkillsForQuery(currentProjectSkills(), trigger.query).slice(0, 8);
  if (matches.length === 0) {
    closeSkillMentionPopover();
    return;
  }
  const previousSlug = state.skillMentionMatches[state.skillMentionIndex]?.slug;
  state.skillMentionMatches = matches;
  state.skillMentionOpen = true;
  state.skillMentionIndex = Math.max(0, matches.findIndex((skill) => skill.slug === previousSlug));
  renderSkillMentionPopover();
}

function renderSkillsStudioModal(): void {
  dom.skillsStudioList.innerHTML = "";
  const snap = state.projectSwitching ? null : state.snapshot;
  const skills = currentProjectSkills();
  const creating = Boolean(snap && state.skillsModalCreatingNew);
  const selectedSlug = creating ? null : state.skillsModalSelectedSlug ?? skills[0]?.slug ?? null;
  const active = skills.find((skill) => skill.slug === selectedSlug);
  const draft = snap && (creating || selectedSlug)
    ? resolveSkillDraft(state.skillDrafts, snap.projectSessionId, selectedSlug, active)
    : null;
  state.skillEditorDraft = draft;
  state.skillsModalSelectedSlug = draft?.loadedSlug ?? null;
  if (skills.length === 0) {
    const empty = document.createElement("div");
    empty.className = "agent-muted";
    empty.style.padding = "8px";
    empty.textContent = snap ? "当前项目暂无已加载技能，点右上角「+ 新建项目技能」创建。" : "请先打开或创建一个项目。";
    dom.skillsStudioList.appendChild(empty);
  }
  for (const s of skills) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `skills-list-item${!state.skillsModalCreatingNew && state.skillsModalSelectedSlug === s.slug ? " active" : ""}`;
    const top = document.createElement("div");
    top.className = "skill-mention-top";
    const slugEl = document.createElement("span");
    slugEl.className = "skill-mention-slug";
    slugEl.textContent = `$${s.slug}`;
    const badge = document.createElement("span");
    badge.className = "secret-badge";
    badge.textContent = skillScopeLabel(s.scope);
    top.append(slugEl, badge);
    const desc = document.createElement("span");
    desc.className = "skill-mention-desc";
    desc.textContent = s.description || s.name;
    btn.append(top, desc);
    btn.addEventListener("click", () => {
      if (!snap || state.projectSwitching || state.snapshot?.projectSessionId !== snap.projectSessionId) return;
      state.skillsModalCreatingNew = false;
      state.skillsModalSelectedSlug = s.slug;
      renderSkillsStudioModal();
    });
    dom.skillsStudioList.appendChild(btn);
  }

  const editable = canWriteSkillDraft(draft, snap?.projectSessionId, state.projectSwitching);
  const busy = state.skillMutation?.projectSessionId === snap?.projectSessionId && Boolean(snap);
  dom.skillEditorScopeBadge.textContent = creating ? "新建项目技能" : active ? skillScopeLabel(active.scope) : "只读";
  dom.btnSkillInsertComposer.classList.toggle("hidden", !active || creating);
  dom.btnSkillDelete.classList.toggle("hidden", !active?.editable || !editable || creating);
  dom.btnSkillSave.classList.toggle("hidden", !editable);
  dom.btnSkillNew.disabled = !snap || busy;
  dom.btnSkillSave.disabled = busy || !editable;
  dom.btnSkillDelete.disabled = busy || !editable;

  dom.inpSkillSlug.readOnly = !creating || busy;
  dom.inpSkillName.readOnly = !editable || busy;
  dom.inpSkillDesc.readOnly = !editable || busy;
  dom.inpSkillBody.readOnly = !editable || busy;
  dom.inpSkillSlug.value = draft?.slug ?? "";
  dom.inpSkillName.value = draft?.name ?? "";
  dom.inpSkillDesc.value = draft?.description ?? "";
  dom.inpSkillBody.value = draft?.body ?? "";

  if (creating) {
    dom.skillEditorHint.textContent = "项目自定义技能保存在 .pressmake/skills/<slug>/SKILL.md，随时可用 $<slug> 显式调用";
  } else {
    dom.skillEditorHint.textContent = editable
      ? "可编辑项目自定义技能；修改保存后下次对话立即生效"
      : active ? "内置技能为只读；如需定制同名规则，可点击「+ 新建项目技能」用相同 slug 覆盖" : "";
  }
}

async function openSkillsStudioModal(): Promise<void> {
  closeSkillMentionPopover();
  const snap = state.snapshot;
  if (!snap || state.projectSwitching) {
    showToast("请先打开或创建一个项目");
    return;
  }
  state.skillsModalCreatingNew = false;
  dom.skillsStudioModal.classList.add("open");
  dom.skillsStudioModal.setAttribute("aria-hidden", "false");
  renderSkillsStudioModal();
  await refreshProjectSkills(snap);
}

function closeSkillsStudioModal(): void {
  dom.skillsStudioModal.classList.remove("open");
  dom.skillsStudioModal.setAttribute("aria-hidden", "true");
}

function captureSkillEditorDraft(): ProjectSkillDraft | null {
  const draft = state.skillEditorDraft;
  if (!canWriteSkillDraft(draft, state.snapshot?.projectSessionId, state.projectSwitching) || state.skillMutation ||
      !dom.skillsStudioModal.classList.contains("open")) return null;
  const edited = {
    ...draft,
    slug: draft.loadedSlug ?? dom.inpSkillSlug.value,
    // Text inputs display a single line. Keep the original YAML scalar if the displayed value was untouched.
    name: dom.inpSkillName.value === draft.name.replace(/[\r\n]/g, "") ? draft.name : dom.inpSkillName.value,
    description: dom.inpSkillDesc.value === draft.description.replace(/[\r\n]/g, "")
      ? draft.description : dom.inpSkillDesc.value,
    body: dom.inpSkillBody.value,
  };
  state.skillEditorDraft = edited;
  state.skillDrafts.set(skillDraftKey(draft.projectSessionId, draft.loadedSlug), edited);
  return edited;
}

async function handleSaveProjectSkillFromModal(): Promise<void> {
  const snap = state.snapshot;
  if (!snap || !desktop.saveProjectSkill) return;
  const draft = captureSkillEditorDraft();
  if (!draft) return;
  const slug = draft.slug.trim().toLowerCase();
  const name = draft.name.trim() || slug;
  const description = draft.description.trim();
  const body = draft.body.trim();
  if (!SKILL_SLUG_PATTERN.test(slug)) {
    showToast("技能短名需为 2-48 位小写字母、数字或短横线，且至少含一个字母（如 boss-waves）", 3600);
    return;
  }
  if (!body) {
    showToast("请填写技能规范正文（Markdown）");
    return;
  }
  const sessionId = draft.projectSessionId;
  const mutation = { projectSessionId: sessionId };
  const isCurrent = () => state.skillMutation === mutation &&
    !state.projectSwitching && state.snapshot?.projectSessionId === sessionId;
  state.skillMutation = mutation;
  renderSkillsStudioModal();
  try {
    const res = await desktop.saveProjectSkill({
      projectId: snap.project.projectId,
      projectSessionId: sessionId,
      slug,
      name,
      description,
      body,
      expectedSha256Hex: draft.expectedSha256Hex!,
    });
    if (!isCurrent()) return;
    ++state.projectSkillsSeq;
    state.projectSkillsSessionId = sessionId;
    state.projectSkills = [res.skill, ...state.projectSkills.filter((skill) => skill.slug !== res.skill.slug)];
    state.skillDrafts.delete(skillDraftKey(sessionId, draft.loadedSlug));
    if (state.skillEditorDraft === draft) {
      state.skillsModalCreatingNew = false;
      state.skillsModalSelectedSlug = res.skill.slug;
    }
    await refreshProjectSkills(snap);
    if (isCurrent()) showToast(`已保存项目技能 $${res.skill.slug}`);
  } catch (err) {
    if (isCurrent()) showToast(`保存技能失败：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    if (isCurrent()) {
      state.skillMutation = null;
      renderSkillsStudioModal();
    }
  }
}

async function handleDeleteProjectSkillFromModal(): Promise<void> {
  const snap = state.snapshot;
  const draft = state.skillEditorDraft;
  if (!snap || !desktop.deleteProjectSkill || state.skillMutation || !dom.skillsStudioModal.classList.contains("open") ||
      !canWriteSkillDraft(draft, snap.projectSessionId, state.projectSwitching) || !draft.loadedSlug ||
      draft.loadedSlug !== state.skillsModalSelectedSlug) return;
  const slug = draft.loadedSlug;
  const sessionId = draft.projectSessionId;
  const mutation = { projectSessionId: sessionId };
  const isCurrent = () => state.skillMutation === mutation &&
    !state.projectSwitching && state.snapshot?.projectSessionId === sessionId;
  state.skillMutation = mutation;
  renderSkillsStudioModal();
  try {
    await desktop.deleteProjectSkill({
      projectId: snap.project.projectId,
      projectSessionId: sessionId,
      slug,
    });
    if (!isCurrent()) return;
    ++state.projectSkillsSeq;
    state.projectSkills = state.projectSkills.filter((skill) => skill.slug !== slug);
    state.skillDrafts.delete(skillDraftKey(sessionId, slug));
    if (state.skillsModalSelectedSlug === slug) state.skillsModalSelectedSlug = null;
    await refreshProjectSkills(snap);
    if (isCurrent()) showToast(`已删除项目技能 $${slug}`);
  } catch (err) {
    if (isCurrent()) showToast(`删除技能失败：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    if (isCurrent()) {
      state.skillMutation = null;
      renderSkillsStudioModal();
    }
  }
}

function applyAssetsCategoryFilter(): void {
  const snap = state.snapshot;
  const hasGlb = state.workspaceHasGlb ?? snap?.assetsManifest?.slots.some((slot) => /\.glb$/i.test(slot.adoptedPath));
  const supportsModels = Boolean(snap && (snap.project.engineId !== "phaser-2d" || hasGlb));
  if (!supportsModels && state.assetsCategory === "model3d") state.assetsCategory = "all";
  const cat = state.assetsCategory;
  for (const btn of dom.assetsCatPills.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
    btn.classList.toggle("hidden", !supportsModels && btn.dataset.assetsCat === "model3d");
    const active = btn.dataset.assetsCat === cat;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  const showVisual = cat === "all" || cat === "visual";
  const showAudio = cat === "all" || cat === "audio";
  const showModel3d = supportsModels && (cat === "all" || cat === "model3d");
  dom.assetsVisualSection.classList.toggle("hidden", !showVisual);
  dom.assetsArtBibleSection.classList.toggle("hidden", !showVisual);
  dom.assetsSfxSection.classList.toggle("hidden", !showAudio);
  dom.assetsTtsSection.classList.toggle("hidden", !showAudio);
  dom.assets3dSection.classList.toggle("hidden", !showModel3d);
  dom.workspaceMediaSection.classList.toggle("hidden", !(cat === "all" || cat === "audio" || cat === "model3d"));
}

function renderAssetsPanel(): void {
  applyAssetsCategoryFilter();
  renderArtBibleCard();
  renderMediaCapabilitiesUi();
  renderProceduralSfxStudio();
  renderProcedural3DStudio();
  dom.assetSlotGrid.innerHTML = "";
  const snap = state.snapshot;
  const allSlots = snap?.assetsManifest?.slots ?? [];
  const visualSlots = allSlots.filter((s) => isVisualSlotKind(s.kind));
  dom.assetSlotGrid.classList.toggle("creator-target-focus", state.creatorTarget?.tab === "assets" && state.creatorTarget.slotId === null);
  const manifestPaths = new Set(visualSlots.map((s) => s.adoptedPath.replace(/^\.?\//, "")));
  const extraImages = state.workspaceImages.filter(
    (f) => !manifestPaths.has(f.path.replace(/^\.?\//, "")),
  );

  const syncPending = isSyncPendingSnapshot(snap);
  const inAb = Boolean(stage.getAbState()?.active);
  const actionsDisabled =
    isAnyWriteRunning() ||
    inAb ||
    syncPending ||
    !snap ||
    snap.pointers.previewRev === null;

  if (visualSlots.length === 0 && extraImages.length === 0) {
    const emptyCard = document.createElement("div");
    emptyCard.className = "asset-empty-card";
    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "slot-title";
    title.textContent = snap ? "当前项目还没有生成图片素材（如开始界面海报或贴图）" : "打开项目后显示图片与视觉素材";
    const sub = document.createElement("div");
    sub.className = "slot-sub";
    sub.textContent = snap
      ? "点击右侧按钮可让 AI 自动生成标题主视觉海报并接入开始界面。"
      : "支持缩略图直出、点击放大预览、一键 AI 生成或导入本地图片。";
    left.append(title, sub);
    emptyCard.appendChild(left);

    if (snap) {
      const imgReady = getEffectiveMediaCapabilities().imageAvailable && isAiReady();
      const genBackdropBtn = document.createElement("button");
      genBackdropBtn.type = "button";
      genBackdropBtn.className = imgReady ? "primary-btn" : "outline-btn";
      genBackdropBtn.textContent = "让 AI 生成开始界面海报";
      genBackdropBtn.disabled = isAnyWriteRunning() || inAb || syncPending || snap.needsRepair;
      genBackdropBtn.addEventListener("click", () => {
        const prompt =
          "请调用图像生成工具为当前游戏的开始界面生成一张高辨识度主视觉海报（保存为 assets/title-backdrop.png，画面留出标题和开始按钮安全区，不要在图里直接画文字），将其以 poster 槽位登记到 src/assets.manifest.json（含真实宽高与 sha256），并在游戏开始界面中实际渲染展示，保留现有玩法和试玩检查通过。";
        if (!getEffectiveMediaCapabilities().imageAvailable) {
          void openAiSettingsModal("providers", undefined, { providerFilter: "image" });
          return;
        }
        if (!isAiReady()) {
          void openAiSettingsModal("agent");
          return;
        }
        setComposerMode("execute");
        addNote("user", "为开始界面生成主视觉海报并接入标题画面");
        void runAiAgentTurn(prompt);
      });
      emptyCard.appendChild(genBackdropBtn);
    }

    dom.assetSlotGrid.appendChild(emptyCard);
    return;
  }

  for (const slot of visualSlots) {
    const wrap = document.createElement("div");
    wrap.className = "slot-row slot-row-wrap";
    wrap.dataset.assetSlotId = slot.slotId;
    wrap.classList.toggle("creator-target-focus", state.creatorTarget?.tab === "assets" && state.creatorTarget.slotId === slot.slotId);

    const topRow = document.createElement("div");
    topRow.style.display = "flex";
    topRow.style.justifyContent = "space-between";
    topRow.style.alignItems = "center";
    topRow.style.width = "100%";
    topRow.style.gap = "10px";

    const left = document.createElement("div");
    left.className = "slot-left";
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.className = "slot-swatch";
    const info = document.createElement("div");
    const title = document.createElement("div");
    title.className = "slot-title";
    title.textContent = slot.label;
    const dimText =
      slot.expectedWidth && slot.expectedHeight ? `${slot.expectedWidth}×${slot.expectedHeight}` : "";
    const sub = document.createElement("div");
    sub.className = "slot-sub";
    sub.textContent = `${dimText ? `${dimText} · ` : ""}${slot.adoptedPath}`;
    info.append(title, sub);
    left.append(swatch, info);
    if (snap) {
      populateImageSwatch(swatch, snap, slot.adoptedPath, slot.label, sub, dimText || undefined);
    }

    const actions = document.createElement("div");
    actions.className = "slot-actions";

    const aiGenBtn = document.createElement("button");
    aiGenBtn.className = "primary-btn";
    aiGenBtn.dataset.genSlotId = slot.slotId;
    aiGenBtn.textContent = "AI 生成贴图";
    aiGenBtn.disabled = actionsDisabled;
    aiGenBtn.addEventListener("click", () => {
      state.openAssetGenSlotId = state.openAssetGenSlotId === slot.slotId ? null : slot.slotId;
      renderAssetsPanel();
    });

    const importBtn = document.createElement("button");
    importBtn.className = "outline-btn";
    importBtn.dataset.slotId = slot.slotId;
    importBtn.textContent = "导入本地图片";
    importBtn.disabled = actionsDisabled;
    importBtn.addEventListener("click", () => {
      void handleImportAsset(slot.slotId);
    });

    actions.append(aiGenBtn, importBtn);
    if (slot.adoptedPath.toLowerCase().endsWith(".png")) {
      const workshopBtn = document.createElement("button");
      workshopBtn.type = "button";
      workshopBtn.className = "outline-btn";
      workshopBtn.textContent = state.openWorkshopPath === slot.adoptedPath ? "收起工坊" : "工坊处理";
      workshopBtn.disabled = !snap;
      workshopBtn.addEventListener("click", () => {
        state.openWorkshopPath = state.openWorkshopPath === slot.adoptedPath ? null : slot.adoptedPath;
        if (state.openWorkshopPath) state.openAssetGenSlotId = null;
        renderAssetsPanel();
      });
      actions.appendChild(workshopBtn);
    }
    topRow.append(left, actions);
    wrap.appendChild(topRow);

    if (state.openWorkshopPath === slot.adoptedPath) {
      wrap.appendChild(
        buildSpriteWorkshopDrawer(slot.adoptedPath, actionsDisabled, slot.expectedWidth, slot.expectedHeight),
      );
    }

    if (state.openAssetGenSlotId === slot.slotId) {
      const caps = getEffectiveMediaCapabilities();
      const imageModels = caps.availableModels.image;
      const draft: SlotImageDraft = state.slotImageDrafts.get(slot.slotId) ?? { prompt: "", useReference: true, model: "" };
      state.slotImageDrafts.set(slot.slotId, draft);
      const candidate = draft.candidate?.casVersion === snap?.pointers.casVersion ? draft.candidate : undefined;

      const genBox = document.createElement("div");
      genBox.className = "slot-gen-box";
      const promptInput = document.createElement("input");
      promptInput.className = "text-field";
      promptInput.type = "text";
      promptInput.value = draft.prompt;
      promptInput.disabled = actionsDisabled;
      promptInput.setAttribute("aria-label", "描述候选贴图");
      promptInput.placeholder = `描述想要的新「${slot.label}」（如：发光的蒸汽朋克飞艇，俯视角透明底）…`;
      promptInput.addEventListener("input", () => { draft.prompt = promptInput.value; });

      const modelRow = document.createElement("div");
      modelRow.className = "slot-gen-model-row";
      const modelLabel = document.createElement("span");
      modelLabel.className = "slot-gen-model-label";
      modelLabel.textContent = "生图模型";
      const modelSelect = document.createElement("select");
      modelSelect.className = "text-field slot-gen-model-select";
      const defaultOpt = document.createElement("option");
      defaultOpt.value = "";
      defaultOpt.textContent = caps.resolvedDefaults.image
        ? `默认（${caps.resolvedDefaults.image.providerName} · ${caps.resolvedDefaults.image.displayName}）`
        : "默认（先连接支持生图的服务商）";
      modelSelect.appendChild(defaultOpt);
      for (const m of imageModels) {
        const opt = document.createElement("option");
        opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
        opt.textContent = `${m.providerName} · ${m.displayName}`;
        modelSelect.appendChild(opt);
      }
      modelSelect.value = [...modelSelect.options].some((opt) => opt.value === draft.model) ? draft.model : "";
      modelSelect.disabled = actionsDisabled || imageModels.length === 0;
      modelSelect.addEventListener("change", () => {
        draft.model = modelSelect.value;
      });
      modelRow.append(modelLabel, modelSelect);

      if (!caps.imageAvailable) {
        const setupBtn = document.createElement("button");
        setupBtn.type = "button";
        setupBtn.className = "outline-btn";
        setupBtn.textContent = "连接生图服务商";
        setupBtn.addEventListener("click", () => {
          void openAiSettingsModal("providers", undefined, { providerFilter: "image" });
        });
        modelRow.appendChild(setupBtn);
      }

      const row2 = document.createElement("div");
      row2.className = "slot-gen-row";
      const refLabel = document.createElement("label");
      refLabel.className = "toggle-row";
      refLabel.style.flex = "1";
      const refCheck = document.createElement("input");
      refCheck.type = "checkbox";
      refCheck.checked = draft.useReference;
      refCheck.disabled = actionsDisabled;
      refCheck.addEventListener("change", () => { draft.useReference = refCheck.checked; });
      const refSpan = document.createElement("span");
      refSpan.textContent = "参考当前贴图构图";
      refLabel.append(refCheck, refSpan);

      const submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = candidate ? "outline-btn" : "primary-btn";
      submitBtn.textContent = candidate ? "重新生成" : "生成候选贴图";
      submitBtn.disabled = actionsDisabled;
      submitBtn.addEventListener("click", () => {
        draft.model = modelSelect.value;
        void handleGenerateAssetForSlot(slot.slotId, draft, "preview");
      });

      row2.append(refLabel);
      if (!candidate) row2.appendChild(submitBtn);
      genBox.append(promptInput, modelRow, row2);
      if (candidate) {
        const candidateBox = document.createElement("div");
        candidateBox.className = "slot-candidate";
        const thumb = document.createElement("button");
        thumb.type = "button";
        thumb.className = "slot-swatch";
        thumb.title = "放大候选贴图";
        const img = document.createElement("img");
        img.src = candidate.dataUrl;
        img.alt = `${slot.label}的候选贴图`;
        thumb.appendChild(img);
        thumb.addEventListener("click", () => openAssetLightbox("候选贴图", slot.label, candidate.dataUrl));
        const caption = document.createElement("div");
        caption.className = "agent-muted";
        caption.textContent = "待采用 · 采用后保存为新版本";
        const adopt = document.createElement("button");
        adopt.type = "button";
        adopt.className = "primary-btn";
        adopt.textContent = "采用此图";
        adopt.disabled = actionsDisabled;
        adopt.addEventListener("click", () => void handleGenerateAssetForSlot(slot.slotId, draft, "adopt"));
        const candidateActions = document.createElement("div");
        candidateActions.className = "slot-actions";
        candidateActions.append(adopt, submitBtn);
        candidateBox.append(thumb, caption, candidateActions);
        genBox.appendChild(candidateBox);
      }
      wrap.appendChild(genBox);
    }

    dom.assetSlotGrid.appendChild(wrap);
  }

  for (const imgFile of extraImages) {
    const wrap = document.createElement("div");
    wrap.className = "slot-row slot-row-wrap";
    const topRow = document.createElement("div");
    topRow.style.display = "flex";
    topRow.style.justifyContent = "space-between";
    topRow.style.alignItems = "center";
    topRow.style.width = "100%";
    topRow.style.gap = "10px";

    const left = document.createElement("div");
    left.className = "slot-left";
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.className = "slot-swatch";
    const info = document.createElement("div");
    const title = document.createElement("div");
    title.className = "slot-title";
    title.textContent = imgFile.path.split("/").pop() ?? imgFile.path;
    const sub = document.createElement("div");
    sub.className = "slot-sub";
    sub.textContent = `${formatBytes(imgFile.bytes)} · ${imgFile.path}`;
    info.append(title, sub);
    left.append(swatch, info);
    if (snap) {
      populateImageSwatch(swatch, snap, imgFile.path, title.textContent, sub);
    }
    const right = document.createElement("div");
    right.className = "slot-actions";
    const badge = document.createElement("span");
    badge.className = "secret-badge";
    badge.textContent = "项目图片";
    right.appendChild(badge);
    if (imgFile.path.toLowerCase().endsWith(".png")) {
      const workshopBtn = document.createElement("button");
      workshopBtn.type = "button";
      workshopBtn.className = "outline-btn";
      workshopBtn.textContent = state.openWorkshopPath === imgFile.path ? "收起工坊" : "工坊处理";
      workshopBtn.disabled = !snap;
      workshopBtn.addEventListener("click", () => {
        state.openWorkshopPath = state.openWorkshopPath === imgFile.path ? null : imgFile.path;
        renderAssetsPanel();
      });
      right.appendChild(workshopBtn);
    }
    topRow.append(left, right);
    wrap.appendChild(topRow);
    if (state.openWorkshopPath === imgFile.path) {
      const cachedImg = snap ? state.mediaPreviewCache.get(mediaCacheKey(snap, imgFile.path)) : undefined;
      wrap.appendChild(
        buildSpriteWorkshopDrawer(imgFile.path, actionsDisabled, cachedImg?.width, cachedImg?.height),
      );
    }
    dom.assetSlotGrid.appendChild(wrap);
  }
}

function renderStageConsoleDrawer(): void {
  const entries = stage.getConsoleEntries();
  const errCount = entries.filter((e) => e.level === "error").length;
  const warnCount = entries.filter((e) => e.level === "warn").length;

  dom.btnConsoleToggle.classList.toggle("active", state.consoleOpen);
  dom.consoleErrBadge.textContent = String(errCount);
  dom.consoleErrBadge.classList.toggle("hidden", errCount === 0);
  dom.consoleWarnBadge.textContent = String(warnCount);
  dom.consoleWarnBadge.classList.toggle("hidden", warnCount === 0);
  dom.stageMoreErrBadge.textContent = String(errCount);
  dom.stageMoreErrBadge.classList.toggle("hidden", errCount === 0);
  dom.stageMoreWarnBadge.textContent = String(warnCount);
  dom.stageMoreWarnBadge.classList.toggle("hidden", warnCount === 0);
  const counts = [errCount ? `${errCount} 条运行错误` : "", warnCount ? `${warnCount} 条警告` : ""].filter(Boolean);
  dom.btnStageMore.setAttribute("aria-label", ["更多舞台工具", ...counts].join("，"));
  dom.stageConsoleDrawer.classList.toggle("hidden", !state.consoleOpen);

  for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
    pill.classList.toggle("active", pill.dataset.consoleFilter === state.consoleFilter);
  }

  const canFix = Boolean(
    (errCount > 0 || warnCount > 0) &&
      state.snapshot &&
      !isAnyWriteRunning() &&
      !stage.getAbState()?.active,
  );
  dom.btnConsoleSendAi.disabled = !canFix;

  if (!state.consoleOpen) return;

  const filtered = entries.filter((e) => {
    if (state.consoleFilter === "all") return true;
    if (state.consoleFilter === "log") return e.level === "log" || e.level === "info";
    return e.level === state.consoleFilter;
  });

  dom.stageConsoleList.innerHTML = "";
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "console-empty";
    empty.textContent =
      entries.length === 0 ? "当前预览无运行期日志或报错。" : "当前筛选条件下暂无日志。";
    dom.stageConsoleList.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const row = document.createElement("div");
    row.className = `console-entry level-${item.level}`;

    const top = document.createElement("div");
    top.className = "console-entry-top";

    const timeEl = document.createElement("span");
    timeEl.className = "console-time";
    const parsed = new Date(item.timestamp);
    timeEl.textContent = Number.isNaN(parsed.getTime())
      ? ""
      : parsed.toTimeString().slice(0, 8);

    const lvlEl = document.createElement("span");
    lvlEl.className = "console-level-tag";
    lvlEl.textContent =
      item.level === "error"
        ? "ERR"
        : item.level === "warn"
          ? "WARN"
          : item.level === "info"
            ? "INFO"
            : "LOG";

    const msgEl = document.createElement("span");
    msgEl.className = "console-entry-msg";
    msgEl.textContent = item.message;

    top.append(timeEl, lvlEl, msgEl);

    if (item.filename) {
      const locEl = document.createElement("span");
      locEl.className = "console-entry-loc";
      const shortFile = item.filename.split("/").pop() ?? item.filename;
      locEl.textContent = `${shortFile}${item.lineno !== undefined ? `:${item.lineno}` : ""}${item.colno !== undefined ? `:${item.colno}` : ""}`;
      top.appendChild(locEl);
    }

    row.appendChild(top);

    if (item.stack) {
      const pre = document.createElement("pre");
      pre.className = "console-entry-stack";
      pre.textContent = item.stack;
      row.appendChild(pre);
    }

    dom.stageConsoleList.appendChild(row);
  }
  dom.stageConsoleList.scrollTop = dom.stageConsoleList.scrollHeight;
}

async function handleSendConsoleErrorsToAi(): Promise<void> {
  const prompt = buildRuntimeConsoleRepairPrompt(stage.getConsoleEntries());
  if (!prompt) {
    showToast("当前没有可发送给 AI 的报错或警告");
    return;
  }
  if (!isAiReady()) {
    showToast("请先连接 AI 引擎再发送运行期报错修复");
    void openAiSettingsModal();
    return;
  }
  const errCount = stage.getConsoleEntries().filter((e) => e.level === "error").length;
  setComposerMode("execute");
  addNote("user", `修复运行期控制台报错（${errCount > 0 ? `${errCount} 条错误` : "运行期警告"}）`);
  await runAiAgentTurn(prompt);
}

function setStageMoreOpen(open: boolean): void {
  if (open) {
    const anchor = dom.btnStageMore.getBoundingClientRect();
    dom.stageMorePopover.style.top = `${anchor.bottom + 7}px`;
    dom.stageMorePopover.style.right = `${Math.max(12, window.innerWidth - anchor.right)}px`;
    dom.stageMorePopover.showPopover();
  } else if (dom.stageMorePopover.matches(":popover-open")) {
    dom.stageMorePopover.hidePopover();
  }
  dom.stageMorePopover.classList.toggle("open", open);
  dom.btnStageMore.setAttribute("aria-expanded", String(open));
}

function setStageFullscreen(enabled: boolean): void {
  if (enabled && !stage.getCurrentPreview()) return;
  if (state.stageFullscreen === enabled) return;
  state.stageFullscreen = enabled;
  dom.appWindow.classList.toggle("stage-fullscreen", enabled);
  dom.btnExitFullscreen.classList.toggle("hidden", !enabled);
  dom.btnStageFullscreen.classList.toggle("active", enabled);
  setStageMoreOpen(false);
  updateStatusChrome();
  if (enabled) {
    const reqFs = dom.appWindow.requestFullscreen?.bind(dom.appWindow);
    if (reqFs) {
      void Promise.resolve(reqFs()).catch(() => {});
    }
  } else if (typeof document !== "undefined" && document.fullscreenElement) {
    void document.exitFullscreen?.().catch(() => {});
  }
}

function renderLanPreviewModal(): void {
  const info = state.lanPreview;
  if (!info || !info.active) {
    dom.lanQrCard.classList.add("hidden");
    dom.lanUrlControls.classList.add("hidden");
    dom.lanQrImg.removeAttribute("src");
    return;
  }
  const revTxt = info.revision !== null ? `v${info.revision}` : "草稿";
  dom.lanMetaLabel.textContent = `当前共享：${revTxt} · seed=${info.seed} · 场景 ${info.sceneId}`;
  dom.lanStatusText.textContent = "用同一局域网下的手机或平板相机扫码，即可在浏览器直接试玩";
  dom.lanQrImg.src = formatQrSvgDataUrl(info.qrSvg);
  dom.lanQrCard.classList.remove("hidden");
  dom.lanUrlControls.classList.remove("hidden");

  const urls = info.allUrls.length > 0 ? info.allUrls : [info.url];
  dom.lanUrlSelect.innerHTML = "";
  for (const u of urls) {
    const opt = document.createElement("option");
    opt.value = u;
    opt.textContent = u === info.url ? `${u}（主推荐）` : u;
    dom.lanUrlSelect.appendChild(opt);
  }
  dom.lanUrlSelect.value = info.url;
  dom.lanUrlSelectWrap.classList.toggle("hidden", urls.length <= 1);
  dom.lanUrlInput.value = info.url;
  dom.lanAltIpHint.classList.add("hidden");
  dom.lanAltIpHint.textContent = "";
}

async function openLanPreviewModal(): Promise<void> {
  const snap = state.snapshot;
  if (!snap) return;
  if (typeof desktop.startLanPreview !== "function") {
    showToast("当前宿主暂不支持局域网扫码试玩");
    return;
  }
  dom.lanPreviewModal.classList.add("open");
  dom.lanPreviewModal.setAttribute("aria-hidden", "false");
  dom.lanStatusText.textContent = "正在启动局域网预览服务并生成二维码…";
  dom.lanQrCard.classList.add("hidden");
  dom.lanUrlControls.classList.add("hidden");

  try {
    const cur = stage.getCurrentPreview();
    const rev = cur?.revision ?? snap.pointers.previewRev ?? undefined;
    const info = await desktop.startLanPreview({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      ...(rev !== undefined ? { revision: rev } : {}),
      ...(cur ? { seed: cur.seed, sceneId: cur.sceneId } : {}),
    });
    state.lanPreview = info;
    renderLanPreviewModal();
    updateStatusChrome();
  } catch (err) {
    state.lanPreview = null;
    dom.lanStatusText.textContent = `启动局域网预览失败：${err instanceof Error ? err.message : String(err)}`;
    updateStatusChrome();
  }
}

function closeLanPreviewModal(): void {
  dom.lanPreviewModal.classList.remove("open");
  dom.lanPreviewModal.setAttribute("aria-hidden", "true");
}

async function stopLanPreviewSession(): Promise<void> {
  try {
    if (typeof desktop.stopLanPreview === "function") {
      await desktop.stopLanPreview();
    }
    state.lanPreview = null;
    closeLanPreviewModal();
    updateStatusChrome();
    showToast("已停止局域网扫码共享");
  } catch (err) {
    showToast(`停止局域网共享失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function renderDiagnosticsDrawer(): void {
  dom.stageDiagDrawer.classList.toggle("hidden", !state.diagnosticsOpen);
  dom.btnDiagnosticsToggle.classList.toggle("active", state.diagnosticsOpen);
  if (!state.diagnosticsOpen) return;
  const curPrev = stage.getCurrentPreview();
  const proj = curPrev ? stage.getLastProjection() : null;
  dom.diagRevision.textContent = curPrev ? (curPrev.revision === null ? "草稿" : `v${curPrev.revision}`) : "--";
  dom.diagPhase.textContent = proj?.phase ?? "--";
  dom.diagScene.textContent = proj?.sceneId ?? curPrev?.sceneId ?? "--";
  dom.diagTick.textContent = String(proj?.tick ?? 0);
  dom.diagSeed.textContent = String(proj?.seed ?? curPrev?.seed ?? "--");
  dom.diagScore.textContent = String(proj?.score ?? 0);
  dom.diagObjects.textContent = String(proj?.objects?.length ?? 0);
  dom.diagViewport.textContent = proj?.viewport
    ? `${proj.viewport.cssWidth}×${proj.viewport.cssHeight} @${proj.viewport.dpr}x`
    : "--";
  dom.diagBridge.textContent = stage.getBridgeMode();
}

function isCurrentWorkspaceRevision(snap: StudioProjectSnapshot): boolean {
  const current = state.snapshot;
  return !state.projectSwitching && current?.projectSessionId === snap.projectSessionId &&
    current.pointers.previewRev === snap.pointers.previewRev &&
    current.pointers.casVersion === snap.pointers.casVersion;
}

function isDirtyCodeDraft(draft: CodeDraft): boolean {
  return draft.content !== draft.originalContent;
}

function isDraftBoundToSnapshot(draft: CodeDraft, snap: StudioProjectSnapshot): boolean {
  return draft.projectSessionId === snap.projectSessionId && draft.revision === snap.pointers.previewRev &&
    draft.casVersion === snap.pointers.casVersion;
}

function selectedCodeDraft(): CodeDraft | undefined {
  return state.codeSelectedPath ? state.codeDrafts.get(state.codeSelectedPath) : undefined;
}

function canEditCode(snap: StudioProjectSnapshot): boolean {
  return !state.projectSwitching && !state.codeLoading &&
    (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank") &&
    !snap.needsRepair && !isAnyWriteRunning() && !isSyncPendingSnapshot(snap) && !stage.getAbState()?.active;
}

function updateCodeEditorChrome(): void {
  const snap = state.snapshot;
  const draft = selectedCodeDraft();
  const dirty = Boolean(draft && isDirtyCodeDraft(draft));
  const canEdit = Boolean(snap && canEditCode(snap));
  const versionConflict = Boolean(dirty && snap && draft && !isDraftBoundToSnapshot(draft, snap));
  const diskConflict = Boolean(dirty && draft?.diskChanged);
  if (state.codeLoading) {
    dom.codeActivePath.textContent = state.codeLoadingPath ? `正在读取 ${state.codeLoadingPath}…` : "正在扫描源码…";
  } else {
    dom.codeActivePath.textContent = state.codeSelectedPath ?? "请选择左侧源码文件";
  }
  dom.codeDirtyBadge.textContent = versionConflict
    ? `版本冲突：草稿基于 ${draft?.revision === null ? "草稿" : `v${draft?.revision}`}，请复制修改后还原文件`
    : diskConflict ? "文件已在磁盘上变更，请复制修改后还原文件" : "未保存";
  dom.codeDirtyBadge.classList.toggle("hidden", !dirty);
  dom.btnCodeFind.disabled = !draft || state.codeLoading;
  dom.btnExportSourceZip.disabled = !getExportTarget();
  dom.btnCodeRevert.disabled = !dirty || state.projectSwitching || state.codeLoading || isAnyWriteRunning();
  dom.btnCodeSave.disabled = !dirty || !canEdit || versionConflict || diskConflict;

  const content = draft?.content.replace(/\r\n?/g, "\n") ?? "";
  if (codeEditor) {
    codeEditor.setReadOnly(!draft || !canEdit);
    codeEditor.setDocument(content, state.codeSelectedPath);
    dom.codeLangBadge.textContent = state.codeSelectedPath
      ? `${codeEditor.getLanguageLabel()}${!draft || !canEdit ? " · 只读" : ""}`
      : "未选择文件";
  }
}

async function openCodeFile(relPath: string): Promise<void> {
  const snap = state.snapshot;
  if (!snap || state.projectSwitching || isSyncPendingSnapshot(snap)) return;
  const reqSeq = ++state.codeLoadSeq;
  const isCurrent = () => reqSeq === state.codeLoadSeq && isCurrentWorkspaceRevision(snap);
  state.codeSelectedPath = relPath;
  state.codeLoading = true;
  state.codeLoadingPath = relPath;
  renderCodeFileTree();
  updateCodeEditorChrome();

  try {
    const file = await desktop.readWorkspaceFile({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
    });
    if (!isCurrent()) return;
    const draft = state.codeDrafts.get(relPath);
    if (draft && isDirtyCodeDraft(draft)) {
      draft.diskChanged = file.sha256Hex !== draft.originalSha256;
    } else {
      state.codeDrafts.set(relPath, {
        projectSessionId: snap.projectSessionId,
        revision: snap.pointers.previewRev,
        casVersion: snap.pointers.casVersion,
        originalContent: file.content,
        originalSha256: file.sha256Hex,
        content: file.content,
        diskChanged: false,
      });
    }
  } catch (err) {
    if (!isCurrent()) return;
    const draft = state.codeDrafts.get(relPath);
    if (draft && isDirtyCodeDraft(draft)) draft.diskChanged = true;
    else state.codeDrafts.delete(relPath);
    showToast(`读取源码失败：${err instanceof Error ? err.message : String(err)}`, 3600);
  } finally {
    if (isCurrent()) {
      state.codeLoading = false;
      state.codeLoadingPath = null;
      updateCodeEditorChrome();
    }
  }
}

function renderCodeFileTree(): void {
  dom.codeFileTree.innerHTML = "";
  const editableFiles = state.workspaceFiles.filter((f) => f.editable);
  if (editableFiles.length === 0) {
    const empty = document.createElement("div");
    empty.className = "agent-muted";
    empty.style.padding = "8px";
    empty.textContent = state.snapshot ? "未找到可编辑源码文件。" : "打开项目后显示源码目录。";
    dom.codeFileTree.appendChild(empty);
    return;
  }
  for (const f of editableFiles) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `code-tree-item${state.codeSelectedPath === f.path ? " active" : ""}`;
    btn.title = f.path;
    const nameSpan = document.createElement("span");
    nameSpan.className = "code-tree-path";
    nameSpan.textContent = f.path;
    const sizeSpan = document.createElement("span");
    sizeSpan.className = "code-tree-size";
    sizeSpan.textContent = formatBytes(f.bytes);
    btn.append(nameSpan, sizeSpan);
    btn.addEventListener("click", () => {
      if (state.codeSelectedPath === f.path && (selectedCodeDraft() || state.codeLoading)) return;
      void openCodeFile(f.path);
    });
    dom.codeFileTree.appendChild(btn);
  }
}

async function refreshCodeExplorer(requestedPath?: string): Promise<void> {
  const snap = state.snapshot;
  if (!snap || state.projectSwitching || isSyncPendingSnapshot(snap)) return;
  const reqSeq = ++state.codeLoadSeq;
  const isCurrent = () => reqSeq === state.codeLoadSeq && isCurrentWorkspaceRevision(snap);
  state.codeLoading = true;
  state.codeLoadingPath = null;
  updateCodeEditorChrome();
  try {
    const files = await desktop.listWorkspaceFiles({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    if (!isCurrent()) return;
    state.workspaceFiles = files;
    const editableFiles = files.filter((f) => f.editable);
    if (requestedPath !== undefined) {
      if (!editableFiles.some((f) => f.path === requestedPath)) {
        if (state.codeSelectedPath === requestedPath) {
          const draft = selectedCodeDraft();
          if (draft && isDirtyCodeDraft(draft)) draft.diskChanged = true;
          else {
            state.codeDrafts.delete(requestedPath);
            state.codeSelectedPath = null;
          }
        }
        renderCodeFileTree();
        showToast(`当前工作区没有可打开的文件：${requestedPath}`);
        return;
      }
      await openCodeFile(requestedPath);
      return;
    }
    const selected = state.codeSelectedPath;
    const draft = selectedCodeDraft();
    const preferred = selected && ((draft && isDirtyCodeDraft(draft)) || editableFiles.some((f) => f.path === selected))
      ? selected
      : editableFiles.find((f) => /sim\.ts$|main\.gd$|main\.ts$|config\.json$/i.test(f.path))?.path ??
        editableFiles[0]?.path;
    if (preferred) {
      await openCodeFile(preferred);
    } else {
      state.codeSelectedPath = null;
      renderCodeFileTree();
    }
  } catch (err) {
    if (!isCurrent()) return;
    showToast(`扫描项目文件失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (isCurrent()) {
      state.codeLoading = false;
      updateCodeEditorChrome();
    }
  }
}

async function handleSaveManualCodeEdit(): Promise<void> {
  const snap = state.snapshot;
  const targetPath = state.codeSelectedPath;
  const draft = selectedCodeDraft();
  if (!snap || !targetPath || !draft ||
      (draft.revision === null && snap.project.skeletonId !== "blank") || !canEditCode(snap) ||
      !isDirtyCodeDraft(draft) || draft.diskChanged || !isDraftBoundToSnapshot(draft, snap)) return;

  const turnToken = makeTurnToken("manual");
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnPhase = `校验手工编辑 (${targetPath})`;
  updateStatusChrome();

  try {
    const res = await desktop.submitManualFileEdit({
      projectId: snap.project.projectId,
      projectSessionId: draft.projectSessionId,
      expectedRevision: draft.revision ?? 0,
      expectedCasVersion: draft.casVersion,
      edits: [{ path: targetPath, content: draft.content, expectedSha256Hex: draft.originalSha256 }],
      turnToken,
    });
    if (state.snapshot?.projectSessionId !== draft.projectSessionId) return;
    if (res.committed) state.codeDrafts.delete(targetPath);
    const latest = await refreshSnapshot(draft.projectSessionId);
    if (!latest) return;
    if (res.workspaceConflict) return;
    if (res.committed && res.revision) {
      syncDraftFromSnapshot();
      renderTuningPanel();
      renderAssetsPanel();
      renderVersionPopover();
      renderStream();
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latest)) {
        addNote("agent", `v${res.revision.revision} 已写入账本，重新打开项目可恢复工作区同步。`);
        showToast("版本已保存，工作区待恢复同步", 4200);
      } else {
        addNote("agent", `手工编辑 ${targetPath} 已通过自动试玩检查并保存为 v${res.revision.revision}。`);
        await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
        showToast(`已保存为 v${res.revision.revision}`);
      }
    } else {
      addNote("agent", `手工编辑未通过检查，已安全保留当前可玩版本：${res.errorMessage ?? "验证失败"}`, {
        subtext: "代码草稿已保留。",
        ...(res.failedDiagnosis ? { failedDiagnosis: res.failedDiagnosis } : {}),
      });
      showToast(`校验未通过：${res.errorMessage ?? "请检查代码"}`, 4200);
    }
  } catch (err) {
    if (state.snapshot?.projectSessionId === draft.projectSessionId) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  } finally {
    if (state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
    }
    updateStatusChrome();
  }
}

async function handleExportSourceZip(): Promise<void> {
  const target = getExportTarget();
  if (!target) return;
  const { scope, slug, revision, casVersion } = target;
  const revLabel = revision > 0 ? `-v${revision}` : "";
  const picked = await desktop.pickExportZipPath(`${slug}${revLabel}-source.zip`);
  if (picked.canceled) return;
  try {
    const res = await desktop.exportSourceZip({
      ...scope,
      revision,
      ...(revision === 0 ? { expectedCasVersion: casVersion } : {}),
      outZipPath: picked.path,
    });
    addNote(
      "agent",
      `已导出纯净独立源码 ZIP（${target.label}，${res.fileCount} 个源码与资源文件，${Math.round(res.zipBytes / 1024)} KB）。`,
      { subtext: res.outZipPath },
    );
    showToast(`纯净源码 ZIP 导出成功（${res.fileCount} 个文件）`, 3600);
  } catch (err) {
    showToast(`导出源码 ZIP 失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

function showWorkspaceMediaMessage(container: HTMLElement, text: string): void {
  const label = document.createElement("span");
  label.className = "agent-muted";
  label.textContent = text;
  container.replaceChildren(label);
}

function destroyWorkspaceMediaElements(): void {
  for (const audio of dom.workspaceMediaList.querySelectorAll("audio")) {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  dom.workspaceMediaList.replaceChildren();
}

function resetWorkspaceMedia(): void {
  state.mediaLoadSeq++;
  state.workspaceImages = [];
  state.mediaPreviewCache.clear();
  state.pixelArtCheckSeq++;
  state.pixelArtCheckingPath = null;
  state.pixelArtCheckByPath.clear();
  destroyWorkspaceMediaElements();
}

async function refreshWorkspaceMediaSection(): Promise<void> {
  const snap = state.snapshot;
  const reqSeq = ++state.mediaLoadSeq;
  destroyWorkspaceMediaElements();
  if (!snap || state.projectSwitching || isSyncPendingSnapshot(snap)) {
    state.workspaceImages = [];
    showWorkspaceMediaMessage(dom.workspaceMediaList, "打开项目后将自动扫描音频与 3D 模型资产。");
    return;
  }
  const isCurrent = () => reqSeq === state.mediaLoadSeq && isCurrentWorkspaceRevision(snap);
  try {
    const files = await desktop.listWorkspaceFiles({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    if (!isCurrent()) return;
    state.workspaceHasGlb = files.some((f) => /\.glb$/i.test(f.path));
    state.workspaceImages = files.filter(
      (f) => f.kind === "image" && /\.(png|jpg|jpeg|webp)$/i.test(f.path),
    );
    renderAssetsPanel();

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const mediaFiles = files.filter((f) => f.kind === "audio" || (f.kind === "model3d" && f.path.toLowerCase().endsWith(".glb")));
    if (mediaFiles.length === 0) {
      showWorkspaceMediaMessage(dom.workspaceMediaList, "当前项目暂无 .wav/.ogg/.mp3 音效或 .glb 3D 模型。");
      return;
    }
    for (const f of mediaFiles) {
      const card = document.createElement("div");
      card.className = "media-asset-card";
      const row = document.createElement("div");
      row.className = "media-asset-row";
      const nameEl = document.createElement("strong");
      const friendlyLabel = slotLabelByPath.get(f.path.replace(/^\.?\//, ""));
      nameEl.textContent = `${f.kind === "audio" ? "🔊" : "🧊"} ${friendlyLabel ? `${friendlyLabel} · ` : ""}${f.path}`;
      const sizeEl = document.createElement("span");
      sizeEl.className = "agent-muted";
      sizeEl.textContent = formatBytes(f.bytes);
      row.append(nameEl, sizeEl);
      card.appendChild(row);

      const previewBox = document.createElement("div");
      const cacheKey = mediaCacheKey(snap, f.path);
      const cached = state.mediaPreviewCache.get(cacheKey);
      const renderPreviewPayload = (payload: WorkspaceMediaAssetPreview) => {
        previewBox.replaceChildren();
        if (payload.kind === "audio" && payload.dataUrl) {
          const playerRow = document.createElement("div");
          playerRow.className = "media-audio-player-row";
          const playBtn = document.createElement("button");
          playBtn.type = "button";
          playBtn.className = "outline-btn";
          playBtn.style.height = "24px";
          playBtn.style.fontSize = "10.5px";
          playBtn.textContent = "▶ 试听";
          const durPill = document.createElement("span");
          durPill.className = "media-duration-pill";
          durPill.textContent = payload.durationSec !== undefined ? formatAudioDuration(payload.durationSec) : "--";
          const audio = document.createElement("audio");
          audio.controls = true;
          audio.preload = "metadata";
          audio.src = payload.dataUrl;
          audio.addEventListener("loadedmetadata", () => {
            if (Number.isFinite(audio.duration) && audio.duration > 0) {
              durPill.textContent = formatAudioDuration(audio.duration);
            }
          });
          playBtn.addEventListener("click", () => {
            audio.currentTime = 0;
            void audio.play().catch(() => {});
          });
          playerRow.append(playBtn, durPill, audio);
          previewBox.appendChild(playerRow);
        } else if (payload.kind === "model3d" && payload.glb) {
          const pills = document.createElement("div");
          pills.className = "glb-meta-pills";
          const items = [
            `glTF ${payload.glb.version}.0`,
            `网格 ${payload.glb.meshCount}`,
            `三角面 ${payload.glb.triangleCount.toLocaleString()}`,
            `材质 ${payload.glb.materialCount}`,
            payload.glb.animationCount > 0 ? `动画 ${payload.glb.animationCount}` : null,
            payload.glb.bounds
              ? `尺寸 ${payload.glb.bounds.size.map((n) => n.toFixed(1)).join("×")}`
              : null,
            payload.glb.selfContained ? "离线自包含 ✓" : "含外部引用 ⚠",
          ].filter((x): x is string => Boolean(x));
          for (const t of items) {
            const p = document.createElement("span");
            p.className = "glb-pill";
            p.textContent = t;
            pills.appendChild(p);
          }
          previewBox.appendChild(pills);
          if (payload.dataUrl) {
            const glbDataUrl = payload.dataUrl;
            const view3dBtn = document.createElement("button");
            view3dBtn.type = "button";
            view3dBtn.className = "outline-btn";
            view3dBtn.style.height = "24px";
            view3dBtn.style.fontSize = "10.5px";
            view3dBtn.style.marginTop = "6px";
            view3dBtn.textContent = "🧊 3D 旋转预览";
            view3dBtn.addEventListener("click", () => {
              openGlbLightbox(
                `🧊 ${friendlyLabel ? `${friendlyLabel} · ` : ""}${f.path}`,
                `${items.join(" · ")} · ${formatBytes(payload.bytes)}`,
                glbDataUrl,
              );
            });
            previewBox.appendChild(view3dBtn);
          }
        }
      };

      if (cached) {
        renderPreviewPayload(cached);
      } else {
        const loadBtn = document.createElement("button");
        loadBtn.type = "button";
        loadBtn.className = "outline-btn";
        loadBtn.style.height = "22px";
        loadBtn.style.fontSize = "10.5px";
        loadBtn.textContent = f.kind === "audio" ? "▶ 加载试听" : "🧊 体检并 3D 预览";
        loadBtn.addEventListener("click", async () => {
          loadBtn.disabled = true;
          loadBtn.textContent = "加载中…";
          try {
            const payload = await desktop.readWorkspaceMediaAsset({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              relPath: f.path,
            });
            if (!isCurrent()) return;
            state.mediaPreviewCache.set(cacheKey, payload);
            renderPreviewPayload(payload);
          } catch (err) {
            if (!isCurrent()) return;
            showWorkspaceMediaMessage(previewBox, `加载失败：${err instanceof Error ? err.message : String(err)}`);
          }
        });
        previewBox.appendChild(loadBtn);
      }
      card.appendChild(previewBox);
      dom.workspaceMediaList.appendChild(card);
    }
  } catch (err) {
    if (!isCurrent()) return;
    showWorkspaceMediaMessage(dom.workspaceMediaList, `扫描失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function jumpToCodeFile(relPath: string, projectSessionId: string): Promise<void> {
  if (state.projectSwitching || state.snapshot?.projectSessionId !== projectSessionId) return;
  setActiveTab("code", false);
  await refreshCodeExplorer(relPath);
}

function renderCodeDiffFilesElement(
  fileDiff: RevisionCodeDiff,
  snap: StudioProjectSnapshot,
  targetRev: number,
  opts?: { compact?: boolean },
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = `code-diff-wrap${opts?.compact ? " is-compact" : ""}`;

  const summaryRow = document.createElement("div");
  summaryRow.className = "code-diff-summary-row";
  const countSpan = document.createElement("span");
  countSpan.textContent =
    fileDiff.filesChanged === 0
      ? "无文件级内容变更"
      : `${fileDiff.filesChanged} 个文件变更${fileDiff.truncatedFiles ? `（展示前 ${fileDiff.files.length} 个）` : ""}`;
  const statSpan = document.createElement("span");
  statSpan.className = "code-diff-file-stats";
  const addBadge = document.createElement("span");
  addBadge.className = "rev-diff-stat-add";
  addBadge.textContent = `+${fileDiff.totalAdded}`;
  const delBadge = document.createElement("span");
  delBadge.className = "rev-diff-stat-del";
  delBadge.textContent = `-${fileDiff.totalRemoved}`;
  statSpan.append(addBadge, delBadge);
  summaryRow.append(countSpan, statSpan);
  wrap.appendChild(summaryRow);

  if (fileDiff.files.length === 0) {
    const empty = document.createElement("div");
    empty.className = "code-diff-note";
    empty.textContent = "两个版本之间的源码文件内容完全一致（可能是仅元信息重建或相同快照）。";
    wrap.appendChild(empty);
    return wrap;
  }

  fileDiff.files.forEach((file, idx) => {
    const details = document.createElement("details");
    details.className = "code-diff-file";
    details.open = opts?.compact ? fileDiff.files.length <= 2 : idx < 6;

    const head = document.createElement("summary");
    head.className = "code-diff-file-head";

    const badge = document.createElement("span");
    badge.className = `code-diff-badge is-${file.status}`;
    badge.textContent =
      file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : "修改";

    const pathEl = document.createElement("code");
    pathEl.className = "code-diff-path";
    pathEl.textContent = file.path;
    pathEl.title = file.path;

    const stats = document.createElement("span");
    stats.className = "code-diff-file-stats";
    if (file.isBinary) {
      stats.textContent = `二进制 · ${formatBytes(file.oldBytes)} → ${formatBytes(file.newBytes)}`;
    } else {
      const a = document.createElement("span");
      a.className = "rev-diff-stat-add";
      a.textContent = `+${file.addedLines}`;
      const d = document.createElement("span");
      d.className = "rev-diff-stat-del";
      d.textContent = `-${file.removedLines}`;
      stats.append(a, d);
      if (file.truncated) {
        const trunc = document.createElement("span");
        trunc.className = "agent-muted";
        trunc.textContent = file.approximate ? "近似差异 · 已截断" : "已截断";
        stats.appendChild(trunc);
      }
    }

    head.append(badge, pathEl, stats);

    if (file.status !== "deleted" && !file.isBinary) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "outline-btn code-diff-open-btn";
      openBtn.textContent = targetRev === snap.pointers.previewRev ? "在代码页打开" : "打开当前工作区副本";
      openBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void jumpToCodeFile(file.path, snap.projectSessionId);
      });
      head.appendChild(openBtn);
    }
    details.appendChild(head);

    if (file.isBinary) {
      const note = document.createElement("div");
      note.className = "code-diff-note";
      note.textContent = `二进制资产文件变更（${formatBytes(file.oldBytes)} → ${formatBytes(file.newBytes)}），请前往「素材」页预览。`;
      details.appendChild(note);
    } else if (file.lines.length === 0) {
      const note = document.createElement("div");
      note.className = "code-diff-note";
      note.textContent = file.truncated
        ? "超过差异展示上限，可在代码页查看当前工作区文件。"
        : "（无可显示的文本差异行）";
      details.appendChild(note);
    } else {
      const table = document.createElement("div");
      table.className = "code-diff-table";
      for (const line of file.lines) {
        const row = document.createElement("div");
        row.className = `code-diff-line is-${line.kind}`;
        if (line.kind === "hunk") {
          row.textContent = line.text;
        } else {
          const oldLn = document.createElement("span");
          oldLn.className = "code-diff-ln";
          oldLn.textContent = line.oldLine !== undefined ? String(line.oldLine) : "";
          const newLn = document.createElement("span");
          newLn.className = "code-diff-ln";
          newLn.textContent = line.newLine !== undefined ? String(line.newLine) : "";
          const sign = document.createElement("span");
          sign.className = "code-diff-sign";
          sign.textContent = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
          const text = document.createElement("span");
          text.className = "code-diff-text";
          text.textContent = line.text;
          if (line.noNewlineAtEnd) {
            const marker = document.createElement("span");
            marker.className = "agent-muted";
            marker.textContent = "\n\\ 文件末尾无换行";
            text.appendChild(marker);
          }
          row.append(oldLn, newLn, sign, text);
        }
        table.appendChild(row);
      }
      details.appendChild(table);
    }

    wrap.appendChild(details);
  });

  return wrap;
}

const MAX_REVISION_DIFF_CACHE_ENTRIES = 12;

function rememberRevisionSummary(cacheKey: string, summary: RevisionDiffSummary): void {
  const cache = state.revisionDiffCache;
  cache.set(cacheKey, summary);
  if (cache.size > MAX_REVISION_DIFF_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value!;
    if (oldest.endsWith(":auto")) state.openDiffRevs.delete(cache.get(oldest)!.revision.revision);
    cache.delete(oldest);
  }
}

async function fetchRevisionSummaryCached(
  revNum: number,
  compareToRevision?: number,
): Promise<RevisionDiffSummary | null> {
  const snap = state.snapshot;
  if (!snap) return null;
  const cacheKey = `${snap.projectSessionId}:${revNum}:${compareToRevision ?? "auto"}`;
  const existing = state.revisionDiffCache.get(cacheKey);
  if (existing) return existing;
  const summary = await desktop.getRevisionSummary({
    projectId: snap.project.projectId,
    projectSessionId: snap.projectSessionId,
    revision: revNum,
    ...(compareToRevision !== undefined ? { compareToRevision } : {}),
  });
  if (state.snapshot?.projectSessionId === snap.projectSessionId && summary.revision.revision === revNum) {
    rememberRevisionSummary(cacheKey, summary);
  }
  return summary;
}

async function toggleRevisionDiffDrawer(revNum: number): Promise<void> {
  const origSessionId = state.snapshot?.projectSessionId;
  if (state.openDiffRevs.has(revNum)) {
    state.openDiffRevs.delete(revNum);
    renderStream();
    return;
  }
  state.openDiffRevs.add(revNum);
  renderStream();
  try {
    await fetchRevisionSummaryCached(revNum);
  } catch (err) {
    if (state.snapshot?.projectSessionId !== origSessionId) return;
    state.openDiffRevs.delete(revNum);
    showToast(`加载 v${revNum} 文件变更失败：${err instanceof Error ? err.message : String(err)}`, 3600);
  } finally {
    if (state.snapshot?.projectSessionId === origSessionId) renderStream();
  }
}

async function refreshChatHistory(snap: StudioProjectSnapshot): Promise<void> {
  const isCurrent = () => state.snapshot?.projectSessionId === snap.projectSessionId &&
    state.snapshot.pointers.casVersion === snap.pointers.casVersion;
  if (!isCurrent() || typeof desktop.getChatHistory !== "function") return;
  const reqSeq = ++state.restoredChatHistorySeq;
  try {
    const res = await desktop.getChatHistory({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    if (
      reqSeq !== state.restoredChatHistorySeq ||
      !isCurrent() || res.revision !== (snap.pointers.previewRev ?? 0)
    ) {
      return;
    }
    state.restoredChatHistory = Array.isArray(res.items) ? res.items : [];
    renderStream();
  } catch {
    // Keep any conversation already visible when a history read fails.
  }
}

function syncDiffRevisionSelectors(): void {
  const snap = state.snapshot;
  const revisions = snap?.revisions ?? [];
  if (!snap || revisions.length === 0) {
    dom.diffControlsBar.classList.add("hidden");
    return;
  }
  dom.diffControlsBar.classList.remove("hidden");

  const currentPreview = stage.getCurrentPreview();
  const defaultTarget = currentPreview ? currentPreview.revision : snap.pointers.previewRev;
  const validRevSet = new Set(revisions.map((r) => r.revision));
  const targetRev =
    state.diffCompareToRev !== null && validRevSet.has(state.diffCompareToRev)
      ? state.diffCompareToRev
      : defaultTarget !== null && validRevSet.has(defaultTarget)
        ? defaultTarget
        : revisions[revisions.length - 1]!.revision;

  const fromRev =
    state.diffCompareFromRev !== null && validRevSet.has(state.diffCompareFromRev)
      ? state.diffCompareFromRev
      : null;

  dom.diffFromSelect.innerHTML = "";
  const autoOpt = document.createElement("option");
  autoOpt.value = "";
  autoOpt.textContent = "自动（上一版）";
  dom.diffFromSelect.appendChild(autoOpt);
  for (const rev of [...revisions].reverse()) {
    const opt = document.createElement("option");
    opt.value = String(rev.revision);
    opt.textContent = `v${rev.revision}`;
    dom.diffFromSelect.appendChild(opt);
  }
  dom.diffFromSelect.value = fromRev !== null ? String(fromRev) : "";

  dom.diffToSelect.innerHTML = "";
  for (const rev of [...revisions].reverse()) {
    const opt = document.createElement("option");
    opt.value = String(rev.revision);
    opt.textContent = `v${rev.revision}${rev.revision === snap.pointers.previewRev ? "（当前）" : ""}`;
    dom.diffToSelect.appendChild(opt);
  }
  dom.diffToSelect.value = String(targetRev);
}

function clearDiffEvidenceFilmstrip(): void {
  ++state.diffFilmstripSeq;
  dom.diffFilmstripSection.classList.add("hidden");
  dom.diffFilmstripMeta.textContent = "";
  dom.diffFilmstripGrid.replaceChildren();
}

async function refreshDiffPanel(): Promise<void> {
  clearDiffEvidenceFilmstrip();
  const snap = state.snapshot;
  const currentPreview = stage.getCurrentPreview();
  const defaultRev = currentPreview ? currentPreview.revision : (snap?.pointers.previewRev ?? null);
  const reqSeq = ++state.diffRequestSeq;

  syncDiffRevisionSelectors();

  if (!snap || defaultRev === null) {
    dom.diffHeading.textContent = "改动明细";
    dom.diffMeta.textContent = "对比任意两个已验证版本的代码、参数和素材变化";
    dom.diffStatsPill.textContent = "";
    dom.diffBody.textContent = "尚未挂载已验证版本，等待 v1 验收完成并挂载后即可查看差异。";
    return;
  }

  const validRevs = new Set(snap.revisions.map((r) => r.revision));
  const revNum =
    state.diffCompareToRev !== null && validRevs.has(state.diffCompareToRev)
      ? state.diffCompareToRev
      : defaultRev;
  const compareToRev =
    state.diffCompareFromRev !== null && validRevs.has(state.diffCompareFromRev)
      ? state.diffCompareFromRev
      : undefined;

  const expectedSessionId = snap.projectSessionId;
  dom.diffHeading.textContent = compareToRev
    ? `v${compareToRev} → v${revNum} 代码与参数变更`
    : `v${revNum} 变更明细`;
  dom.diffBody.textContent = "正在对比两个版本的画面、参数与代码变化…";
  try {
    const summary = await fetchRevisionSummaryCached(revNum, compareToRev);
    // Guard against stale async responses after project switch or newer revision mount!
    if (
      reqSeq !== state.diffRequestSeq ||
      state.snapshot?.projectSessionId !== expectedSessionId ||
      summary?.revision.revision !== revNum
    ) {
      return;
    }

    dom.diffMeta.textContent = summary.previousRevision
      ? `对比 v${summary.previousRevision.revision} → v${summary.revision.revision} · 产物 ${summary.revision.artifactDigestLabel} · ${summary.revision.summary}`
      : `初始版本 v${summary.revision.revision} · 产物 ${summary.revision.artifactDigestLabel} · ${summary.revision.summary}`;

    void refreshDiffEvidenceFilmstrip(
      snap,
      summary.previousRevision ? summary.previousRevision.revision : null,
      summary.revision.revision,
    );

    dom.diffStatsPill.innerHTML = "";
    if (summary.fileDiff) {
      const fTxt = document.createElement("span");
      fTxt.textContent = `${summary.fileDiff.filesChanged} 文件`;
      const aTxt = document.createElement("span");
      aTxt.className = "rev-diff-stat-add";
      aTxt.textContent = `+${summary.fileDiff.totalAdded}`;
      const dTxt = document.createElement("span");
      dTxt.className = "rev-diff-stat-del";
      dTxt.textContent = `-${summary.fileDiff.totalRemoved}`;
      dom.diffStatsPill.append(fTxt, aTxt, dTxt);
    }

    dom.diffBody.innerHTML = "";
    if (summary.fileDiff) {
      dom.diffBody.appendChild(renderCodeDiffFilesElement(summary.fileDiff, snap, revNum));
    }

    // Secondary collapsible summary of structured tuning parameters & asset slots
    const metaDetails = document.createElement("details");
    metaDetails.className = "diff-meta-details";
    metaDetails.open = !summary.fileDiff || summary.fileDiff.filesChanged === 0;
    const metaSum = document.createElement("summary");
    metaSum.textContent = "展开手感参数（src/config.json）与素材槽摘要";
    metaDetails.appendChild(metaSum);

    const header = document.createElement("div");
    header.style.color = "var(--pm-text-3)";
    header.textContent = `src/config.json · ${summary.revision.summary}`;
    metaDetails.appendChild(header);

    const keys = new Set([
      ...Object.keys(summary.configValues),
      ...Object.keys(summary.previousConfigValues ?? {}),
    ]);
    let changedCount = 0;
    for (const key of [...keys].sort()) {
      const nextVal = summary.configValues[key];
      const prevVal = summary.previousConfigValues?.[key];
      if (summary.previousConfigValues && prevVal !== nextVal) {
        changedCount++;
        const delLine = document.createElement("div");
        delLine.className = "diff-del";
        delLine.textContent = `- ${key}: ${String(prevVal)}`;
        const addLine = document.createElement("div");
        addLine.className = "diff-add";
        addLine.textContent = `+ ${key}: ${String(nextVal)}`;
        metaDetails.append(delLine, addLine);
      } else {
        const eqLine = document.createElement("div");
        eqLine.textContent = `  ${key}: ${String(nextVal)}`;
        metaDetails.appendChild(eqLine);
      }
    }

    const assetHeader = document.createElement("div");
    assetHeader.style.color = "var(--pm-text-3)";
    assetHeader.style.marginTop = "8px";
    assetHeader.textContent = "src/assets.manifest.json";
    metaDetails.appendChild(assetHeader);

    const prevSlotMap = new Map(
      (summary.previousAssetSlots ?? []).map((s) => [s.slotId, s]),
    );
    for (const slot of summary.assetSlots) {
      const prevSlot = prevSlotMap.get(slot.slotId);
      const line = document.createElement("div");
      if (prevSlot && prevSlot.adoptedHash !== slot.adoptedHash) {
        changedCount++;
        line.className = "diff-add";
        line.textContent = `+ ${slot.slotId}: #${slot.adoptedHash.slice(0, 8)} (${slot.source})`;
      } else {
        line.textContent = `  ${slot.slotId}: #${slot.adoptedHash.slice(0, 8)} (${slot.source})`;
      }
      metaDetails.appendChild(line);
    }

    if (summary.previousRevision && changedCount === 0 && !summary.fileDiff?.filesChanged) {
      const note = document.createElement("div");
      note.style.marginTop = "6px";
      note.style.color = "var(--pm-text-3)";
      note.textContent = "（两个版本之间无配置字段或源码文件差异）";
      metaDetails.appendChild(note);
    }
    dom.diffBody.appendChild(metaDetails);
  } catch (err) {
    if (reqSeq !== state.diffRequestSeq) return;
    clearDiffEvidenceFilmstrip();
    dom.diffBody.innerHTML = "";
    const errNode = document.createElement("div");
    errNode.className = "diff-del";
    errNode.textContent = `读取 v${revNum} 差异失败（CAS 快照不可读或损坏）：${err instanceof Error ? err.message : String(err)}`;
    dom.diffBody.appendChild(errNode);
  }
}

function closeEvictedProofDrawers(entries: ReadonlyArray<{ sessionId: string; revision: number }>): void {
  let changed = false;
  for (const { sessionId, revision } of entries) {
    if (state.snapshot?.projectSessionId === sessionId && state.openProofRevs.delete(revision)) {
      changed = true;
    }
  }
  if (changed) renderStream();
}

function fetchRevisionEvidenceCached(
  snap: StudioProjectSnapshot,
  revNum: number,
): Promise<RevisionEvidenceResponse | null> {
  return state.evidenceCache.load(snap.projectSessionId, revNum, () =>
    desktop.getRevisionEvidence({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      revision: revNum,
    }),
  );
}

async function refreshDiffEvidenceFilmstrip(
  snap: StudioProjectSnapshot,
  fromRev: number | null,
  toRev: number,
): Promise<void> {
  const seq = ++state.diffFilmstripSeq;
  const expectedSessionId = snap.projectSessionId;
  const targets: Array<{ rev: number; roleLabel: string }> = [];
  if (fromRev !== null && fromRev !== toRev) {
    targets.push({ rev: fromRev, roleLabel: `基准 v${fromRev}` });
    targets.push({ rev: toRev, roleLabel: `目标 v${toRev}` });
  } else {
    targets.push({ rev: toRev, roleLabel: `版本 v${toRev}` });
  }

  dom.diffFilmstripSection.classList.remove("hidden");
  dom.diffFilmstripMeta.textContent = "正在加载双端验收关键帧…";
  dom.diffFilmstripGrid.replaceChildren();

  const results = await Promise.all(
    targets.map(async (item) => ({
      ...item,
      evidence: await fetchRevisionEvidenceCached(snap, item.rev).catch(() => null),
    })),
  );
  if (seq !== state.diffFilmstripSeq || state.snapshot?.projectSessionId !== expectedSessionId) return;

  const anyFrames = results.some((r) => (r.evidence?.frames.length ?? 0) > 0);
  if (!anyFrames) {
    dom.diffFilmstripSection.classList.add("hidden");
    return;
  }

  dom.diffFilmstripMeta.textContent =
    targets.length === 2
      ? `对比 v${fromRev} ↔ v${toRev} 实机验收帧 · 点击任意缩略图放大检视`
      : `v${toRev} 实机验收帧 · 点击任意缩略图放大检视`;
  dom.diffFilmstripGrid.replaceChildren();

  for (const item of results) {
    const col = document.createElement("div");
    col.className = "diff-filmstrip-col";
    const head = document.createElement("div");
    head.className = "diff-filmstrip-col-head";
    const title = document.createElement("strong");
    title.textContent = item.roleLabel;
    const pill = document.createElement("span");
    const ev = item.evidence?.evidence;
    if (ev) {
      const assertions = ev.assertions ?? [];
      const passed = assertions.filter((a) => a.passed).length;
      pill.className = `diff-filmstrip-pill ${ev.promotable ? "ok" : "fail"}`;
      pill.textContent = `${ev.promotable ? "验收通过" : "门禁未通过"} ${passed}/${assertions.length}`;
      if (ev.promotable && assertions.some((a) => !a.mandatory && !a.passed)) {
        pill.title = "含未通过的可选检查";
      }
    } else {
      pill.className = "diff-filmstrip-pill";
      pill.textContent = "无验收摘要";
    }
    head.append(title, pill);
    col.appendChild(head);

    const thumbs = document.createElement("div");
    thumbs.className = "diff-filmstrip-thumbs";
    const frames = selectFourEvidenceFrames(item.evidence?.frames ?? [], true);
    if (frames.length === 0) {
      const empty = document.createElement("span");
      empty.className = "agent-muted";
      empty.textContent = "该版本暂无可展示截图";
      thumbs.appendChild(empty);
    } else {
      for (const frame of frames) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "diff-filmstrip-thumb";
        const img = document.createElement("img");
        img.src = frame.dataUrl;
        img.alt = `${item.roleLabel} ${frame.label}`;
        const cap = document.createElement("span");
        cap.textContent = frame.label;
        btn.append(img, cap);
        btn.addEventListener("click", () => {
          openAssetLightbox(
            `${item.roleLabel} · ${frame.label}`,
            `双端实机验收关键帧`,
            frame.dataUrl,
          );
        });
        thumbs.appendChild(btn);
      }
    }
    col.appendChild(thumbs);
    dom.diffFilmstripGrid.appendChild(col);
  }
}

function renderVersionPopover(): void {
  dom.verList.innerHTML = "";
  dom.rollbackLatencyBadge.textContent = state.lastRollbackBadge;
  const snap = state.snapshot;
  if (!snap || snap.revisions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "pop-row";
    empty.textContent = "暂无已验证版本";
    dom.verList.appendChild(empty);
    return;
  }

  const currentPreview = stage.getCurrentPreview();
  const mountedRev = currentPreview ? currentPreview.revision : snap.pointers.previewRev;
  const syncPending = isSyncPendingSnapshot(snap);
  const sorted = [...snap.revisions].sort((a, b) => b.revision - a.revision);
  for (const rev of sorted) {
    const row = document.createElement("div");
    row.className = "pop-row";
    if (rev.revision === mountedRev) row.classList.add("current");

    const main = document.createElement("div");
    main.className = "pop-main";
    const strong = document.createElement("strong");
    strong.textContent = `v${rev.revision} · ${rev.summary}`;
    const sub = document.createElement("span");
    sub.textContent =
      rev.revision === snap.pointers.previewRev
        ? mountedRev === null
          ? `已就绪版本（舞台仍显示草稿） · ${rev.artifactDigestLabel}`
          : `当前线上版本 · ${rev.artifactDigestLabel}`
        : `已通过试玩验收 · ${rev.artifactDigestLabel}`;
    main.append(strong, sub);

    const actions = document.createElement("div");
    actions.className = "pop-actions";

    if (snap.revisions.length >= 2 && rev.revision !== snap.pointers.previewRev && snap.pointers.previewRev !== null) {
      const abBtn = document.createElement("button");
      abBtn.className = "outline-btn";
      abBtn.style.height = "21px";
      abBtn.style.padding = "0 7px";
      abBtn.style.fontSize = "10px";
      abBtn.textContent = "A/B";
      abBtn.disabled = isAnyWriteRunning() || syncPending;
      abBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dom.verPopover.classList.remove("open");
        void startAbCompare(rev.revision, snap.pointers.previewRev!);
      });
      actions.appendChild(abBtn);
    }

    if (rev.revision === snap.pointers.previewRev) {
      if (mountedRev === null) {
        const mountBtn = document.createElement("button");
        mountBtn.className = "outline-btn";
        mountBtn.style.height = "21px";
        mountBtn.style.padding = "0 7px";
        mountBtn.style.fontSize = "10px";
        mountBtn.textContent = `切到 v${rev.revision}`;
        mountBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          dom.verPopover.classList.remove("open");
          void mountPreviewRevision({ revision: rev.revision, captureFreeze: true });
        });
        actions.appendChild(mountBtn);
      } else {
        const dot = document.createElement("span");
        dot.className = "status-dot";
        actions.appendChild(dot);
      }
    } else {
      const rbBtn = document.createElement("button");
      rbBtn.className = "outline-btn";
      rbBtn.style.height = "21px";
      rbBtn.style.padding = "0 7px";
      rbBtn.style.fontSize = "10px";
      rbBtn.textContent = "回退";
      rbBtn.disabled = isAnyWriteRunning() || syncPending;
      rbBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dom.verPopover.classList.remove("open");
        void handleRollback(rev.revision);
      });
      actions.appendChild(rbBtn);
    }

    row.append(main, actions);
    dom.verList.appendChild(row);
  }
}

function selectFourEvidenceFrames(
  frames: RevisionEvidenceResponse["frames"],
  includeMobile = false,
): Array<{ label: string; dataUrl: string }> {
  const desktopFrames = frames.filter((f) => evidenceFrameViewport(f.name) === "desktop");
  const mobileFrame = includeMobile ? frames.find((f) => evidenceFrameViewport(f.name) === "mobile") : undefined;
  const picks = mobileFrame
    ? [...new Set([...desktopFrames.slice(0, 3), mobileFrame, ...frames])].slice(0, 4)
    : (desktopFrames.length >= 4 ? desktopFrames : frames).slice(0, 4);
  return picks.map(({ name, dataUrl }) => ({ label: evidenceFrameLabel(name), dataUrl }));
}

async function toggleProofDrawer(revNum: number): Promise<void> {
  const snap = state.snapshot;
  if (!snap) return;
  if (state.openProofRevs.has(revNum)) {
    state.openProofRevs.delete(revNum);
    renderStream();
    return;
  }
  state.openProofRevs.add(revNum);
  renderStream();

  if (state.evidenceCache.get(snap.projectSessionId, revNum)) return;
  const drawerIsOpen = () =>
    state.snapshot?.projectSessionId === snap.projectSessionId && state.openProofRevs.has(revNum);
  try {
    await fetchRevisionEvidenceCached(snap, revNum);
    if (!drawerIsOpen()) return;
    if (!state.evidenceCache.get(snap.projectSessionId, revNum)) {
      state.openProofRevs.delete(revNum);
      showToast(`v${revNum} 验收帧超出工作台缓存预算`);
    }
  } catch (err) {
    if (!drawerIsOpen()) return;
    state.openProofRevs.delete(revNum);
    showToast(`加载 v${revNum} 验收帧失败：${err instanceof Error ? err.message : String(err)}`);
  }
  renderStream();
}

function formatElapsedShort(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${String(s).padStart(2, "0")}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m${String(rem).padStart(2, "0")}s`;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function createTimelineCardElement(opts: {
  steps: readonly TurnTimelineStep[];
  isLive: boolean;
  expanded: boolean;
  headline: string;
  elapsedSec: number;
  overallStatus: "running" | "done" | "error" | "cancelled";
  onToggle: () => void;
}): HTMLDivElement {
  const card = document.createElement("div");
  card.className = `timeline-card${opts.isLive ? " is-live" : ""}`;

  const head = document.createElement("button");
  head.type = "button";
  head.className = "timeline-head";
  head.setAttribute("aria-expanded", String(opts.expanded));

  const left = document.createElement("span");
  left.className = "timeline-head-left";
  const dot = document.createElement("span");
  dot.className =
    opts.overallStatus === "running"
      ? "status-dot pulse"
      : opts.overallStatus === "error"
        ? "status-dot rose"
        : opts.overallStatus === "cancelled"
          ? "status-dot amber"
          : "status-dot";
  const titleEl = document.createElement("span");
  titleEl.className = "timeline-headline";
  titleEl.textContent = opts.headline;
  left.append(dot, titleEl);

  const right = document.createElement("span");
  right.className = "timeline-head-right";
  const timerEl = document.createElement("span");
  timerEl.textContent = formatElapsedShort(opts.elapsedSec);
  const countEl = document.createElement("span");
  countEl.className = "timeline-count-pill";
  countEl.textContent = `${opts.steps.length} 步`;
  const chev = document.createElement("span");
  chev.textContent = opts.expanded ? "▾" : "▸";
  right.append(timerEl, countEl, chev);

  head.append(left, right);
  head.addEventListener("click", opts.onToggle);
  card.appendChild(head);

  if (opts.expanded && opts.steps.length > 0) {
    const body = document.createElement("div");
    body.className = "timeline-body";
    for (const step of opts.steps) {
      const row = document.createElement("div");
      row.className = `timeline-step ${step.status}`;

      const top = document.createElement("div");
      top.className = "timeline-step-row";

      const icon = document.createElement("span");
      icon.className = "timeline-icon";
      icon.textContent = step.status === "running" ? "▸" : step.status === "error" ? "✕" : "✓";

      const lbl = document.createElement("span");
      lbl.className = "timeline-step-label";
      lbl.textContent = step.label;
      top.append(icon, lbl);

      if (step.target) {
        const tgt = document.createElement("span");
        tgt.className = "timeline-step-target";
        tgt.textContent = step.target;
        tgt.title = step.target;
        top.appendChild(tgt);
      }

      const meta = document.createElement("span");
      meta.className = "timeline-step-meta";
      if (step.durationMs !== undefined && step.status !== "running") {
        const dur = document.createElement("span");
        dur.textContent = formatDurationMs(step.durationMs);
        meta.appendChild(dur);
      }
      if (step.kind === "tool" && step.status !== "running") {
        const badge = document.createElement("span");
        badge.className = `timeline-ok-badge ${step.status === "done" ? "ok" : "fail"}`;
        badge.textContent = step.status === "done" ? "OK" : "FAIL";
        meta.appendChild(badge);
      }
      if (meta.childElementCount > 0) {
        top.appendChild(meta);
      }

      row.appendChild(top);

      const detailText = step.summary || step.snippet;
      if (detailText) {
        const det = document.createElement("div");
        det.className = "timeline-step-detail";
        det.textContent = detailText;
        row.appendChild(det);
      }
      body.appendChild(row);
    }
    card.appendChild(body);
  }

  return card;
}

function createFailureDiagnosisCardElement(
  diagnosis: FailedPlaytestDiagnosis,
  opts?: { selectedObject?: StableObjectRef; originalIntent?: string },
): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "failure-diagnosis-card";

  const head = document.createElement("div");
  head.className = "failure-diag-head";
  const stageBadge = document.createElement("span");
  stageBadge.className = "failure-stage-badge";
  stageBadge.textContent =
    diagnosis.stage === "validation"
      ? "静态校验未通过"
      : diagnosis.stage === "build"
        ? "构建编译失败"
        : "试玩验收未通过";
  const headline = document.createElement("strong");
  headline.className = "failure-diag-headline";
  headline.textContent = diagnosis.headlineZh;
  head.append(stageBadge, headline);
  card.appendChild(head);

  const summary = document.createElement("div");
  summary.className = "failure-diag-summary";
  summary.textContent = diagnosis.summaryZh;
  card.appendChild(summary);

  if (diagnosis.itemsZh.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "failure-diag-list";
    for (const item of diagnosis.itemsZh) {
      const li = document.createElement("li");
      li.textContent = item;
      ul.appendChild(li);
    }
    card.appendChild(ul);
  }

  if (diagnosis.frames.length > 0) {
    const grid = document.createElement("div");
    grid.className = "failure-frames-grid";
    for (const frame of diagnosis.frames) {
      const vpLabel =
        frame.viewportId === "mobile" || /mobile/i.test(frame.name) ? "移动端" : "桌面端";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "failure-frame-btn";
      btn.title = `点击放大查看${vpLabel}失败截图（${frame.name}）`;
      const img = document.createElement("img");
      img.src = frame.dataUrl;
      img.alt = `${vpLabel}失败截图`;
      const badge = document.createElement("span");
      badge.className = "failure-frame-badge";
      badge.textContent = vpLabel;
      btn.append(img, badge);
      btn.addEventListener("click", () => {
        openAssetLightbox(`${vpLabel}失败截图`, `${diagnosis.headlineZh} · ${frame.name}`, frame.dataUrl);
      });
      grid.appendChild(btn);
    }
    card.appendChild(grid);
  }

  const rawLines = [
    ...diagnosis.rawReasons.map((r) => `[Gate] ${r}`),
    ...diagnosis.pageErrors.map((e) => `[PageError] ${e}`),
    ...diagnosis.consoleErrors.map((e) => `[ConsoleError] ${e}`),
  ];
  if (rawLines.length > 0) {
    const details = document.createElement("details");
    details.className = "failure-raw-details";
    const sum = document.createElement("summary");
    sum.textContent = `展开原始门禁原因与运行期报错（${rawLines.length} 条）`;
    const pre = document.createElement("pre");
    pre.className = "failure-raw-pre";
    pre.textContent = rawLines.join("\n");
    details.append(sum, pre);
    card.appendChild(details);
  }

  const actions = document.createElement("div");
  actions.className = "failure-diag-actions";
  const repairBtn = document.createElement("button");
  repairBtn.type = "button";
  repairBtn.className = "primary-btn failure-repair-btn";
  const canResume = () => {
    const snap = state.snapshot;
    const baseline = diagnosis.baseline;
    if (!snap || !baseline || !diagnosis.candidateSourceRev || state.staleFailureAttemptIds.has(baseline.attemptId)) return false;
    const revision = snap.pointers.previewRev ?? 0;
    const source = revision > 0
      ? snap.revisions.find((record) => record.revision === revision)?.sourceRev
      : snap.syncState.baselineSourceRev;
    return baseline.baseRevision === revision && baseline.baseCasVersion === snap.pointers.casVersion &&
      baseline.baseSourceRev === source;
  };
  const resumesCandidate = canResume();
  const currentRev = state.snapshot?.pointers.previewRev;
  repairBtn.textContent = resumesCandidate ? "带上报错让 AI 定向续修"
    : currentRev ? `基于当前 v${currentRev} 重新修改` : "基于当前项目重新修改";
  if (!resumesCandidate && diagnosis.candidateSourceRev) {
    const hint = document.createElement("div");
    hint.className = "agent-muted";
    hint.textContent = "旧候选无法在当前版本续修。可以带上原诊断，从当前代码开始修改。";
    card.appendChild(hint);
  }
  repairBtn.disabled = isAnyWriteRunning() || Boolean(stage.getAbState()?.active);
  repairBtn.addEventListener("click", () => {
    if (resumesCandidate && !canResume()) {
      renderStream();
      showToast("项目版本已变更，请基于当前版本重新修改。");
      return;
    }
    if (!getTurnReadyProject()) return;
    if (!isAiReady()) {
      showToast("请先连接 AI 引擎再发起定向续修");
      void openAiSettingsModal();
      return;
    }
    const { prompt, ...resume } = buildFailureDiagnosisRepairPayload(diagnosis, resumesCandidate, opts?.originalIntent);
    setComposerMode("execute");
    addNote("user", `${repairBtn.textContent}：${diagnosis.headlineZh}`);
    void runAiAgentTurn(prompt, {
      ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
      ...(opts?.originalIntent ? { originalIntent: opts.originalIntent } : {}),
      ...resume,
    });
  });
  actions.appendChild(repairBtn);
  card.appendChild(actions);

  return card;
}

function getCurrentAiErrorContext(): {
  engine: string;
  providerId?: string;
  modelId?: string;
} {
  const s = state.aiSettings;
  if (s.activeEngine === "codex-cli") {
    return {
      engine: "codex-cli",
      providerId: "codex-cli",
      ...(s.codex.modelId ? { modelId: s.codex.modelId } : {}),
    };
  }
  if (s.activeEngine === "claude-code") {
    return {
      engine: "claude-code",
      providerId: "claude-code",
      ...(s.claudeCode?.modelId ? { modelId: s.claudeCode.modelId } : {}),
    };
  }
  return {
    engine: "pi-byok",
    providerId: s.byok.providerId,
    modelId: s.byok.modelId,
  };
}

function getAiErrorCategoryLabelZh(category: AiRequestErrorDiagnosis["category"]): string {
  switch (category) {
    case "auth":
      return "鉴权失败";
    case "quota":
      return "额度不足";
    case "rate_limit":
      return "频率限制";
    case "context_length":
      return "上下文超限";
    case "network":
      return "网络异常";
    case "cli_unavailable":
      return "本机 CLI";
    case "provider_disabled":
      return "服务商已停用";
    case "server":
      return "服务端异常";
    default:
      return "AI 异常";
  }
}

function createAiErrorDiagnosisCardElement(
  diag: AiRequestErrorDiagnosis,
  onRetry?: () => void,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "ai-error-card";

  const head = document.createElement("div");
  head.className = "ai-error-head";
  const badge = document.createElement("span");
  badge.className = "ai-error-badge";
  badge.textContent = getAiErrorCategoryLabelZh(diag.category);
  const title = document.createElement("strong");
  title.className = "ai-error-title";
  title.textContent = diag.titleZh;
  head.append(badge, title);
  if (diag.httpStatus) {
    const statusBadge = document.createElement("span");
    statusBadge.className = "ai-error-status";
    statusBadge.textContent = `HTTP ${diag.httpStatus}`;
    head.appendChild(statusBadge);
  }
  card.appendChild(head);

  const guidance = document.createElement("div");
  guidance.className = "ai-error-guidance";
  guidance.textContent = diag.guidanceZh;
  card.appendChild(guidance);

  const snippetText = diag.rawMessage.replace(/\s+/g, " ").trim();
  const needsFullDetails = diag.rawMessage.length > 220 || diag.rawMessage.includes("\n");
  if (snippetText) {
    const snippet = document.createElement("div");
    snippet.className = "ai-error-raw-snippet";
    snippet.textContent = needsFullDetails ? `${snippetText.slice(0, 220)}…` : snippetText;
    card.appendChild(snippet);
  }

  const actions = document.createElement("div");
  actions.className = "ai-error-actions";
  if (diag.suggestedSettingsTab) {
    const settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.className = "primary-btn";
    settingsBtn.textContent =
      diag.suggestedSettingsTab === "providers"
        ? "打开「服务商」设置"
        : diag.suggestedSettingsTab === "godot"
          ? "打开 Godot 设置"
          : "打开「Agent」设置";
    settingsBtn.addEventListener("click", () => {
      const target: SettingsModalTab =
        diag.suggestedSettingsTab === "godot" ? "godot-4" : diag.suggestedSettingsTab!;
      void openAiSettingsModal(target);
    });
    actions.appendChild(settingsBtn);
  }
  if (diag.category === "context_length") {
    const compactBtn = document.createElement("button");
    compactBtn.type = "button";
    compactBtn.className = "primary-btn";
    compactBtn.textContent = "一键压缩上下文";
    compactBtn.disabled = isAnyWriteRunning();
    compactBtn.addEventListener("click", () => {
      void handleCompactChatSession();
    });
    actions.appendChild(compactBtn);
  }
  if (onRetry) {
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "outline-btn";
    retryBtn.textContent = "重试本轮";
    retryBtn.disabled = isAnyWriteRunning();
    retryBtn.addEventListener("click", onRetry);
    actions.appendChild(retryBtn);
  }
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "outline-btn";
  copyBtn.textContent = "复制脱敏诊断";
  copyBtn.addEventListener("click", () => {
    void writeClipboardText(scrubCredentialPatterns(diag.diagnosticText))
      .then(() => showToast("已复制脱敏诊断信息"))
      .catch(() => showToast("复制失败，请展开下方原始报错手动复制", 3200));
  });
  actions.appendChild(copyBtn);
  card.appendChild(actions);

  if (needsFullDetails) {
    const details = document.createElement("details");
    details.className = "failure-raw-details";
    const sum = document.createElement("summary");
    sum.textContent = "展开完整原始错误详情";
    const pre = document.createElement("pre");
    pre.className = "failure-raw-pre";
    pre.textContent = diag.rawMessage;
    details.append(sum, pre);
    card.appendChild(details);
  }

  return card;
}

let liveAssistant: { card: HTMLDivElement; prose: HTMLDivElement; timeline?: HTMLDivElement } | null = null;

function isChatNearBottom(): boolean {
  const chat = dom.chatScroll;
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 64;
}

function renderLiveStream(update: "all" | "timeline" | "text" = "all"): void {
  if (!state.isMutatingTurn || (!state.liveStreamText && !state.liveTimeline.length && !state.liveStreamSteps.length)) {
    liveAssistant?.card.remove();
    liveAssistant = null;
    return;
  }
  const follow = isChatNearBottom();
  if (!liveAssistant) {
    const card = document.createElement("div");
    card.className = "live-stream-card";
    const prose = document.createElement("div");
    prose.className = "agent-prose";
    prose.hidden = true;
    card.appendChild(prose);
    liveAssistant = { card, prose };
  }
  const live = liveAssistant;
  if (live.card.parentElement !== dom.chatScroll) dom.chatScroll.appendChild(live.card);
  if (update !== "text" || !live.timeline) {
    const elapsedSec = state.activeTurnStartedAtMs
      ? Math.max(0, Math.floor((Date.now() - state.activeTurnStartedAtMs) / 1000))
      : 0;
    const activeStep =
      [...state.liveTimeline].reverse().find((s) => s.status === "running") ??
      state.liveTimeline[state.liveTimeline.length - 1];
    const headline = activeStep
      ? activeStep.target
        ? `${activeStep.label} · ${activeStep.target}`
        : activeStep.label
      : state.activeTurnPhase
        ? `正在${state.activeTurnPhase}…`
        : "AI 正在处理…";

    const timelineSteps: TurnTimelineStep[] =
      state.liveTimeline.length > 0
        ? state.liveTimeline
        : state.liveStreamSteps.map((s, idx, arr) => ({
            id: `legacy-step-${idx}`,
            kind: "phase",
            label: s,
            status: idx === arr.length - 1 ? "running" : "done",
            startedAtMs: state.activeTurnStartedAtMs ?? Date.now(),
          }));

    const timeline = createTimelineCardElement({
      steps: timelineSteps,
      isLive: true,
      expanded: state.liveTimelineExpanded,
      headline,
      elapsedSec,
      overallStatus: "running",
      onToggle: () => {
        state.liveTimelineExpanded = !state.liveTimelineExpanded;
        renderLiveStream("timeline");
      },
    });
    if (live.timeline) live.timeline.replaceWith(timeline);
    else live.card.prepend(timeline);
    live.timeline = timeline;
  }
  if (update !== "timeline") {
    live.prose.hidden = !state.liveStreamText;
    live.prose.textContent = state.liveStreamText;
  }
  if (follow) dom.chatScroll.scrollTop = dom.chatScroll.scrollHeight;
}

function createAiRevisionActions(snap: StudioProjectSnapshot, rev: StudioProjectSnapshot["revisions"][number]): HTMLElement {
  const quickActions = document.createElement("div");
  quickActions.className = "card-quick-actions ai-revision-actions";
  quickActions.dataset.revision = String(rev.revision);
  const isCurrent = () => isCurrentWorkspaceRevision(snap) && !isAnyWriteRunning() && !isSyncPendingSnapshot(state.snapshot);
  const actions = [{
    label: `试玩 v${rev.revision}`, primary: true,
    run: () => void playLatestAiRevision(snap),
  }];
  if (rev.parentRevision !== null) {
    const parent = rev.parentRevision;
    actions.push({
      label: "同起点对比", primary: false,
      run: () => void startAbCompare(parent, rev.revision),
    }, {
      label: "撤回", primary: false,
      run: () => void handleRollback(parent, { ...state.aiRevisionDraft?.unapplied, ...getDirtyPatch() }),
    });
  }
  for (const action of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = action.primary && state.aiPreviewPending ? "primary-btn" : "outline-btn";
    button.textContent = action.label;
    button.disabled = !isCurrent();
    button.addEventListener("click", () => { if (isCurrent()) action.run(); });
    quickActions.appendChild(button);
  }
  return quickActions;
}

function renderStream(): void {
  const follow = isChatNearBottom();
  const scrollTop = dom.chatScroll.scrollTop;
  dom.chatScroll.innerHTML = "";
  const snap = state.snapshot;

  if (!snap) {
    liveAssistant = null;
    const intro = document.createElement("div");
    intro.className = "msg-agent";
    intro.innerHTML = `<div class="agent-prose">用右侧的精选模板开玩和调参。连接 AI 后，也可以用对话从空白开始。</div>`;
    dom.chatScroll.appendChild(intro);
    return;
  }

  const hasAiCompletionNote = state.streamNotes.some((note) =>
    note.aiRevision !== undefined && note.aiRevision === snap.pointers.previewRev,
  );
  for (const rev of snap.revisions) {
    const card = document.createElement("div");
    card.className = "msg-agent";

    const proofRow = document.createElement("div");
    proofRow.className = "proof-line-row";

    const proofBtn = document.createElement("button");
    proofBtn.className = "proof-line";
    const isOpen = state.openProofRevs.has(rev.revision);
    const dot = document.createElement("span");
    dot.className = "status-dot";
    const vtag = document.createElement("span");
    vtag.className = "vtag";
    vtag.textContent = `v${rev.revision}`;
    const label = document.createElement("span");
    const evidenceLabel = rev.artifactSourceRev ? "沿用试玩结果" : "已自动试玩通过";
    label.textContent = `${evidenceLabel} · 截图详情 ${isOpen ? "▾" : "›"}`;
    proofBtn.append(dot, vtag, label);
    proofBtn.addEventListener("click", () => {
      void toggleProofDrawer(rev.revision);
    });
    proofRow.appendChild(proofBtn);

    const diffCacheKey = `${snap.projectSessionId}:${rev.revision}:auto`;
    const cachedDiff = state.revisionDiffCache.get(diffCacheKey);
    const isDiffOpen = state.openDiffRevs.has(rev.revision);
    const diffBtn = document.createElement("button");
    diffBtn.type = "button";
    diffBtn.className = "proof-line rev-diff-btn";
    const diffLabel = document.createElement("span");
    diffLabel.textContent = cachedDiff?.fileDiff
      ? `文件变更 (${cachedDiff.fileDiff.filesChanged}) ${isDiffOpen ? "▾" : "›"}`
      : `文件变更 ${isDiffOpen ? "▾" : "›"}`;
    diffBtn.appendChild(diffLabel);
    if (cachedDiff?.fileDiff && (cachedDiff.fileDiff.totalAdded > 0 || cachedDiff.fileDiff.totalRemoved > 0)) {
      const addSpan = document.createElement("span");
      addSpan.className = "rev-diff-stat-add";
      addSpan.textContent = `+${cachedDiff.fileDiff.totalAdded}`;
      const delSpan = document.createElement("span");
      delSpan.className = "rev-diff-stat-del";
      delSpan.textContent = `-${cachedDiff.fileDiff.totalRemoved}`;
      diffBtn.append(addSpan, delSpan);
    }
    diffBtn.addEventListener("click", () => {
      void toggleRevisionDiffDrawer(rev.revision);
    });
    proofRow.appendChild(diffBtn);
    card.appendChild(proofRow);

    if (isDiffOpen) {
      const diffDrawer = document.createElement("div");
      diffDrawer.className = "proof-drawer open";
      if (!cachedDiff) {
        const loading = document.createElement("div");
        loading.className = "agent-muted";
        loading.textContent = "正在计算该版本文件变更…";
        diffDrawer.appendChild(loading);
      } else if (cachedDiff.fileDiff) {
        diffDrawer.appendChild(renderCodeDiffFilesElement(cachedDiff.fileDiff, snap, rev.revision, { compact: true }));
      } else {
        const empty = document.createElement("div");
        empty.className = "agent-muted";
        empty.textContent = "暂无文件级变更记录。";
        diffDrawer.appendChild(empty);
      }
      card.appendChild(diffDrawer);
    }

    const drawer = document.createElement("div");
    drawer.className = `proof-drawer${isOpen ? " open" : ""}`;
    if (isOpen) {
      const cached = state.evidenceCache.get(snap.projectSessionId, rev.revision);
      if (!cached) {
        const loading = document.createElement("div");
        loading.className = "agent-muted";
        loading.textContent = "正在加载试玩截图…";
        drawer.appendChild(loading);
      } else {
        const thumbs = document.createElement("div");
        thumbs.className = "proof-thumbs";
        for (const frame of selectFourEvidenceFrames(cached.frames)) {
          const box = document.createElement("div");
          box.className = "pthumb";
          const img = document.createElement("img");
          img.src = frame.dataUrl;
          img.alt = frame.label;
          const cap = document.createElement("span");
          cap.textContent = frame.label;
          box.append(img, cap);
          thumbs.appendChild(box);
        }
        drawer.appendChild(thumbs);

        const meta = document.createElement("div");
        meta.className = "proof-meta";
        const passed = cached.evidence.assertions.filter((a) => a.passed).length;
        const total = cached.evidence.assertions.length;
        const leftTxt = document.createElement("span");
        leftTxt.textContent = `检查通过 ${passed}/${total} · ${cached.frames.length} 帧`;
        meta.append(leftTxt);
        drawer.appendChild(meta);
      }
    }
    card.appendChild(drawer);

    const prose = document.createElement("div");
    prose.className = "agent-prose";
    prose.textContent = rev.summary;
    card.appendChild(prose);

    const quickActions = document.createElement("div");
    quickActions.className = "card-quick-actions";
    if (snap.pointers.previewRev === rev.revision && (state.aiPreviewPending || state.aiRevisionDraft?.revision === rev.revision)) {
      if (!hasAiCompletionNote) card.appendChild(createAiRevisionActions(snap, rev));
    } else if (rev.parentRevision && snap.pointers.previewRev === rev.revision) {
      const cmpPrevBtn = document.createElement("button");
      cmpPrevBtn.className = "outline-btn";
      cmpPrevBtn.style.height = "22px";
      cmpPrevBtn.style.fontSize = "10.5px";
      cmpPrevBtn.textContent = `对比 v${rev.parentRevision}`;
      cmpPrevBtn.addEventListener("click", () => {
        void startAbCompare(rev.parentRevision!, rev.revision);
      });
      const undoBtn = document.createElement("button");
      undoBtn.className = "outline-btn";
      undoBtn.style.height = "22px";
      undoBtn.style.fontSize = "10.5px";
      undoBtn.textContent = `撤销回 v${rev.parentRevision}`;
      undoBtn.addEventListener("click", () => {
        void handleRollback(rev.parentRevision!);
      });
      quickActions.append(cmpPrevBtn, undoBtn);
    } else if (snap.pointers.previewRev && snap.pointers.previewRev !== rev.revision) {
      const cmpBtn = document.createElement("button");
      cmpBtn.className = "text-link";
      cmpBtn.textContent = `对比 v${rev.revision}`;
      cmpBtn.addEventListener("click", () => {
        void startAbCompare(rev.revision, snap.pointers.previewRev!);
      });
      const rbBtn = document.createElement("button");
      rbBtn.className = "text-link";
      rbBtn.textContent = `回到 v${rev.revision}`;
      rbBtn.addEventListener("click", () => {
        void handleRollback(rev.revision);
      });
      quickActions.append(cmpBtn, rbBtn);
    }
    if (quickActions.childElementCount > 0) {
      card.appendChild(quickActions);
    }

    dom.chatScroll.appendChild(card);
  }

  if (state.restoredChatHistory.length > 0) {
    const histDiv = document.createElement("div");
    histDiv.className = "stream-divider-chip";
    const histTitle = document.createElement("div");
    histTitle.className = "stream-divider-title";
    histTitle.textContent = `已恢复上次对话记录（${state.restoredChatHistory.length} 条）`;
    histDiv.appendChild(histTitle);
    dom.chatScroll.appendChild(histDiv);

    for (const item of state.restoredChatHistory) {
      if (item.role === "compaction" || item.role === "reset") {
        const compDiv = document.createElement("div");
        compDiv.className = "stream-divider-chip";
        const t = document.createElement("div");
        t.className = "stream-divider-title";
        t.textContent = item.role === "reset" ? item.text : "历史上下文压缩摘要";
        compDiv.appendChild(t);
        if (item.role === "compaction") {
          const s = document.createElement("div");
          s.className = "stream-divider-summary";
          s.textContent = item.text;
          compDiv.appendChild(s);
        }
        dom.chatScroll.appendChild(compDiv);
      } else if (item.role === "user") {
        const bubble = document.createElement("div");
        bubble.className = "msg-user is-restored";
        const body = document.createElement("div");
        body.className = "msg-user-body";
        body.textContent = item.text;
        bubble.appendChild(body);
        dom.chatScroll.appendChild(bubble);
      } else {
        const wrap = document.createElement("div");
        wrap.className = "msg-agent is-restored";
        const prose = document.createElement("div");
        prose.className = "agent-prose";
        prose.textContent = item.text;
        wrap.appendChild(prose);
        if (item.toolSummary) {
          const pill = document.createElement("span");
          pill.className = "history-tool-pill";
          pill.textContent = item.toolSummary;
          wrap.appendChild(pill);
        }
        dom.chatScroll.appendChild(wrap);
      }
    }
  }

  for (const note of state.streamNotes) {
    if (note.role === "divider") {
      const div = document.createElement("div");
      div.className = "stream-divider-chip";
      const title = document.createElement("div");
      title.className = "stream-divider-title";
      title.textContent = note.text;
      div.appendChild(title);
      if (note.subtext) {
        const sum = document.createElement("div");
        sum.className = "stream-divider-summary";
        sum.textContent = note.subtext;
        div.appendChild(sum);
      }
      dom.chatScroll.appendChild(div);
    } else if (note.role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "msg-user";
      const body = document.createElement("div");
      body.className = "msg-user-body";
      body.textContent = note.text;
      bubble.appendChild(body);
      if (note.userAttachments?.length) {
        const row = document.createElement("div");
        row.className = "msg-user-attachments";
        for (const att of note.userAttachments) {
          const thumbBtn = document.createElement("button");
          thumbBtn.type = "button";
          thumbBtn.className = "msg-user-thumb-btn";
          thumbBtn.title = att.name ?? "参考图（点击放大）";
          const img = document.createElement("img");
          img.src = att.dataUrl;
          img.alt = att.name ?? "参考图";
          thumbBtn.appendChild(img);
          thumbBtn.addEventListener("click", () => {
            openAssetLightbox(att.name ?? "参考图", att.mediaType, att.dataUrl);
          });
          row.appendChild(thumbBtn);
        }
        bubble.appendChild(row);
      }
      dom.chatScroll.appendChild(bubble);
    } else {
      const wrap = document.createElement("div");
      wrap.className = "msg-agent";
      if (note.timeline?.length) {
        const expanded = state.expandedTimelineNoteIds.has(note.id);
        const lastStep = note.timeline[note.timeline.length - 1];
        const status = note.timelineStatus ?? "done";
        const headline =
          status === "error"
            ? `执行过程（未通过：${lastStep?.label ?? "已终止"}）`
            : status === "cancelled"
              ? "执行过程（已取消）"
              : `思考与工具轨迹（共 ${note.timeline.length} 步）`;
        wrap.appendChild(
          createTimelineCardElement({
            steps: note.timeline,
            isLive: false,
            expanded,
            headline,
            elapsedSec: note.timelineDurationSec ?? 0,
            overallStatus: status,
            onToggle: () => {
              if (state.expandedTimelineNoteIds.has(note.id)) {
                state.expandedTimelineNoteIds.delete(note.id);
              } else {
                state.expandedTimelineNoteIds.add(note.id);
              }
              renderStream();
            },
          }),
        );
      }
      if (!note.aiErrorDiagnosis) {
        const prose = document.createElement("div");
        prose.className = "agent-prose";
        prose.textContent = note.text;
        wrap.appendChild(prose);
        if (note.subtext) {
          const sub = document.createElement("div");
          sub.className = "agent-muted";
          sub.textContent = note.subtext;
          wrap.appendChild(sub);
        }
      }
      if (note.aiRevision !== undefined && note.aiRevision === snap.pointers.previewRev) {
        const rev = snap.revisions.find((record) => record.revision === note.aiRevision);
        if (rev) wrap.appendChild(createAiRevisionActions(snap, rev));
      }
      if (note.aiErrorDiagnosis) {
        wrap.appendChild(createAiErrorDiagnosisCardElement(note.aiErrorDiagnosis, note.retryAction));
      }
      if (note.failedDiagnosis) {
        wrap.appendChild(
          createFailureDiagnosisCardElement(note.failedDiagnosis, {
            ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
            ...(note.failedIntent ? { originalIntent: note.failedIntent } : {}),
          }),
        );
      }
      if (note.images?.length) {
        const imgGrid = document.createElement("div");
        imgGrid.className = "card-inline-images";
        const defaultSlot = state.snapshot?.assetsManifest?.slots[0];
        for (const img of note.images) {
          const box = document.createElement("div");
          box.className = "inline-gen-card";
          const imgEl = document.createElement("img");
          imgEl.src = `data:${img.mediaType};base64,${img.dataBase64}`;
          imgEl.alt = img.prompt ?? img.filename;
          box.appendChild(imgEl);
          if (defaultSlot) {
            const adoptBtn = document.createElement("button");
            adoptBtn.className = "outline-btn";
            adoptBtn.style.fontSize = "10px";
            adoptBtn.style.height = "22px";
            adoptBtn.textContent = `采纳到 ${defaultSlot.label}`;
            adoptBtn.addEventListener("click", () => {
              void handleAdoptInlineGeneratedImage(defaultSlot.slotId, img);
            });
            box.appendChild(adoptBtn);
          }
          imgGrid.appendChild(box);
        }
        wrap.appendChild(imgGrid);
      }
      if (note.questionnaire) {
        const q = note.questionnaire;
        const qCard = document.createElement("div");
        qCard.className = "questionnaire-card";
        const qHead = document.createElement("div");
        qHead.className = "q-card-head";
        const qTitle = document.createElement("strong");
        qTitle.textContent = q.title ?? "先确认几个创作细节";
        const qBadge = document.createElement("span");
        qBadge.className = "plan-rev-badge";
        qBadge.textContent = `${q.questions.length} 个问题`;
        qHead.append(qTitle, qBadge);
        qCard.appendChild(qHead);

        const isSubmitted = state.submittedQuestionnaireIds.has(q.questionnaireId);
        let answers = state.questionnaireAnswersById.get(q.questionnaireId);
        if (!answers) {
          answers = {};
          state.questionnaireAnswersById.set(q.questionnaireId, answers);
        }

        for (const item of q.questions) {
          const itemBox = document.createElement("div");
          itemBox.className = "q-item";
          const qLabel = document.createElement("div");
          qLabel.className = "q-item-label";
          qLabel.textContent = `${item.question}${item.multiSelect ? "（可多选）" : ""}`;
          itemBox.appendChild(qLabel);

          const optRow = document.createElement("div");
          optRow.className = "q-options";
          const currentVal = answers[item.id];
          for (const opt of item.options) {
            const btn = document.createElement("button");
            btn.type = "button";
            const selected = item.multiSelect
              ? Array.isArray(currentVal) && currentVal.includes(opt)
              : currentVal === opt;
            btn.className = `q-opt-btn${selected ? " selected" : ""}`;
            btn.textContent = opt;
            btn.disabled = isSubmitted || isAnyWriteRunning();
            btn.addEventListener("click", () => {
              if (item.multiSelect) {
                const prev = Array.isArray(answers![item.id]) ? [...(answers![item.id] as string[])] : [];
                const idx = prev.indexOf(opt);
                if (idx >= 0) prev.splice(idx, 1);
                else prev.push(opt);
                answers![item.id] = prev;
              } else {
                answers![item.id] = opt;
              }
              renderStream();
            });
            optRow.appendChild(btn);
          }
          itemBox.appendChild(optRow);
          qCard.appendChild(itemBox);
        }

        const qActions = document.createElement("div");
        qActions.className = "card-quick-actions";
        const submitQBtn = document.createElement("button");
        submitQBtn.className = "primary-btn";
        submitQBtn.style.height = "24px";
        submitQBtn.style.fontSize = "11px";
        submitQBtn.textContent = isSubmitted ? "已提交回答" : "提交回答并生成方案";
        const allAnswered = q.questions.every((item) => {
          const v = answers![item.id];
          return item.multiSelect ? Array.isArray(v) && v.length > 0 : typeof v === "string" && v.length > 0;
        });
        submitQBtn.disabled = isSubmitted || isAnyWriteRunning() || !allAnswered;
        submitQBtn.addEventListener("click", () => {
          state.submittedQuestionnaireIds.add(q.questionnaireId);
          renderStream();
          void runAiPlanTurn(note.planPrompt ?? note.text, {
            ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
            ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
            questionnaireAnswers: { ...answers! },
            questionnaireQuestions: Object.fromEntries(q.questions.map((item) => [item.id, item.question])),
          }).then((submitted) => {
            if (!submitted) {
              state.submittedQuestionnaireIds.delete(q.questionnaireId);
              renderStream();
            }
          });
        });
        qActions.appendChild(submitQBtn);
        qCard.appendChild(qActions);
        wrap.appendChild(qCard);
      }
      if (note.plan) {
        const plan = note.plan;
        const pCard = document.createElement("div");
        pCard.className = "plan-card";
        const pHead = document.createElement("div");
        pHead.className = "plan-card-head";
        const pTitle = document.createElement("strong");
        pTitle.textContent = plan.title;
        const pBadge = document.createElement("span");
        pBadge.className = "plan-rev-badge";
        pBadge.textContent = plan.baseRevision > 0 ? `基于 v${plan.baseRevision}` : "基于空白项目";
        pHead.append(pTitle, pBadge);
        pCard.appendChild(pHead);

        const pSummary = document.createElement("div");
        pSummary.className = "agent-muted";
        pSummary.textContent = plan.summary;
        pCard.appendChild(pSummary);

        const stepList = document.createElement("ol");
        stepList.className = "plan-step-list";
        for (const s of plan.steps) {
          const li = document.createElement("li");
          const strong = document.createElement("strong");
          strong.textContent = s.title;
          li.append(strong, document.createTextNode(`：${s.detail}`));
          stepList.appendChild(li);
        }
        pCard.appendChild(stepList);

        const alreadyApproved = state.approvedPlanIds.has(plan.planId);
        const pActions = document.createElement("div");
        pActions.className = "card-quick-actions";
        const approveBtn = document.createElement("button");
        approveBtn.className = "primary-btn";
        approveBtn.style.height = "24px";
        approveBtn.style.fontSize = "11px";
        approveBtn.textContent = alreadyApproved ? "已批准执行" : "批准并开始执行";
        approveBtn.disabled = alreadyApproved || isAnyWriteRunning();
        approveBtn.addEventListener("click", () => {
          state.approvedPlanIds.add(plan.planId);
          setComposerMode("execute");
          renderStream();
          void runAiAgentTurn(plan.prompt, {
            ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
            ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
            approvedPlanId: plan.planId,
          });
        });
        pActions.appendChild(approveBtn);
        pCard.appendChild(pActions);
        wrap.appendChild(pCard);
      }
      if (note.actionLabel && note.onAction) {
        const actRow = document.createElement("div");
        actRow.className = "card-quick-actions";
        const actBtn = document.createElement("button");
        actBtn.className = "outline-btn";
        actBtn.textContent = note.actionLabel;
        actBtn.addEventListener("click", note.onAction);
        actRow.appendChild(actBtn);
        if (note.secondaryActionLabel && note.onSecondaryAction) {
          const secBtn = document.createElement("button");
          secBtn.className = "outline-btn";
          secBtn.textContent = note.secondaryActionLabel;
          secBtn.addEventListener("click", note.onSecondaryAction);
          actRow.appendChild(secBtn);
        }
        wrap.appendChild(actRow);
      }
      dom.chatScroll.appendChild(wrap);
    }
  }

  renderLiveStream();

  const hasUserInteraction =
    state.restoredChatHistory.length > 0 || state.streamNotes.some((n) => n.role === "user");
  if (!hasUserInteraction && !state.isMutatingTurn) {
    const guide = document.createElement("div");
    guide.className = "chat-guide-card";
    const guideTitle = document.createElement("div");
    guideTitle.className = "chat-guide-title";
    guideTitle.textContent = "怎么修改这个游戏？";
    const guideList = document.createElement("div");
    guideList.className = "chat-guide-list";
    for (const tip of [
      "右侧直接试玩，拖动底部滑条实时调手感",
      "点舞台上方「选元素」可直接圈选画面角色",
      "连接 AI 后用中文提需求，试玩验好再保存",
    ]) {
      const row = document.createElement("div");
      row.className = "chat-guide-row";
      const dot = document.createElement("span");
      dot.className = "chat-guide-dot";
      const txt = document.createElement("span");
      txt.textContent = tip;
      row.append(dot, txt);
      guideList.appendChild(row);
    }
    guide.append(guideTitle, guideList);
    if (!isAiReady()) {
      const nudge = document.createElement("div");
      nudge.className = "chat-ai-nudge";
      const nudgeText = document.createElement("span");
      nudgeText.textContent = "还没连接 AI？接入后即可用中文改游戏";
      const nudgeBtn = document.createElement("button");
      nudgeBtn.type = "button";
      nudgeBtn.className = "primary-btn";
      nudgeBtn.style.height = "24px";
      nudgeBtn.style.fontSize = "11px";
      nudgeBtn.textContent = "去连接";
      nudgeBtn.addEventListener("click", () => void openAiSettingsModal());
      nudge.append(nudgeText, nudgeBtn);
      guide.appendChild(nudge);
    }
    dom.chatScroll.appendChild(guide);

    const recipes = resolveStarterPromptRecipes(state.engineCatalog, snap.project.skeletonId);
    if (recipes.length > 0) {
      const box = document.createElement("div");
      box.className = "starter-recipes-card";
      const head = document.createElement("div");
      head.className = "starter-recipes-head";
      const star = document.createElement("span");
      star.className = "starter-recipes-star";
      star.setAttribute("aria-hidden", "true");
      star.textContent = "✦";
      const headText = document.createElement("span");
      headText.textContent = "点一下填入改造灵感";
      head.append(star, headText);
      const list = document.createElement("div");
      list.className = "starter-recipes-list";
      for (const prompt of recipes) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "starter-recipe-chip";
        chip.textContent = `✦ ${prompt}`;
        chip.addEventListener("click", () => {
          const value = applyStarterPrompt(dom.composerInput.value, prompt, recipes);
          dom.composerInput.value = value;
          dom.composerInput.focus();
          dom.composerInput.setSelectionRange(value.length, value.length);
        });
        list.appendChild(chip);
      }
      box.append(head, list);
      dom.chatScroll.appendChild(box);
    }
  }

  dom.chatScroll.scrollTop = follow ? dom.chatScroll.scrollHeight : scrollTop;
}

async function captureStageFreezeUrl(): Promise<string | null> {
  const rect = dom.stageFrameBox.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return null;
  const res = await desktop.captureStageFrame({
    rect: {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    },
  });
  return res.dataUrl;
}

function setFreezeFrame(dataUrl: string | null): void {
  if (dataUrl) {
    dom.freezeOverlay.src = dataUrl;
    dom.freezeOverlay.classList.add("visible");
  } else {
    dom.freezeOverlay.classList.remove("visible");
  }
}

function isCurrentMount(request: DeferredMountRequest): boolean {
  return request.requestSeq === state.mountRequestSeq &&
    request.projectSessionId === state.snapshot?.projectSessionId &&
    (!request.abCommit || request.abCommit.reqSeq === state.abRequestSeq);
}

async function mountPreviewRevision(opts: PreviewMountOptions = {}): Promise<PreviewSessionInfo | null> {
  const snap = state.snapshot;
  if (!snap) return null;
  if (opts.projectSessionId && opts.projectSessionId !== snap.projectSessionId) {
    return null;
  }
  if (opts.abCommit && opts.abCommit.reqSeq !== state.abRequestSeq) {
    return null;
  }
  state.pendingMount = null;
  return mountPreviewRequest({
    ...opts,
    requestSeq: ++state.mountRequestSeq,
    projectSessionId: snap.projectSessionId,
  });
}

async function playLatestAiRevision(snap: StudioProjectSnapshot): Promise<void> {
  if (!isCurrentWorkspaceRevision(snap) || snap.pointers.previewRev === null || isAnyWriteRunning()) return;
  setActiveTab("game");
  try {
    if (stage.getAbState()?.active) {
      await exitAbCompare();
    } else {
      await mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: snap.pointers.previewRev, captureFreeze: true });
    }
  } catch (err) {
    if (isCurrentWorkspaceRevision(snap)) {
      showToast(`试玩启动失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function mountPreviewRequest(request: DeferredMountRequest): Promise<PreviewSessionInfo | null> {
  const snap = state.snapshot;
  const canMount = () => {
    if (!isCurrentMount(request)) return false;
    if (hasUsableStageBox()) return true;
    state.pendingMount = request;
    return false;
  };
  if (!snap || !canMount()) return null;

  const preview = request.preview ?? await desktop.startPreview({
    projectId: snap.project.projectId,
    projectSessionId: request.projectSessionId,
    ...(request.revision !== undefined ? { revision: request.revision } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.sceneId !== undefined ? { sceneId: request.sceneId } : {}),
  });
  request.preview = preview;
  if (preview.projectSessionId !== request.projectSessionId || !canMount()) return null;

  dom.welcomeOverlay.classList.add("hidden");
  dom.godotStageBanner.classList.add("hidden");
  clearSelectionUi();

  const controller = new AbortController();
  mountingStage = { request, controller };
  const ab = request.abCommit;
  const viewingWorkspaceRevision = preview.revision === snap.pointers.previewRev;
  const tuningSpecs = viewingWorkspaceRevision ? snap.config?.specs : undefined;
  let mounted: Awaited<ReturnType<SingleStageController["mount"]>>;
  try {
    mounted = await stage.mount(dom.stageFrame, {
      preview,
      enableBridge: true,
      captureFreezeFrame: Boolean(request.captureFreeze),
      onFreezeFrame: setFreezeFrame,
      captureRect: captureStageFreezeUrl,
      canMount,
      signal: controller.signal,
      ...(tuningSpecs ? { tuningSpecs } : {}),
      ...(ab ? {
        abState: {
          active: true,
          revA: ab.revA,
          revB: ab.revB,
          showing: ab.side,
          seed: ab.seed,
          sceneId: ab.sceneId,
          displayedConfigValues: { ...ab.displayedConfigValues },
        },
      } : {}),
    });
  } finally {
    if (mountingStage?.controller === controller) mountingStage = null;
  }
  if (!mounted.mounted || !isCurrentMount(request)) return null;
  if (!ab && mounted.bridge.mode === "connected" && (viewingWorkspaceRevision || !state.aiPreviewPending)) {
    const dirty = getDirtyPatch();
    if (Object.keys(dirty).length > 0 && !stage.getAbState()?.active) {
      await stage.bridge.tune(dirty);
      if (!isCurrentMount(request)) return null;
    }
  }

  if (!ab && state.aiPreviewPending && preview.revision === state.snapshot?.pointers.previewRev) {
    state.aiPreviewPending = false;
    renderStream();
  }
  updateStatusChrome();
  renderTuningPanel();
  renderVersionPopover();
  return preview;
}

function invalidateCodeReads(): void {
  state.codeLoadSeq++;
  state.codeLoading = false;
  state.codeLoadingPath = null;
  state.workspaceFiles = [];
}

function resetWorkspacePanels(): void {
  resetProjectSkillContext();
  cancelStageRecording();
  setStageMoreOpen(false);
  dom.exportPopover.classList.remove("open");
  invalidateCodeReads();
  state.codeSelectedPath = null;
  state.codeDrafts.clear();
  state.lanPreview = null;
  closeLanPreviewModal();
  state.ttsPreviewCandidateId = null;
  dom.ttsPreviewBox.classList.add("hidden");
  dom.ttsPreviewAudio.removeAttribute("src");
  state.sfxRequest = null;
  dom.sfxPreviewBox.classList.add("hidden");
  dom.sfxPreviewAudio.pause();
  dom.sfxPreviewAudio.removeAttribute("src");
  dom.sfxPreviewAudio.load();
  dom.sfxPreviewMeta.textContent = "";
  state.prop3dRequest = null;
  state.prop3dLastPreview = null;
  state.assetsCategory = "all";
  state.workspaceHasGlb = null;
  applyAssetsCategoryFilter();
  dom.prop3dPreviewBox.classList.add("hidden");
  dom.prop3dPreviewMeta.textContent = "";
  ++state.diffRequestSeq;
  clearDiffEvidenceFilmstrip();
  state.openWorkshopPath = null;
  state.openAssetGenSlotId = null;
  state.slotImageDrafts.clear();
  closeAssetLightbox();
  resetWorkspaceMedia();
  renderCodeFileTree();
  updateCodeEditorChrome();
}

function setProjectSnapshot(snap: StudioProjectSnapshot | null): void {
  const previous = state.snapshot;
  const wasSyncPending = isSyncPendingSnapshot(previous);
  state.snapshot = snap;
  state.workspaceSyncPending = Boolean(snap && (snap.syncState.pendingSyncSourceRev ||
    snap.syncState.syncedCasVersion < snap.pointers.casVersion));
  const sessionChanged = previous?.projectSessionId !== snap?.projectSessionId;
  const revisionChanged = previous?.pointers.casVersion !== snap?.pointers.casVersion ||
    previous?.pointers.previewRev !== snap?.pointers.previewRev;
  const syncChanged = wasSyncPending !== state.workspaceSyncPending;
  const artBibleDraft = refreshArtBibleDraft(state.artBibleDraft, artBibleDraftForSnapshot(snap));
  if (artBibleDraft !== state.artBibleDraft || syncChanged) {
    loadArtBibleDraft(syncChanged && artBibleDraft?.waitingForCasVersion === undefined
      ? artBibleDraftForSnapshot(snap) : artBibleDraft);
    renderArtBibleCard();
  }
  if (sessionChanged) {
    state.aiPreviewPending = false;
    state.aiRevisionDraft = null;
    state.creatorTarget = null;
    state.staleFailureAttemptIds.clear();
    state.evidenceCache.clear();
    state.openProofRevs.clear();
    state.skillDrafts.clear();
    resetWorkspacePanels();
    if (!state.projectSwitching) void refreshProjectSkills(snap);
  } else if (revisionChanged || syncChanged) {
    if (revisionChanged) {
      for (const draft of state.slotImageDrafts.values()) delete draft.candidate;
    }
    invalidateCodeReads();
    for (const [filePath, draft] of state.codeDrafts) {
      if (!isDirtyCodeDraft(draft)) state.codeDrafts.delete(filePath);
    }
    resetWorkspaceMedia();
    renderCodeFileTree();
  }
  updateCodeEditorChrome();
  if (snap && !state.projectSwitching && !state.workspaceSyncPending &&
      (sessionChanged || revisionChanged || syncChanged)) {
    if (state.activeTab === "code") void refreshCodeExplorer();
    if (state.activeTab === "assets") void refreshWorkspaceMediaSection();
  }
}

async function refreshSnapshot(expectedSessionId?: string): Promise<StudioProjectSnapshot | null> {
  const atStart = state.snapshot;
  if (expectedSessionId && atStart?.projectSessionId !== expectedSessionId) return null;
  const canApply = () => state.snapshot?.projectSessionId === atStart?.projectSessionId;
  try {
    const snap = await desktop.getProjectState();
    if (!canApply() || (expectedSessionId && snap.projectSessionId !== expectedSessionId)) return null;
    if (snap.projectSessionId === state.snapshot?.projectSessionId && snap.pointers.casVersion < state.snapshot.pointers.casVersion) {
      return state.snapshot;
    }
    setProjectSnapshot(snap);
    return snap;
  } catch {
    if (!expectedSessionId && canApply()) setProjectSnapshot(null);
    return null;
  }
}

async function resetToNoProjectState(): Promise<void> {
  if (state.stageFullscreen) setStageFullscreen(false);
  setProjectSnapshot(null);
  resetWorkspacePanels();
  state.composerAttachments = [];
  renderComposerAttachments();
  state.storageUsage = null;
  state.workspaceSyncPending = false;
  state.pendingMount = null;
  state.draftValues = {};
  state.dirtyKeys.clear();
  state.savedPreAbDraft = null;
  state.revisionDiffCache.clear();
  state.openDiffRevs.clear();
  state.diffCompareFromRev = null;
  state.diffCompareToRev = null;
  state.restoredChatHistory = [];
  state.restoredChatHistorySeq++;
  await stage.unmount(dom.stageFrame);
  clearSelectionUi();
  dom.godotStageBanner.classList.add("hidden");
  dom.blankStageBanner.classList.add("hidden");
  dom.welcomeOverlay.classList.remove("hidden");
  renderStoragePopoverSection();
  renderRail();
  renderTuningPanel();
  renderAssetsPanel();
  renderVersionPopover();
  renderStream();
  updateStatusChrome();
}

async function refreshManagedProjects(): Promise<void> {
  const seq = ++managedProjectsRefreshSeq;
  const projects = await desktop.listManagedProjects().catch(() => []);
  if (seq !== managedProjectsRefreshSeq) return;
  state.managedProjects = projects;
  renderRail();
}

async function runBackgroundV1Bootstrap(snap: StudioProjectSnapshot): Promise<void> {
  const token = makeTurnToken("v1");
  state.isBootstrapping = true;
  state.activeTurnToken = token;
  state.activeTurnPhase = "后台验收 v1";
  updateStatusChrome();
  try {
    const res = await desktop.ensureV1Bootstrapped({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      turnToken: token,
    });
    if (state.snapshot?.projectSessionId !== snap.projectSessionId) return;

    const latestSnap = await refreshSnapshot();
    state.isBootstrapping = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;

    if (res?.committed && res.revision) {
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latestSnap)) {
        state.workspaceSyncPending = true;
        addNote("agent", `v${res.revision.revision} 已提交到账本，但工作区同步待恢复。`, {
          subtext: "请点击下方按钮重新打开项目自动完成工作区同步。",
          actionLabel: "重新打开恢复工作区",
          onAction: () => {
            if (latestSnap) void openProjectByPath(latestSnap.workspaceDir);
          },
        });
      } else {
        addNote("agent", `已锁定首个可回退版本 v${res.revision.revision}（双视口试玩验收全部通过）。`, {
          subtext:
            state.dirtyKeys.size > 0
              ? "你当前的滑条草稿已保留，点击「保存为 v2」即可生成你的专属版本。"
              : "你可以继续微调手感、点击「点选」图标框选舞台对象，或导出 itch.io HTML5 ZIP。",
        });
        if (
          !stage.getCurrentPreview() ||
          (state.dirtyKeys.size === 0 && stage.getCurrentPreview()?.isPrebuiltSample)
        ) {
          // Mount newly committed v1 immediately for Godot (no draft preview) or menu-phase draft!
          const phase = stage.getLastProjection()?.phase;
          if (!stage.getCurrentPreview() || !phase || phase === "menu") {
            await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: Boolean(stage.getCurrentPreview()) });
          }
        }
      }
    } else if (res?.errorCode === "TURN_CANCELLED") {
      addNote("agent", "已取消后台 v1 初始化（草稿仍可继续试玩和实时调手感）。", {
        actionLabel: "重新初始化 v1",
        onAction: () => {
          if (state.snapshot && !isAnyWriteRunning()) {
            void runBackgroundV1Bootstrap(state.snapshot);
          }
        },
      });
    } else if (res?.errorMessage) {
      showToast(`v1 验证未通过：${res.errorMessage}`, 4200);
    }

    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
    renderGodotUi();
    void refreshStorageUsage();
    void refreshManagedProjects();
  } catch (err) {
    state.isBootstrapping = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    renderGodotUi();
    showToast(`v1 初始化异常：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function activateNewProjectSnapshot(snap: StudioProjectSnapshot): Promise<void> {
  setProjectSnapshot(snap);
  state.revisionDiffCache.clear();
  state.openDiffRevs.clear();
  state.diffCompareFromRev = null;
  state.diffCompareToRev = null;
  state.restoredChatHistory = [];
  state.restoredChatHistorySeq++;
  state.streamNotes = [];
  state.savedPreAbDraft = null;
  stage.setAbState(null);
  await stage.unmount(dom.stageFrame);
  syncDraftFromSnapshot();
  applyStageAspectForSkeleton(snap.project.skeletonId);
  setActiveTab("game");
  renderTuningPanel();
  renderAssetsPanel();
  renderStream();
  await refreshManagedProjects();
  void refreshStorageUsage();

  if (isBlankUninitializedProject(snap)) {
    dom.welcomeOverlay.classList.add("hidden");
    state.isBootstrapping = false;
    state.activeTurnPhase = null;
    if (snap.project.engineId === "godot-4") {
      await refreshGodotStatus();
    }
    updateStatusChrome();
    renderGodotUi();
    addNote(
      "agent",
      `已创建空白 ${engineDisplayName(snap.project.engineId)} 项目「${snap.project.name}」（无预设玩法、素材与锁定规则）。`,
      {
        subtext:
          "直接在下方告诉 AI 你想做什么游戏（推荐先切到「规划」模式出方案），或点上方「代码」页查看和编写初始文件；首版通过自动试玩后会保存为 v1。",
      },
    );
    return;
  }

  if (snap.project.engineId === "godot-4") {
    dom.welcomeOverlay.classList.add("hidden");
    const st = await refreshGodotStatus();
    state.isBootstrapping = false;
    state.activeTurnPhase = null;
    updateStatusChrome();
    renderGodotUi();
    if (st?.available) {
      addNote(
        "agent",
        `已创建 Godot 4 项目「${snap.project.name}」（Lantern Hopper）。本机 Godot ${st.version ?? "4"} 与 Web 模板已就绪，正在后台构建并验收 v1…`,
      );
      await runBackgroundV1Bootstrap(snap);
    } else {
      addNote(
        "agent",
        `已创建 Godot 4 项目「${snap.project.name}」。请按右侧引导完成本机 Godot 4.3+ 路径关联或下载 17 MB Web 导出模板，完成后即可自动构建试玩。`,
      );
    }
    return;
  }

  const tplMeta = findCatalogTemplateBySkeleton(state.engineCatalog, snap.project.skeletonId);
  const label =
    snap.project.skeletonId === "neon-survivor"
      ? `${snap.project.name}（霓虹割草模板）已启动！使用 WASD / 方向键走位、自动索敌射击、空格释放脉冲清屏，拖动下方滑条即可实时调参。`
      : snap.project.skeletonId === "pixel-dash"
        ? `${snap.project.name}（横版跳跃跑酷模板）已启动！A/D 移动、W/↑/空格跳跃（含土狼时间与缓冲）、Shift 空中冲刺，拖动下方滑条实时调 3C 手感。`
        : snap.project.skeletonId === "gate-rush"
          ? `${snap.project.name}（9:16 竖屏算术门试玩模板）已启动！已自动切到 9:16 竖屏比例，左右移动穿过蓝色增益门壮大军团，拖动下方滑条可实时调节奏。`
          : snap.project.skeletonId === "voxel-arena"
            ? `${snap.project.name}（Three.js 3D 方块防御模板）已启动！使用 WASD / 方向键驾驶机甲巡防星核、空格释放等离子脉冲，也可拖动下方滑条实时调参。`
            : snap.project.engineId === "three-3d"
              ? `${snap.project.name}（${tplMeta?.nameZh ?? "Three.js 3D 滑翔模板"}）已启动！使用 A/D 或左右方向键倾斜滑翔、空格滑翔加速，也可直接拖动下方滑条实时调 3D 手感。`
              : `${snap.project.name} 试玩草稿已启动！你可以立刻使用 WASD / 方向键开船、空格冲刺，或直接拖动下方滑条实时调手感。`;
  addNote("agent", label, { subtext: "后台正在自动完成构建与双视口试玩验收（v1）…" });
  await mountPreviewRevision({ captureFreeze: false });
  await runBackgroundV1Bootstrap(snap);
}

async function startZeroKeyQuickStart(opts?: {
  name?: string;
  engineId?: "phaser-2d" | "three-3d" | "godot-4";
  skeletonId?: string;
}): Promise<void> {
  if (isAnyWriteRunning() || state.projectSwitching) return;
  state.projectSwitching = true;
  resetProjectSkillContext();
  try {
    state.isBootstrapping = true;
    state.activeTurnPhase = "准备试玩舞台";
    updateStatusChrome();

    const snap = await desktop.createManagedProject({
      name: opts?.name ?? "Sunlit Cove",
      engineId: opts?.engineId ?? "phaser-2d",
      skeletonId: opts?.skeletonId ?? "sunlit-cove",
      autoBootstrapV1: false,
    });
    state.projectSwitching = false;
    await activateNewProjectSnapshot(snap);
  } catch (err) {
    state.projectSwitching = false;
    void refreshProjectSkills(await refreshSnapshot());
    state.isBootstrapping = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`启动失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function handleCreateProjectFromModal(): Promise<void> {
  if (isAnyWriteRunning() || state.projectSwitching) return;
  const name = dom.inpNewProjName.value.trim();
  if (!name) {
    showToast("请填写项目名称");
    return;
  }
  const engineId = state.newProjEngineId;
  const engineTemplates = resolveTemplatesForEngine(state.engineCatalog, engineId);
  const selectedTemplate = engineTemplates.find((t) => t.skeletonId === state.newProjSkeletonId);
  const skeletonId =
    state.newProjStarterMode === "blank"
      ? "blank"
      : selectedTemplate?.skeletonId ??
        (engineId === "three-3d"
          ? "skyward-drift"
          : engineId === "godot-4"
            ? "lantern-hopper"
            : "sunlit-cove");
  if (state.newProjUseCustomDir && !state.newProjCustomDir) {
    showToast("请先选择自定义空文件夹");
    return;
  }

  closeNewProjectModal();
  state.projectSwitching = true;
  resetProjectSkillContext();
  try {
    state.isBootstrapping = true;
    state.activeTurnPhase = "创建项目";
    updateStatusChrome();

    const snap = state.newProjUseCustomDir
      ? await desktop.createProjectAtAuthorizedDir({
          targetDir: state.newProjCustomDir,
          name,
          engineId,
          skeletonId,
          autoBootstrapV1: false,
        })
      : await desktop.createManagedProject({
          name,
          engineId,
          skeletonId,
          autoBootstrapV1: false,
        });
    state.projectSwitching = false;
    await activateNewProjectSnapshot(snap);
  } catch (err) {
    state.projectSwitching = false;
    void refreshProjectSkills(await refreshSnapshot());
    state.isBootstrapping = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`创建项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function openProjectByPath(projectDir: string): Promise<void> {
  if (isAnyWriteRunning() || state.projectSwitching) return;
  state.projectSwitching = true;
  resetWorkspacePanels();
  try {
    const snap = await desktop.openProject({ projectDir, autoBootstrapV1: false });
    setProjectSnapshot(snap);
    state.revisionDiffCache.clear();
    state.openDiffRevs.clear();
    state.diffCompareFromRev = null;
    state.diffCompareToRev = null;
    state.restoredChatHistory = [];
    state.streamNotes = [];
    state.savedPreAbDraft = null;
    stage.setAbState(null);
    await stage.unmount(dom.stageFrame);
    syncDraftFromSnapshot();
    applyStageAspectForSkeleton(snap.project.skeletonId);
    setActiveTab("game");
    await refreshManagedProjects();
    void refreshStorageUsage();
    await refreshChatHistory(snap);
    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    showWorkspaceRecoveryBackup(snap);
    renderStream();

    if (isBlankUninitializedProject(snap)) {
      dom.welcomeOverlay.classList.add("hidden");
      if (snap.project.engineId === "godot-4") {
        await refreshGodotStatus();
      }
      updateStatusChrome();
      renderGodotUi();
      return;
    }

    if (snap.project.engineId === "godot-4" && snap.pointers.previewRev === null) {
      dom.welcomeOverlay.classList.add("hidden");
      const st = await refreshGodotStatus();
      updateStatusChrome();
      renderGodotUi();
      if (st?.available && !snap.needsRepair) {
        await runBackgroundV1Bootstrap(snap);
      }
      return;
    }

    await mountPreviewRevision({ captureFreeze: false });
    if (snap.pointers.previewRev === null && !snap.needsRepair) {
      await runBackgroundV1Bootstrap(snap);
    }
    updateStatusChrome();
    renderGodotUi();
  } catch (err) {
    // Reconcile UI strictly with actual Host state so failed open NEVER leaves ghost UI!
    const actual = await refreshSnapshot();
    if (!actual) {
      await resetToNoProjectState();
    } else {
      renderRail();
      renderTuningPanel();
      renderAssetsPanel();
      renderVersionPopover();
      updateStatusChrome();
    }
    showToast(`打开项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  } finally {
    state.projectSwitching = false;
    void refreshProjectSkills(state.snapshot);
    renderArtBibleCard();
    if (state.activeTab === "code") void refreshCodeExplorer();
    if (state.activeTab === "assets") void refreshWorkspaceMediaSection();
    renderGuardrailsSection();
    updateStatusChrome();
  }
}

async function handleLiveParamChange(key: string, value: number | boolean): Promise<void> {
  // P0-3: Strictly forbid mutating parameters during read-only A/B comparison or sync pending!
  if (stage.getAbState()?.active || state.isMutatingTurn || state.aiPreviewPending || isSyncPendingSnapshot(state.snapshot)) {
    updateStatusChrome();
    renderTuningPanel();
    return;
  }

  setDraftParam(key, value);

  const panelSlider = dom.fullTuneList.querySelector<HTMLInputElement>(
    `input[data-tune-key="${CSS.escape(key)}"]`,
  );
  if (panelSlider && panelSlider.value !== String(value)) {
    panelSlider.value = String(value);
    const valNode = panelSlider.parentElement?.querySelector(".tune-row span:last-child");
    const spec = state.snapshot?.config?.specs.find((s) => s.key === key);
    if (valNode) {
      valNode.textContent = formatSpecValue(
        value,
        spec && spec.type === "number" ? spec.unit : undefined,
      );
    }
  }

  updateStatusChrome();

  // Hot-patch over MessageChannel with ZERO iframe reload!
  const snap = state.snapshot;
  const preview = stage.getCurrentPreview();
  if (snap && stage.getBridgeMode() === "connected") {
    const res = await stage.bridge.tune({ [key]: value });
    if (res?.tuning && res.appliedKeys.includes(key) && state.draftValues[key] === value &&
        isCurrentWorkspaceRevision(snap) && stage.getCurrentPreview() === preview) {
      // Align local draft value with step-quantized value applied by preview bridge!
      setDraftParam(key, res.tuning[key]!);
      updateStatusChrome();
    }
  }
}

async function handleResetDraft(): Promise<void> {
  if (stage.getAbState()?.active || state.isMutatingTurn || state.aiPreviewPending) return;
  syncDraftFromSnapshot();
  renderTuningPanel();
  updateStatusChrome();
  if (stage.getBridgeMode() === "connected" && state.snapshot?.config) {
    await stage.bridge.tune(state.snapshot.config.values);
  }
  showToast("已还原至最近保存的已验证参数");
}

async function handleSaveTuning(): Promise<void> {
  const snap = state.snapshot;
  if (
    !snap ||
    snap.pointers.previewRev === null ||
    isAnyWriteRunning() ||
    state.aiPreviewPending ||
    stage.getAbState()?.active ||
    isSyncPendingSnapshot(snap)
  ) {
    return;
  }
  const patch = getDirtyPatch();
  if (Object.keys(patch).length === 0) return;

  const token = makeTurnToken("tune");
  try {
    state.isMutatingTurn = true;
    state.activeTurnToken = token;
    state.activeTurnPhase = "构建与试玩验证";
    updateStatusChrome();

    const res: TurnExecutionResult = await desktop.submitTuningSave({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      tuningPatch: patch,
      turnToken: token,
    });

    const latestSnap = await refreshSnapshot();
    state.isMutatingTurn = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;

    if (res.committed && res.revision) {
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latestSnap)) {
        state.workspaceSyncPending = true;
        addNote(
          "agent",
          `v${res.revision.revision} 已写入账本，但工作区同步失败（待恢复）。`,
          {
            subtext: "请点击下方按钮重新打开项目自动恢复工作区一致性。",
            actionLabel: "重新打开恢复工作区",
            onAction: () => {
              if (latestSnap) void openProjectByPath(latestSnap.workspaceDir);
            },
          },
        );
        showToast(`v${res.revision.revision} 已提交但工作区同步待恢复`, 4200);
      } else {
        syncDraftFromSnapshot();
        stage.setAbState(null);
        setActiveTab("game");
        await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
        showToast(`已保存并通过试玩验收：v${res.revision.revision}`);
      }
    } else if (res.errorCode === "TURN_CANCELLED") {
      showToast("本次验证已取消，主舞台未受影响");
    } else if (!res.workspaceConflict) {
      addNote("agent", `尝试修改被试玩门禁拦截（未覆盖主舞台）：${res.errorMessage ?? "断言未通过"}`);
      showToast(`验收未通过，已保持原版本：${res.errorMessage ?? ""}`, 4000);
    }

    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
    if (state.activeTab === "diff") void refreshDiffPanel();
  } catch (err) {
    state.isMutatingTurn = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 4000);
  }
}

async function handleRollback(targetRevision: number, draftToKeep?: Record<string, number | boolean>): Promise<void> {
  const snap = state.snapshot;
  if (!snap || state.projectSwitching || snap.pointers.previewRev === null || isAnyWriteRunning() || isSyncPendingSnapshot(snap)) {
    return;
  }

  const token = makeTurnToken("rb");
  const origSessionId = snap.projectSessionId;
  const isCurrent = () => state.activeTurnToken === token &&
    !state.projectSwitching && state.snapshot?.projectSessionId === origSessionId;
  try {
    state.isMutatingTurn = true;
    state.activeTurnToken = token;
    state.activeTurnPhase = `回退至 v${targetRevision}`;
    updateStatusChrome();
    renderArtBibleCard();

    const res = await desktop.submitRollback({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      targetRevision,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken: token,
    });

    if (!isCurrent()) return;
    if (res.committed) holdArtBibleForSnapshot(snap, null);
    const latestSnap = await refreshSnapshot(origSessionId);
    if (!isCurrent()) return;

    if (res.committed && res.revision) {
      const revision = res.revision.revision;
      if (!latestSnap || revision !== targetRevision || latestSnap.pointers.previewRev !== revision ||
          latestSnap.pointers.casVersion !== snap.pointers.casVersion + 1) return;
      state.streamNotes = state.streamNotes.filter((note) => note.failedDiagnosis);
      state.restoredChatHistory = [];
      state.expandedTimelineNoteIds.clear();
      state.openDiffRevs.clear();
      state.diffCompareFromRev = null;
      state.diffCompareToRev = null;
      await refreshChatHistory(latestSnap);
      if (!isCurrent() || !isCurrentWorkspaceRevision(latestSnap)) return;

      // P0-4: NEVER report rollback success or sync stale workspace sliders if workspaceSyncPending is true!
      const syncPending = Boolean(res.workspaceSyncPending || isSyncPendingSnapshot(latestSnap));
      if (syncPending) {
        state.workspaceSyncPending = true;
        addNote(
          "agent",
          `账本指针已切回 v${targetRevision}，但本地工作区同步失败（工作区与产物暂不一致）。`,
          {
            subtext: "请点击下方按钮重新打开项目以自动完成工作区恢复，恢复前已暂停进一步写入。",
            actionLabel: "重新打开恢复工作区",
            onAction: () => {
              void openProjectByPath(latestSnap.workspaceDir);
            },
          },
        );
        showToast(`账本已切回 v${targetRevision}，但工作区同步待恢复`, 4500);
      } else {
        syncDraftFromSnapshot(draftToKeep);
        stage.setAbState(null);
        state.savedPreAbDraft = null;
        setActiveTab("game");
        const firstInteractiveMs = await measureFirstInteractiveMs(
          () => mountPreviewRevision({ projectSessionId: origSessionId, revision, captureFreeze: true }),
          (preview) => hasUsableStageBox() && stage.getCurrentPreview() === preview &&
              stage.getBridgeMode() === "connected"
            ? stage.getLastProjection()
            : undefined,
        );
        if (!isCurrent() || !isCurrentWorkspaceRevision(latestSnap)) return;
        const timing = res.rollbackTimingMs && formatRollbackTiming(res.rollbackTimingMs, firstInteractiveMs);
        state.lastRollbackBadge = timing ?? "";
        showToast(`已回退至 v${targetRevision}${timing ? `（${timing}）` : ""}`);
      }
    } else if (res.errorCode === "TURN_CANCELLED") {
      showToast("回退已取消");
    } else if (!res.workspaceConflict) {
      showToast(`回退失败：${res.errorMessage ?? "未知错误"}`, 4000);
    }

  } catch (err) {
    if (isCurrent()) showToast(`回退异常：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    if (state.activeTurnToken === token) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
      updateStatusChrome();
    }
    if (state.snapshot?.projectSessionId === origSessionId) {
      renderTuningPanel();
      renderAssetsPanel();
      renderVersionPopover();
      renderStream();
      if (state.activeTab === "diff") void refreshDiffPanel();
    }
  }
}

async function mountAbSide(
  reqSeq: number,
  side: "A" | "B",
  revA: number,
  revB: number,
  seed: number,
  sceneId: string,
): Promise<boolean> {
  const snap = state.snapshot;
  if (!snap) return false;
  const targetRev = side === "A" ? revA : revB;

  try {
    const summary = await desktop.getRevisionSummary({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      revision: targetRev,
      includeFileDiff: false,
    });
    if (reqSeq !== state.abRequestSeq || state.snapshot?.projectSessionId !== snap.projectSessionId) {
      return false;
    }

    const preview = await mountPreviewRevision({
      projectSessionId: snap.projectSessionId,
      revision: targetRev,
      seed,
      sceneId,
      captureFreeze: true,
      abCommit: {
        reqSeq,
        revA,
        revB,
        side,
        seed,
        sceneId,
        displayedConfigValues: { ...summary.configValues },
      },
    });
    return Boolean(preview);
  } catch (err) {
    if (reqSeq !== state.abRequestSeq || /superseded/i.test(String(err))) {
      return false;
    }
    showToast(`A/B 切换失败：${err instanceof Error ? err.message : String(err)}`, 3600);
    return false;
  }
}

async function startAbCompare(revA: number, revB: number): Promise<void> {
  const snap = state.snapshot;
  if (!snap || revA === revB || isAnyWriteRunning() || isSyncPendingSnapshot(snap)) return;
  const curPreview = stage.getCurrentPreview();
  const seed = curPreview?.seed ?? 42;
  const sceneId = curPreview?.sceneId ?? "cove-main";

  // Snapshot user's editable draft before locking into read-only A/B compare
  if (!state.savedPreAbDraft) {
    state.savedPreAbDraft = {
      draftValues: { ...state.draftValues },
      dirtyKeys: [...state.dirtyKeys],
    };
  }

  const reqSeq = ++state.abRequestSeq;
  setActiveTab("game");
  stage.setAbState({
    active: true,
    revA,
    revB,
    showing: "A",
    seed,
    sceneId,
    displayedConfigValues: null,
  });
  renderTuningPanel();
  updateStatusChrome();

  // Wait a frame if tab just became visible so stage box has real dimensions
  await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
  const ok = await mountAbSide(reqSeq, "A", revA, revB, seed, sceneId);
  if (ok) {
    showToast(`单舞台只读 A/B 对比中：v${revA} ↔ v${revB}（同 seed=${seed}）`);
  }
}

async function switchAbSide(side: "A" | "B"): Promise<void> {
  const ab = stage.getAbState();
  if (!ab || !ab.active) return;
  const reqSeq = ++state.abRequestSeq;
  await mountAbSide(reqSeq, side, ab.revA, ab.revB, ab.seed, ab.sceneId);
}

async function exitAbCompare(): Promise<void> {
  const snap = state.snapshot;
  const ab = stage.getAbState();
  state.abRequestSeq++;
  stage.setAbState(null);

  if (state.savedPreAbDraft) {
    state.draftValues = { ...state.savedPreAbDraft.draftValues };
    state.dirtyKeys = new Set(state.savedPreAbDraft.dirtyKeys);
    state.savedPreAbDraft = null;
  }

  renderTuningPanel();
  updateStatusChrome();
  if (snap && snap.pointers.previewRev !== null && ab) {
    await mountPreviewRevision({
      revision: snap.pointers.previewRev,
      seed: ab.seed,
      sceneId: ab.sceneId,
      captureFreeze: true,
    });
  }
}

async function handleImportAsset(slotId: string): Promise<void> {
  const snap = state.snapshot;
  if (
    !snap ||
    snap.pointers.previewRev === null ||
    isAnyWriteRunning() ||
    stage.getAbState()?.active ||
    isSyncPendingSnapshot(snap)
  ) {
    return;
  }

  const picked = await desktop.pickLocalImage();
  if (picked.canceled) return;

  const token = makeTurnToken("asset");
  try {
    state.isMutatingTurn = true;
    state.activeTurnToken = token;
    state.activeTurnPhase = `校验并采纳 ${slotId}`;
    updateStatusChrome();

    const res = await desktop.importAndAdoptLocalAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      slotId,
      sourceFilePath: picked.path,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken: token,
    });

    const latestSnap = await refreshSnapshot();
    state.isMutatingTurn = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;

    if (res.committed && res.revision) {
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latestSnap)) {
        state.workspaceSyncPending = true;
        showToast(`v${res.revision.revision} 已采纳，但工作区同步待恢复`, 4200);
      } else {
        // P0-1: Switch to visible Game tab & wait one layout frame BEFORE mounting Phaser so canvas & cameras.main are 100% live!
        setActiveTab("game");
        await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
        await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
        showToast(`已采纳本地图片并生成已验证版本 v${res.revision.revision}`);
      }
    } else if (res.errorCode === "TURN_CANCELLED") {
      showToast("导图采纳已取消");
    } else {
      showToast(`导图采纳未通过：${res.errorMessage ?? "校验失败"}`, 4200);
    }

    renderAssetsPanel();
    renderVersionPopover();
    renderStream();
    updateStatusChrome();
  } catch (err) {
    state.isMutatingTurn = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    showToast(`导图失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

function getExportTarget() {
  const snap = state.snapshot;
  if (!snap || state.projectSwitching || isAnyWriteRunning() || isSyncPendingSnapshot(snap) || snap.needsRepair) return null;
  const ab = stage.getAbState();
  const preview = stage.getCurrentPreview();
  const mountedRev = preview?.projectSessionId === snap.projectSessionId ? preview.revision : null;
  const revision = ab?.active
    ? (ab.showing === "A" ? ab.revA : ab.revB)
    : mountedRev ?? snap.pointers.previewRev ?? 0;
  const label = ab?.active ? `${ab.showing} 侧 · v${revision}` : revision ? `v${revision}` : "未发布的项目源码";
  return {
    scope: { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId },
    revision,
    casVersion: snap.pointers.casVersion,
    label,
    engineId: snap.project.engineId,
    slug: snap.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake-project",
  };
}

async function handleExportZip(): Promise<void> {
  const target = getExportTarget();
  if (!target?.revision) return;
  const { scope, revision, slug } = target;
  const picked = await desktop.pickExportZipPath(`${slug}-v${revision}-itch.zip`);
  if (picked.canceled) return;

  try {
    const res = await desktop.exportRevisionZip({
      ...scope,
      revision,
      outZipPath: picked.path,
    });
    addNote(
      "agent",
      `已导出 itch.io HTML5 ZIP（v${revision}，${res.fileCount} 个文件，${Math.round(res.zipBytes / 1024)} KB），并通过相对路径与离线完整性校验。`,
      { subtext: res.outZipPath },
    );
    showToast(`导出成功并通过 itch.io 校验（${res.fileCount} 个文件）`, 3600);
  } catch (err) {
    showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

function renderExportPopover(): void {
  const target = getExportTarget();
  const canExportBuilt = Boolean(target?.revision);
  const isGodot = state.snapshot?.project.engineId === "godot-4";

  dom.exportTargetLabel.textContent = target ? `导出目标：${target.label}` : "当前无法导出";
  dom.btnExportItchZip.disabled = !canExportBuilt;
  dom.btnExportSingleHtml.disabled = !canExportBuilt || isGodot;
  dom.exportSingleHtmlSub.textContent = isGodot
    ? "Godot 4 项目请使用上方 itch.io ZIP"
    : "双击离线可玩单文件 .html（Phaser / Three.js）";
  dom.btnExportMraidHtml.disabled = !canExportBuilt || isGodot;
  dom.exportMraidCtaInput.disabled = !canExportBuilt || isGodot;
  dom.exportMraidHtmlSub.textContent = isGodot
    ? "Godot 4 项目暂不支持单文件 MRAID 导出"
    : "内置试玩 CTA · 显示原始 HTML 体积与 2/5 MiB gzip 估算档位";
  dom.btnExportMenuSourceZip.disabled = !target;
}

async function handleExportSingleHtml(playableAdMode: PlayableAdMode = "standard"): Promise<void> {
  const isMraid = playableAdMode === "mraid";
  let ctaUrl: string | undefined;
  if (isMraid) {
    const check = validatePlayableCtaUrlInput(dom.exportMraidCtaInput.value);
    if (!check.ok) {
      showToast(check.error, 3600);
      return;
    }
    ctaUrl = check.url;
  }
  dom.exportPopover.classList.remove("open");
  const target = getExportTarget();
  if (!target?.revision) return;
  if (target.engineId === "godot-4") {
    showToast("Godot 4 项目请使用「导出 itch.io HTML5 ZIP」", 3400);
    return;
  }
  if (
    typeof desktop.pickExportHtmlPath !== "function" ||
    typeof desktop.exportSingleFileHtml !== "function"
  ) {
    showToast("当前桌面桥接暂不支持单文件 HTML 导出", 3200);
    return;
  }
  const { scope, revision, slug } = target;
  const defaultName = isMraid ? `${slug}-v${revision}-mraid.html` : `${slug}-v${revision}.html`;
  const picked = await desktop.pickExportHtmlPath(defaultName);
  if (picked.canceled) return;

  try {
    const res = await desktop.exportSingleFileHtml({
      ...scope,
      revision,
      outHtmlPath: picked.path,
      playableAdMode,
      ...(ctaUrl ? { ctaUrl } : {}),
    });
    const budget = formatPlayableAdBudgetBadge(res.htmlBytes, res.gzipBytes, res.budgetTier);
    const modeLabel = res.playableAdMode === "mraid" ? "MRAID 试玩广告单文件 HTML" : "单文件离线 HTML";
    if (state.snapshot?.projectSessionId === scope.projectSessionId) {
      addNote(
        "agent",
        `已导出${modeLabel}（v${revision}，内嵌 ${res.embeddedAssetCount} 个运行资源）。`,
        { subtext: `${budget.detailZh} · ${budget.labelZh} · ${res.outHtmlPath}` },
      );
    }
    showToast(`已导出${modeLabel}（${budget.detailZh}）`, 4200);
  } catch (err) {
    showToast(`单文件 HTML 导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
  }
}

async function handleCaptureProjectCover(): Promise<void> {
  const snap = state.snapshot;
  if (!snap || !stage.getCurrentPreview() || state.coverCaptureBusy || state.projectSwitching) return;
  if (typeof desktop.saveProjectCover !== "function") {
    showToast("当前桌面桥接暂不支持保存项目封面", 3000);
    return;
  }
  const fixedProjectId = snap.project.projectId;
  const fixedSessionId = snap.projectSessionId;
  state.coverCaptureBusy = true;
  updateStatusChrome();
  try {
    const pngDataUrl = await captureStageFreezeUrl();
    if (!pngDataUrl) {
      showToast("未能截取到舞台画面，请确保游戏正在试玩页运行", 3200);
      return;
    }
    if (state.snapshot?.projectSessionId !== fixedSessionId) return;
    await desktop.saveProjectCover({
      projectId: fixedProjectId,
      projectSessionId: fixedSessionId,
      pngDataUrl,
    });
    await refreshManagedProjects();
    if (dom.projectsHubModal.classList.contains("open")) renderProjectsHubGrid();
    if (state.snapshot?.projectSessionId === fixedSessionId) {
      showToast("已更新项目封面（将显示在项目中心）", 3200);
    }
  } catch (err) {
    showToast(`封面抓拍失败：${err instanceof Error ? err.message : String(err)}`, 3600);
  } finally {
    state.coverCaptureBusy = false;
    updateStatusChrome();
  }
}

function formatRecordingTimer(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(safe / 60)).padStart(2, "0");
  const ss = String(safe % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function isCurrentRecording(recording: ActiveStageRecording): boolean {
  return stageRecording === recording && state.activeTab === "game" && !state.projectSwitching &&
    state.snapshot?.projectSessionId === recording.projectSessionId;
}

function cancelStageRecording(): void {
  if (!stageRecording) return;
  const { recorder } = stageRecording;
  stageRecording = null;
  recorder.cancel();
  state.stageRecordingSec = 0;
  updateStatusChrome();
}

function finalizeStageRecording(recording: ActiveStageRecording): Promise<void> {
  if (recording.finalizing) return recording.finalizing;
  if (!isCurrentRecording(recording)) return Promise.resolve();
  recording.finalizing = Promise.resolve().then(async () => {
    try {
      if (!isCurrentRecording(recording)) return;
      const clip = await recording.recorder.stop();
      if (!isCurrentRecording(recording)) return;
      if (!clip) {
        showToast("录屏时长过短或已取消", 2400);
        return;
      }
      if (typeof desktop.pickExportClipPath !== "function" || typeof desktop.saveStageClip !== "function") {
        showToast("当前桌面桥接暂不支持保存录屏", 3000);
        return;
      }
      const slug = recording.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake";
      const picked = await desktop.pickExportClipPath(`${slug}-clip.webm`);
      if (picked.canceled || !isCurrentRecording(recording)) return;

      const saved = await desktop.saveStageClip({
        projectId: recording.projectId,
        projectSessionId: recording.projectSessionId,
        outClipPath: picked.path,
        bytesBase64: clip.bytesBase64,
      });
      if (isCurrentRecording(recording)) {
        showToast(`已保存实机录屏（${clip.durationSec}s，${Math.round(saved.bytes / 1024)} KB）`, 3600);
      }
    } catch (err) {
      if (isCurrentRecording(recording)) {
        showToast(`保存录屏失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      }
    } finally {
      if (isCurrentRecording(recording)) cancelStageRecording();
    }
  });
  updateStatusChrome();
  return recording.finalizing;
}

async function handleToggleStageRecording(): Promise<void> {
  if (stageRecording) {
    if (stageRecording.started) await finalizeStageRecording(stageRecording);
    return;
  }
  const snap = state.snapshot;
  if (!snap || !stage.getCurrentPreview() || state.activeTab !== "game" || state.projectSwitching) return;

  const recorder = new StageClipRecorder({
    captureFrame: () => isCurrentRecording(recording) ? captureStageFreezeUrl() : Promise.resolve(null),
    fps: 12,
    maxDurationSec: 30,
    onTick: (sec) => {
      if (!isCurrentRecording(recording) || recording.finalizing) return;
      state.stageRecordingSec = sec;
      updateStatusChrome();
    },
    onAutoStop: () => {
      if (isCurrentRecording(recording)) void finalizeStageRecording(recording);
    },
  });
  const recording: ActiveStageRecording = {
    recorder,
    projectId: snap.project.projectId,
    projectSessionId: snap.projectSessionId,
    projectName: snap.project.name,
    started: false,
    finalizing: null,
  };
  stageRecording = recording;
  state.stageRecordingSec = 0;
  updateStatusChrome();
  try {
    const started = await recorder.start();
    if (!isCurrentRecording(recording)) {
      recorder.cancel();
      return;
    }
    if (!started) {
      cancelStageRecording();
      return;
    }
    recording.started = true;
    updateStatusChrome();
    showToast("开始录制舞台实机画面（最长 30 秒，再次点击停止保存）", 2600);
  } catch (err) {
    if (!isCurrentRecording(recording)) return;
    cancelStageRecording();
    showToast(`无法启动录屏：${err instanceof Error ? err.message : String(err)}`, 3600);
  }
}

function renderMcpSettingsPanel(): void {
  const workspaceDir = state.snapshot?.workspaceDir ?? null;
  const snippets = buildMcpSetupSnippets({
    workspaceDir,
    mcpCliPath: state.desktopInfo?.mcpCliPath ?? null,
    platform: state.desktopInfo?.platform ?? "darwin",
  });
  dom.mcpWorkspaceLabel.textContent = workspaceDir
    ? workspaceDir
    : "尚未打开项目（下方示例路径可替换为任意 Press Make 项目文件夹）";
  dom.mcpCliPrerequisite.classList.toggle("hidden", !snippets.requiresCliInstall);
  const launcherStatus = state.desktopInfo?.isPackaged
    ? "桌面打包版需要另行准备 Press Make CLI。"
    : "当前需要准备 Press Make CLI。";
  dom.mcpCliPrerequisite.textContent = snippets.requiresCliInstall
    ? `${launcherStatus}使用 Node.js 22.19+，在 Press Make 源码目录运行 pnpm install 和 pnpm build。请将 pressmake 加入 PATH，或在下方配置中用 node 和 cli/dist/index.js 的绝对路径替换 pressmake。自动试玩需要本机 Chromium，可运行 pnpm --filter @pressmake/playtest exec playwright-core install chromium 安装。`
    : "";
  dom.mcpClaudePre.textContent = snippets.claudeCliCommand;
  dom.mcpCodexPre.textContent = snippets.codexCliCommand;
  dom.mcpJsonPre.textContent = snippets.mcpJson;
}

function renderDiagnosticsSettingsPanel(): void {
  const info = state.desktopInfo;
  const caps = getEffectiveMediaCapabilities();
  const connectedCount = caps.providers.filter((p) => p.connected).length;
  const snap = state.snapshot;
  const rows: Array<[string, string]> = [
    ["Press Make 版本", `v${info?.appVersion ?? "0.1.0"}${info?.isPackaged ? " (打包版)" : " (开发版)"}`],
    ["Electron / Chromium", `${info?.electronVersion ?? "--"} / ${info?.chromiumVersion ?? "--"}`],
    ["Node.js / 系统架构", `${info?.nodeVersion ?? "--"} · ${info?.platform ?? "--"} (${info?.arch ?? "--"})`],
    ["密钥保险箱加密", info?.encryptionAvailable ? "系统钥匙串/DPAPI 已启用" : "未就绪"],
    ["当前对话引擎", state.aiSettings.activeEngine],
    ["已连接服务商", `${connectedCount} 个（已存 Key ${state.configuredProviders.length} 个）`],
    [
      "当前项目状态",
      snap
        ? `${engineDisplayName(snap.project.engineId)} · v${snap.pointers.previewRev ?? 0}（${snap.revisions.length} 版）`
        : "未打开项目",
    ],
  ];
  dom.diagSummaryGrid.replaceChildren();
  for (const [label, value] of rows) {
    const item = document.createElement("div");
    item.className = "diag-kv-item";
    const span = document.createElement("span");
    span.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    item.append(span, strong);
    dom.diagSummaryGrid.appendChild(item);
  }
  dom.btnExportDiagnosticsZip.disabled = state.diagnosticsExportBusy;
}

async function handleExportDiagnosticsZip(): Promise<void> {
  if (state.diagnosticsExportBusy) return;
  if (
    typeof desktop.pickExportDiagnosticsPath !== "function" ||
    typeof desktop.exportDiagnosticsZip !== "function"
  ) {
    showToast("当前桌面桥接暂不支持导出诊断包", 3000);
    return;
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const picked = await desktop.pickExportDiagnosticsPath(`pressmake-diagnostics-${stamp}.zip`);
  if (picked.canceled) return;
  state.diagnosticsExportBusy = true;
  dom.btnExportDiagnosticsZip.disabled = true;
  dom.diagExportStatus.textContent = "正在生成脱敏诊断包…";
  try {
    const res = await desktop.exportDiagnosticsZip({ outZipPath: picked.path });
    dom.diagExportStatus.textContent = `已导出（${res.fileCount} 个文件，${Math.max(1, Math.round(res.zipBytes / 1024))} KB，不含任何密钥或源码）`;
    showToast("脱敏诊断包导出成功", 3200);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    dom.diagExportStatus.textContent = `导出失败：${msg}`;
    showToast(`诊断包导出失败：${msg}`, 4000);
  } finally {
    state.diagnosticsExportBusy = false;
    dom.btnExportDiagnosticsZip.disabled = false;
  }
}

async function writeClipboardText(text: string): Promise<void> {
  if (typeof desktop.copyTextToClipboard === "function") {
    await desktop.copyTextToClipboard(text);
  } else {
    await navigator.clipboard.writeText(text);
  }
}

async function copyTextWithToast(text: string, label: string): Promise<void> {
  try {
    await writeClipboardText(text);
    showToast(`已复制 ${label}`);
  } catch {
    showToast("剪贴板复制失败，请手动选中复制");
  }
}

function setPickMode(active: boolean): void {
  state.pickMode = active;
  dom.pickOverlay.classList.toggle("active", active);
  dom.btnPickMode.classList.toggle("active", active);
  if (!active) {
    dom.pickReticle.classList.remove("visible");
  }
}

function renderSelectedObjectUi(obj: ProjectedStageObject | null): void {
  if (state.selectedObject?.objectId !== obj?.objectId) state.creatorTarget = null;
  state.selectedObject = obj;
  if (!obj) {
    dom.pickReticle.classList.remove("visible");
    dom.selectionChip.classList.remove("visible");
    dom.composerSelectionChip.classList.remove("open");
    return;
  }

  const b = obj.screenBounds;
  if (b && b.w > 0 && b.h > 0) {
    dom.pickReticle.style.left = `${(b.x * 100).toFixed(2)}%`;
    dom.pickReticle.style.top = `${(b.y * 100).toFixed(2)}%`;
    dom.pickReticle.style.width = `${(b.w * 100).toFixed(2)}%`;
    dom.pickReticle.style.height = `${(b.h * 100).toFixed(2)}%`;
    dom.pickReticle.classList.add("visible");
  } else {
    dom.pickReticle.classList.remove("visible");
  }

  dom.selectionChipText.textContent = `已选中：${obj.label} (${obj.objectId})`;
  dom.selectionChip.classList.add("visible");

  dom.composerSelectionLabel.textContent = `舞台选中：${obj.label}`;
  dom.composerSelectionChip.classList.add("open");
}

function clearSelectionUi(): void {
  setPickMode(false);
  renderSelectedObjectUi(null);
  if (stage.getBridgeMode() === "connected") {
    void stage.bridge.select(null);
  }
}

async function handlePickAtNormalized(normX: number, normY: number): Promise<ProjectedStageObject | null> {
  if (stage.getBridgeMode() !== "connected") return null;
  const preview = stage.getCurrentPreview();
  const hit = await stage.bridge.pick(normX, normY);
  if (stage.getCurrentPreview() !== preview) return null;
  renderSelectedObjectUi(hit);
  if (hit) {
    setPickMode(false);
  } else {
    showToast("该位置未命中可选对象，试试点击游戏里的角色或道具");
  }
  return hit;
}

function focusCreatorTarget(target: HTMLElement): void {
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ behavior: reducedMotion ? "instant" : "smooth", block: "nearest" });
}

function jumpToSelectedObject(tab: "tuning" | "assets"): void {
  const object = state.selectedObject;
  if (!object) return;
  const snap = state.snapshot;
  if (tab === "tuning") {
    state.creatorTarget = { tab, keys: getSelectedObjectTuningKeys(object, snap?.config?.specs ?? []) };
    setActiveTab(tab);
    renderTuningPanel();
    focusCreatorTarget(dom.fullTuneList.querySelector<HTMLElement>(".creator-target-focus") ?? dom.fullTuneList);
  } else {
    const slots = (snap?.assetsManifest?.slots ?? []).filter((slot) => isVisualSlotKind(slot.kind));
    state.creatorTarget = { tab, slotId: getSelectedObjectAssetSlot(object, slots) };
    state.assetsCategory = "visual";
    setActiveTab(tab);
    renderAssetsPanel();
    focusCreatorTarget(dom.assetSlotGrid.querySelector<HTMLElement>(".creator-target-focus") ?? dom.assetSlotGrid);
  }
}

function setComposerMode(mode: "execute" | "plan"): void {
  state.composerMode = mode;
  dom.btnModeExecute.classList.toggle("active", mode === "execute");
  dom.btnModePlan.classList.toggle("active", mode === "plan");
  dom.composerPlanBanner.classList.toggle("hidden", mode !== "plan");
  dom.composerInput.placeholder =
    mode === "plan"
      ? "规划模式：说出你想加的玩法或改法，AI 会先出方案并向你确认，不会直接改动当前游戏…"
      : "说说你想怎么改游戏，例如「让角色跑更快、加一个双段跳」…（支持贴图或点选右侧画面元素）";
}

function showPlanConnectionPrompt(): void {
  addNote("agent", "请先在 Agent 设置中连接一个对话引擎，再使用规划模式。", {
    actionLabel: "打开 AI 设置",
    onAction: () => void openAiSettingsModal("agent"),
  });
}

async function showStalePlan(
  prompt: string,
  projectSessionId: string,
  opts?: { selectedObject?: StableObjectRef },
): Promise<void> {
  if (state.snapshot?.projectSessionId !== projectSessionId) return;
  const latest = await refreshSnapshot(projectSessionId);
  if (latest?.projectSessionId !== projectSessionId) return;
  addNote("agent", "该方案已过期。请基于当前版本重新规划。", {
    actionLabel: "基于最新版重新规划",
    onAction: () => {
      if (state.snapshot?.projectSessionId !== projectSessionId) return;
      setComposerMode("plan");
      void refreshSnapshot(projectSessionId).then((fresh) => {
        if (fresh?.projectSessionId === projectSessionId) {
          void runAiPlanTurn(prompt, opts?.selectedObject ? { selectedObject: opts.selectedObject } : undefined);
        }
      });
    },
  });
}

async function showStaleFailureCandidate(projectSessionId: string, baseline: FailedCandidateBaseline | undefined): Promise<void> {
  if (state.snapshot?.projectSessionId !== projectSessionId) return;
  if (baseline) state.staleFailureAttemptIds.add(baseline.attemptId);
  await refreshSnapshot(projectSessionId);
  if (state.snapshot?.projectSessionId !== projectSessionId) return;
  addNote("agent", "无法载入旧候选。原诊断仍可查看，请在诊断卡片上选择「基于当前版本重新修改」。");
}

function renderComposerAttachments(): void {
  dom.composerAttachmentsRow.innerHTML = "";
  const items = state.composerAttachments;
  dom.composerAttachmentsRow.classList.toggle("hidden", items.length === 0);
  for (const att of items) {
    const chip = document.createElement("div");
    chip.className = "composer-att-chip";

    const img = document.createElement("img");
    img.className = "composer-att-thumb";
    img.src = att.dataUrl;
    img.alt = att.name ?? "参考图";
    img.title = `${att.name ?? "参考图"}（点击放大）`;
    img.addEventListener("click", () => {
      openAssetLightbox(att.name ?? "参考图", att.mediaType, att.dataUrl);
    });

    const name = document.createElement("span");
    name.className = "composer-att-name";
    name.textContent = att.name ?? "参考图";
    name.title = att.name ?? "参考图";

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "composer-att-remove";
    rm.title = "移除此参考图";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      state.composerAttachments = state.composerAttachments.filter((item) => item.id !== att.id);
      renderComposerAttachments();
    });

    chip.append(img, name, rm);
    dom.composerAttachmentsRow.appendChild(chip);
  }
}

async function downscaleImageFileToAttachment(file: File): Promise<UserPromptImageAttachment> {
  const rawType = file.type.toLowerCase();
  const mediaType: UserPromptImageAttachment["mediaType"] =
    rawType === "image/png" || rawType === "image/jpeg" || rawType === "image/webp"
      ? rawType
      : "image/png";

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片文件失败"));
    reader.readAsDataURL(file);
  });

  const maxLongEdge = 1400;
  const finalDataUrl = await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const longEdge = Math.max(w, h);
      if (w <= 0 || h <= 0 || (longEdge <= maxLongEdge && rawDataUrl.length <= 2 * 1024 * 1024)) {
        resolve(rawDataUrl);
        return;
      }
      const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
      const targetW = Math.max(1, Math.round(w * scale));
      const targetH = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement("canvas");
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(rawDataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, targetW, targetH);
      try {
        const encoded =
          mediaType === "image/jpeg"
            ? canvas.toDataURL("image/jpeg", 0.88)
            : mediaType === "image/webp"
              ? canvas.toDataURL("image/webp", 0.88)
              : canvas.toDataURL("image/png");
        resolve(encoded.startsWith(`data:${mediaType};base64,`) ? encoded : rawDataUrl);
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });

  const outMimeMatch = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(finalDataUrl);
  const finalMediaType = (outMimeMatch?.[1]?.toLowerCase() ?? mediaType) as UserPromptImageAttachment["mediaType"];
  return {
    id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: (file.name || `reference.${finalMediaType.split("/")[1]}`).slice(0, 160),
    mediaType: finalMediaType,
    dataUrl: finalDataUrl,
  };
}

async function addComposerImageFiles(files: readonly File[]): Promise<void> {
  let added = 0;
  for (const file of files) {
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(file.type.toLowerCase() as UserPromptImageAttachment["mediaType"])) {
      showToast(`跳过不支持的格式：${file.name || file.type}（仅支持 PNG / JPEG / WebP）`);
      continue;
    }
    if (state.composerAttachments.length >= MAX_COMPOSER_ATTACHMENTS) {
      showToast(`最多附带 ${MAX_COMPOSER_ATTACHMENTS} 张参考图`);
      break;
    }
    try {
      const att = await downscaleImageFileToAttachment(file);
      const res = appendComposerAttachment(state.composerAttachments, att);
      if (!res.ok) {
        showToast(res.reason);
        continue;
      }
      state.composerAttachments = res.next;
      added++;
    } catch (err) {
      showToast(`添加图片失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (added > 0) {
    renderComposerAttachments();
    showToast(`已添加 ${added} 张参考图`);
  }
}

async function handleCompactChatSession(): Promise<void> {
  if (typeof desktop.compactChatSession !== "function") {
    showToast("当前宿主暂不支持一键压缩上下文");
    return;
  }
  await mutateChatSession("压缩上下文", async (snap, isCurrent) => {
    const res = await desktop.compactChatSession({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    if (!isCurrent()) return;
    if (!res.ok || res.afterEntries >= res.beforeEntries) {
      showToast(res.summary);
      return;
    }
    const tokenInfo =
      res.estimatedTokensBefore !== undefined && res.estimatedTokensAfter !== undefined
        ? ` · 约 ${formatCompactTokens(res.estimatedTokensBefore)} → ${formatCompactTokens(res.estimatedTokensAfter)} tokens`
        : "";
    addNote("divider", `上下文已压缩（${res.beforeEntries} → ${res.afterEntries} 条${tokenInfo}）`, {
      ...(res.summary ? { subtext: res.summary } : {}),
    });
    showToast(`对话上下文已压缩（${res.beforeEntries} → ${res.afterEntries} 条）`);
  });
}

async function handleResetChatSession(): Promise<void> {
  if (typeof desktop.resetChatSession !== "function") {
    showToast("当前宿主暂不支持开启新对话");
    return;
  }
  await mutateChatSession("新开对话", async (snap, isCurrent) => {
    const res = await desktop.resetChatSession({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    });
    if (!isCurrent()) return;
    if (!res.ok) throw new Error("宿主未能开启新对话");
    state.restoredChatHistory = [];
    state.restoredChatHistorySeq++;
    state.streamNotes = [];
    state.expandedTimelineNoteIds.clear();
    addNote("divider", "已开启新对话，当前游戏版本已保留");
    showToast("已开启新对话");
  });
}

async function mutateChatSession(
  label: string,
  run: (snap: StudioProjectSnapshot, isCurrent: () => boolean) => Promise<void>,
): Promise<void> {
  const snap = state.snapshot;
  if (!snap || state.projectSwitching || isAnyWriteRunning()) return;
  const token = makeTurnToken("chat");
  const isCurrent = () => state.activeTurnToken === token && isCurrentWorkspaceRevision(snap);
  state.isMutatingTurn = true;
  state.activeTurnToken = token;
  state.activeTurnPhase = label;
  updateStatusChrome();
  try {
    await run(snap, isCurrent);
  } catch (err) {
    if (isCurrent()) showToast(`${label}失败：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    if (state.activeTurnToken === token) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnPhase = null;
      updateStatusChrome();
      renderStream();
    }
  }
}

function finalizeRunningTimelineSteps(finalStatus: "done" | "error"): void {
  const now = Date.now();
  for (const step of state.liveTimeline) {
    if (step.status === "running") {
      step.status = finalStatus;
      if (step.durationMs === undefined) {
        step.durationMs = Math.max(0, now - step.startedAtMs);
      }
    }
  }
}

function captureTimelineSnapshot(status: "done" | "error" | "cancelled"): {
  timeline?: TurnTimelineStep[];
  timelineDurationSec?: number;
  timelineStatus?: "done" | "error" | "cancelled";
} {
  if (state.liveTimeline.length === 0) return {};
  finalizeRunningTimelineSteps(status === "error" ? "error" : "done");
  const elapsedSec = state.activeTurnStartedAtMs
    ? Math.max(0, Math.floor((Date.now() - state.activeTurnStartedAtMs) / 1000))
    : 0;
  return {
    timeline: state.liveTimeline.map((s) => ({ ...s })),
    timelineDurationSec: elapsedSec,
    timelineStatus: status,
  };
}

function beginTurnTimeline(initialLabel: string): void {
  const now = Date.now();
  state.activeTurnStartedAtMs = now;
  state.liveStreamText = "";
  state.liveThinkingChars = 0;
  state.liveStreamSteps = [initialLabel];
  state.liveTimelineExpanded = true;
  state.liveTimeline = [
    {
      id: `step-${now}-0`,
      kind: "phase",
      label: initialLabel,
      status: "running",
      startedAtMs: now,
    },
  ];
  if (state.liveProgressTimerId !== null) window.clearInterval(state.liveProgressTimerId);
  state.liveProgressTimerId = window.setInterval(() => {
    if (state.isMutatingTurn) renderLiveStream("timeline");
  }, 1000);
}

function getTurnReadyProject(): StudioProjectSnapshot | null {
  const snap = state.snapshot;
  if (!snap) {
    showToast("请先打开或创建一个项目。");
  } else if (state.projectSwitching || isAnyWriteRunning() || snap.busyByOtherProcess || snap.activeTurn) {
    showToast("项目正在处理其他任务，请稍候再发送。");
  } else if (stage.getAbState()?.active) {
    showToast("退出版本对比后即可继续修改游戏。");
  } else if (isSyncPendingSnapshot(snap)) {
    showToast("工作区正在等待同步，请在同步完成后再发送。");
  } else if (snap.needsRepair) {
    showToast("项目需要修复，请在恢复后再发送。");
  } else if (snap.pointers.previewRev === null && snap.project.skeletonId !== "blank") {
    showToast("请等待初始版本 v1 准备完成后再发送。");
  } else {
    return snap;
  }
  return null;
}

let pendingComposerTurn: { turnToken: string; onStarted: () => void } | null = null;

function settleComposerTurnStart(turnToken: string, started: boolean): void {
  if (pendingComposerTurn?.turnToken !== turnToken) return;
  const { onStarted } = pendingComposerTurn;
  pendingComposerTurn = null;
  if (started) onStarted();
}

async function runAiPlanTurn(
  prompt: string,
  opts?: {
    selectedObject?: StableObjectRef;
    userAttachments?: UserPromptImageAttachment[];
    questionnaireAnswers?: Record<string, string | string[]>;
    questionnaireQuestions?: Record<string, string>;
    onStarted?: () => void;
  },
): Promise<boolean> {
  const snap = getTurnReadyProject();
  if (!snap) return false;
  if (!isAiReady()) {
    showPlanConnectionPrompt();
    return false;
  }
  if (typeof desktop.submitPlanTurn !== "function") {
    showToast("当前宿主暂不支持 AI 规划。");
    return false;
  }

  const turnToken = makeTurnToken("plan");
  const origSessionId = snap.projectSessionId;
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnCancelledLocally = false;
  state.activeTurnPhase = "只读规划中";
  beginTurnTimeline("阅读项目结构并制定方案（只读模式）");
  updateStatusChrome();
  renderStream();

  try {
    const screenshot =
      hasUsableStageBox() && Boolean(stage.getCurrentPreview())
        ? await captureStageFreezeUrl().catch(() => null)
        : null;
    if (
      state.activeTurnCancelledLocally ||
      state.activeTurnToken !== turnToken ||
      state.snapshot?.projectSessionId !== origSessionId
    ) {
      addNote("agent", "已取消本轮规划。", captureTimelineSnapshot("cancelled"));
      return false;
    }
    if (!isCurrentWorkspaceRevision(snap) || isSyncPendingSnapshot(state.snapshot) || !isAiReady()) {
      showToast("项目或 AI 连接状态已变更，请重试。");
      return false;
    }
    if (opts?.onStarted) pendingComposerTurn = { turnToken, onStarted: opts.onStarted };
    const res = await desktop.submitPlanTurn({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      prompt,
      expectedRevision: snap.pointers.previewRev ?? 0,
      expectedCasVersion: snap.pointers.casVersion,
      ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
      ...(screenshot ? { stageScreenshotDataUrl: screenshot } : {}),
      ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
      ...(opts?.questionnaireAnswers ? { questionnaireAnswers: opts.questionnaireAnswers } : {}),
      ...(opts?.questionnaireQuestions ? { questionnaireQuestions: opts.questionnaireQuestions } : {}),
      turnToken,
    });
    if (state.snapshot?.projectSessionId !== origSessionId) return false;
    if (res.ok) settleComposerTurnStart(turnToken, true);

    if (res.cancelled) {
      addNote("agent", "已取消本轮规划。", captureTimelineSnapshot("cancelled"));
      return false;
    }
    if (!res.ok) {
      const diag = classifyAiRequestError(res.errorMessage ?? "未知错误", getCurrentAiErrorContext());
      addNote("agent", diag.titleZh, {
        ...captureTimelineSnapshot("error"),
        aiErrorDiagnosis: diag,
        retryAction: () => void runAiPlanTurn(prompt, opts),
      });
      return false;
    }
    const settledTimeline = captureTimelineSnapshot("done");
    const usageNote = res.usage
      ? `规划消耗 ${formatCompactTokens(res.usage.inputTokens + res.usage.outputTokens)} tokens${res.usage.cachedInputTokens ? `（缓存命中 ${formatCompactTokens(res.usage.cachedInputTokens)}）` : ""}`
      : undefined;
    if (res.questionnaire) {
      addNote("agent", res.finalText || "开始动手前，先确认下面几个细节：", {
        ...settledTimeline,
        ...(usageNote ? { subtext: usageNote } : {}),
        questionnaire: res.questionnaire,
        planPrompt: prompt,
        ...(opts?.selectedObject ? { planSelectedObject: opts.selectedObject } : {}),
        ...(opts?.userAttachments?.length ? { planUserAttachments: opts.userAttachments } : {}),
      });
    } else if (res.plan) {
      addNote("agent", res.finalText || `已生成执行方案「${res.plan.title}」，确认无误后点击下方按钮开始修改：`, {
        ...settledTimeline,
        ...(usageNote ? { subtext: usageNote } : {}),
        plan: res.plan,
        planPrompt: prompt,
        ...(opts?.selectedObject ? { planSelectedObject: opts.selectedObject } : {}),
        ...(opts?.userAttachments?.length ? { planUserAttachments: opts.userAttachments } : {}),
      });
    } else {
      addNote("agent", res.finalText || "规划完成（未提出修改步骤）。", {
        ...settledTimeline,
        ...(usageNote ? { subtext: usageNote } : {}),
        actionLabel: "切回执行模式并直接改游",
        onAction: () => {
          setComposerMode("execute");
          void runAiAgentTurn(prompt, {
            ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
            ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
          });
        },
      });
    }
    return true;
  } catch (err) {
    if (state.snapshot?.projectSessionId !== origSessionId) return false;
    const msg = err instanceof Error ? err.message : String(err);
    if (state.activeTurnCancelledLocally || (err instanceof Error && err.name === "AbortError")) {
      addNote("agent", "已取消本轮规划。", captureTimelineSnapshot("cancelled"));
    } else if (msg.includes("PLAN_STALE")) {
      await showStalePlan(prompt, origSessionId, opts);
    } else {
      const diag = classifyAiRequestError(msg, getCurrentAiErrorContext());
      addNote("agent", diag.titleZh, {
        ...captureTimelineSnapshot("error"),
        aiErrorDiagnosis: diag,
        retryAction: () => void runAiPlanTurn(prompt, opts),
      });
    }
    return false;
  } finally {
    settleComposerTurnStart(turnToken, false);
    if (state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnStartedAtMs = null;
      if (state.liveProgressTimerId !== null) {
        window.clearInterval(state.liveProgressTimerId);
        state.liveProgressTimerId = null;
      }
      state.activeTurnCancelledLocally = false;
      state.activeTurnPhase = null;
      state.liveStreamText = "";
      state.liveThinkingChars = 0;
      state.liveStreamSteps = [];
      state.liveTimeline = [];
    }
    updateStatusChrome();
    renderStream();
  }
}

async function runAiAgentTurn(
  prompt: string,
  opts?: {
    selectedObject?: StableObjectRef;
    userAttachments?: UserPromptImageAttachment[];
    resumeFromCandidateSourceRev?: string;
    resumeCandidateBaseline?: FailedCandidateBaseline;
    originalIntent?: string;
    resumeFailureContext?: {
      stage?: "validation" | "build" | "playtest";
      summary: string;
      details: string[];
      screenshotDataUrls?: string[];
    };
    authorizedRuleChangeIds?: string[];
    approvedPlanId?: string;
    onStarted?: () => void;
  },
): Promise<void> {
  const snap = getTurnReadyProject();
  if (!snap) return;
  if (!isAiReady()) {
    showToast("请先连接 AI 引擎。");
    void openAiSettingsModal();
    return;
  }
  if (typeof desktop.submitAgentTurn !== "function") {
    showToast("当前宿主暂不支持 AI 修改。");
    return;
  }

  const turnToken = makeTurnToken("ai");
  const origSessionId = snap.projectSessionId;
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnCancelledLocally = false;
  state.activeTurnPhase = opts?.resumeFromCandidateSourceRev ? "定向续修候选版本" : "思考与修改代码";
  beginTurnTimeline(
    opts?.resumeFromCandidateSourceRev ? "载入失败候选快照并准备定向修复" : "准备隔离候选环境",
  );
  updateStatusChrome();
  renderTuningPanel();
  renderAssetsPanel();
  renderStream();

  try {
    // Capture current stage screenshot so multimodal models & Codex can visually inspect the game!
    const screenshot =
      hasUsableStageBox() && Boolean(stage.getCurrentPreview())
        ? await captureStageFreezeUrl().catch(() => null)
        : null;
    // If the user clicked Cancel or switched projects while capturing screenshot, abort BEFORE submitting!
    if (
      state.activeTurnCancelledLocally ||
      state.activeTurnToken !== turnToken ||
      state.snapshot?.projectSessionId !== origSessionId
    ) {
      addNote("agent", "已取消本轮 AI 修改，当前可玩版本与参数草稿均已保留。", captureTimelineSnapshot("cancelled"));
      return;
    }
    if (!isCurrentWorkspaceRevision(snap) || isSyncPendingSnapshot(state.snapshot) || !isAiReady()) {
      showToast("项目或 AI 连接状态已变更，请重试。");
      return;
    }
    if (opts?.onStarted) pendingComposerTurn = { turnToken, onStarted: opts.onStarted };
    const res = await desktop.submitAgentTurn({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      prompt,
      expectedRevision: snap.pointers.previewRev ?? 0,
      expectedCasVersion: snap.pointers.casVersion,
      ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
      ...(screenshot ? { stageScreenshotDataUrl: screenshot } : {}),
      ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
      ...(opts?.resumeFromCandidateSourceRev
        ? { resumeFromCandidateSourceRev: opts.resumeFromCandidateSourceRev }
        : {}),
      ...(opts?.resumeCandidateBaseline ? { resumeCandidateBaseline: opts.resumeCandidateBaseline } : {}),
      ...(opts?.resumeFailureContext ? { resumeFailureContext: opts.resumeFailureContext } : {}),
      ...(opts?.authorizedRuleChangeIds ? { authorizedRuleChangeIds: opts.authorizedRuleChangeIds } : {}),
      ...(opts?.approvedPlanId ? { approvedPlanId: opts.approvedPlanId } : {}),
      maxAiRepairRounds: 2,
      turnToken,
    });

    if (state.snapshot?.projectSessionId !== origSessionId) {
      return;
    }
    if (res.committed) settleComposerTurnStart(turnToken, true);
    if (res.errorCode === "PLAN_STALE") {
      await showStalePlan(prompt, origSessionId, opts);
      return;
    }
    if (res.errorCode === "STALE_FAILURE_CANDIDATE") {
      await showStaleFailureCandidate(origSessionId, opts?.resumeCandidateBaseline);
      return;
    }
    if (res.workspaceConflict) return;
    const latest = await refreshSnapshot(origSessionId);
    if (state.snapshot?.projectSessionId !== origSessionId || state.projectSwitching) return;
    renderTuningPanel();
    renderAssetsPanel();
    renderVersionPopover();

    if (res.committed && res.revision) {
      const revision = res.revision.revision;
      if (!latest || latest.pointers.previewRev !== revision) return;
      const settledTimeline = captureTimelineSnapshot("done");
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latest)) {
        addNote("agent", `v${revision} 已保存，工作区等待同步。当前试玩与滑条草稿已保留。`, {
          ...settledTimeline,
          actionLabel: "重新打开并恢复同步",
          onAction: () => { if (isCurrentWorkspaceRevision(latest)) void openProjectByPath(latest.workspaceDir); },
        });
        return;
      }

      const draft = getDirtyPatch();
      const unapplied = syncDraftFromSnapshot(draft);
      state.aiRevisionDraft = { revision, unapplied };
      state.diffCompareFromRev = null;
      state.diffCompareToRev = null;
      const playing = state.activeTab === "game" && stage.getLastProjection()?.phase === "playing";
      state.aiPreviewPending = true;
      const draftNotices: string[] = [];
      if (state.dirtyKeys.size) draftNotices.push("已保留滑条草稿。试玩新版时会继续使用这些值。");
      const incompatible = Object.entries(unapplied);
      if (incompatible.length) {
        const values = incompatible.map(([key, value]) => {
          const spec = snap.config?.specs.find((item) => item.key === key);
          return `${spec?.label ?? key} ${formatSpecValue(value, spec?.type === "number" ? spec.unit : undefined)}`;
        });
        draftNotices.push(`新版无法应用这部分草稿。撤回本次修改可恢复：${values.join("、")}。`);
      }
      const repairNote =
        res.repairAttempts && res.repairAttempts > 0
          ? `（自动修复 ${res.repairAttempts} 次后通过试玩检查）`
          : "";
      const cacheNote = res.usage?.cachedInputTokens
        ? `（缓存命中 ${formatCompactTokens(res.usage.cachedInputTokens)}）`
        : "";
      const usageNote = res.usage
        ? `消耗 ${formatCompactTokens(res.usage.inputTokens + res.usage.outputTokens)} tokens${cacheNote}${res.usage.costUsd > 0 ? ` · $${res.usage.costUsd.toFixed(4)}` : ""}`
        : undefined;
      const details = [playing ? `v${revision} 已可试玩，当前这局正在继续。` : "", ...draftNotices, usageNote]
        .filter(Boolean).join(" ");
      addNote(
        "agent",
        `${res.assistantMessage || res.revision.summary}${repairNote}`,
        {
          ...settledTimeline,
          aiRevision: revision,
          ...(details ? { subtext: details } : {}),
          ...(res.generatedImages?.length ? { images: res.generatedImages } : {}),
        },
      );
      if (!playing) {
        const preview = await mountPreviewRevision({ projectSessionId: origSessionId, revision, captureFreeze: true }).catch((err: unknown) => {
          if (isCurrentWorkspaceRevision(latest)) {
            showToast(`v${revision} 已保存。预览启动失败：${err instanceof Error ? err.message : String(err)}`);
          }
          return null;
        });
        if (preview) showToast(`已更新至 v${revision}`);
      }
    } else if (res.errorCode === "LOCKED_RULE_VIOLATION" && res.violatedRuleIds?.length) {
      const settledTimeline = captureTimelineSnapshot("error");
      const ruleNames = res.violatedRuleIds
        .map((id) => state.snapshot?.constraints?.lockedRules.find((r) => r.id === id)?.statement ?? id)
        .join("；");
      addNote("agent", `本次改动触及了你钉选的创作护栏：${ruleNames}`, {
        ...settledTimeline,
        subtext: "你可以确认解锁该护栏并重试，或保持护栏不变。",
        actionLabel: "解锁护栏并重试",
        onAction: () => {
          void runAiAgentTurn(prompt, {
            ...opts,
            authorizedRuleChangeIds: res.violatedRuleIds!,
          });
        },
      });
    } else if (res.errorCode === "CANCELLED" || res.errorCode === "TURN_CANCELLED") {
      addNote("agent", "已取消本轮 AI 修改，当前可玩版本与参数草稿均已保留。", captureTimelineSnapshot("cancelled"));
    } else {
      const settledTimeline = captureTimelineSnapshot("error");
      const errText = res.errorMessage ?? "未知错误";
      const inferredStage: "validation" | "build" | "playtest" | null = res.failedDiagnosis
        ? res.failedDiagnosis.stage
        : res.errorCode === "PLAYTEST_FAILED" || /playtest|assertion/i.test(errText)
          ? "playtest"
          : res.errorCode === "BUILD_FAILED" || /build|compile|tsc|esbuild/i.test(errText)
            ? "build"
            : res.errorCode === "VALIDATION_FAILED" || /validation|manifest|schema/i.test(errText)
              ? "validation"
              : null;

      const diagnosis: FailedPlaytestDiagnosis | undefined =
        res.failedDiagnosis ??
        (inferredStage
          ? {
              stage: inferredStage,
              headlineZh:
                inferredStage === "build"
                  ? "候选代码构建编译失败"
                  : inferredStage === "validation"
                    ? "候选代码静态校验未通过"
                    : "自动试玩验收未通过",
              summaryZh: `${errText}。当前可玩版本已安全保留。`,
              itemsZh: [errText],
              rawReasons: [errText],
              failedAssertions: [],
              consoleErrors: [],
              pageErrors: [],
              frames: [],
            }
          : undefined);

      if (diagnosis) {
        addNote("agent", "本轮候选未通过验收，当前可玩版本已安全保留：", {
          ...settledTimeline,
          failedDiagnosis: diagnosis,
          failedIntent: opts?.originalIntent ?? prompt,
          ...(opts?.selectedObject ? { planSelectedObject: opts.selectedObject } : {}),
        });
      } else {
        const aiDiag = classifyAiRequestError(errText, getCurrentAiErrorContext());
        addNote("agent", aiDiag.titleZh, {
          ...settledTimeline,
          aiErrorDiagnosis: aiDiag,
          retryAction: () => void runAiAgentTurn(prompt, opts),
        });
      }
    }
  } catch (err) {
    if (state.snapshot?.projectSessionId !== origSessionId) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("PLAN_STALE")) {
      await showStalePlan(prompt, origSessionId, opts);
    } else if (msg.includes("STALE_FAILURE_CANDIDATE")) {
      await showStaleFailureCandidate(origSessionId, opts?.resumeCandidateBaseline);
    } else {
      const aiDiag = classifyAiRequestError(msg, getCurrentAiErrorContext());
      addNote("agent", aiDiag.titleZh, {
        ...captureTimelineSnapshot("error"),
        aiErrorDiagnosis: aiDiag,
        retryAction: () => void runAiAgentTurn(prompt, opts),
      });
    }
  } finally {
    settleComposerTurnStart(turnToken, false);
    if (state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnStartedAtMs = null;
      if (state.liveProgressTimerId !== null) {
        window.clearInterval(state.liveProgressTimerId);
        state.liveProgressTimerId = null;
      }
      state.activeTurnCancelledLocally = false;
      state.activeTurnPhase = null;
      state.liveStreamText = "";
      state.liveThinkingChars = 0;
      state.liveStreamSteps = [];
      state.liveTimeline = [];
    }
    updateStatusChrome();
    renderTuningPanel();
    renderAssetsPanel();
    renderStream();
  }
}

async function handleGenerateAssetForSlot(slotId: string, draft: SlotImageDraft, action: "preview" | "adopt"): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.pointers.previewRev === null || isAnyWriteRunning() || state.projectSwitching ||
      snap.needsRepair || isSyncPendingSnapshot(snap) || stage.getAbState()?.active) return;
  const candidate = draft.candidate;
  const caps = getEffectiveMediaCapabilities();
  const prompt = draft.prompt.trim();
  if (action === "adopt") {
    if (!candidate || candidate.casVersion !== snap.pointers.casVersion) return;
  } else {
    if (!caps.imageAvailable) {
      void openAiSettingsModal("providers", undefined, { providerFilter: "image" });
      return;
    }
    if (!prompt) {
      showToast("请先输入贴图描述");
      return;
    }
  }

  const overrideRef = decodeMediaModelRef(draft.model);
  const model = resolveEffectiveImageModel(caps, draft.model);
  const turnToken = makeTurnToken("gen-img");
  const isCurrent = () => state.activeTurnToken === turnToken &&
    state.snapshot?.projectSessionId === snap.projectSessionId && !state.projectSwitching;
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnCancelledLocally = false;
  state.activeTurnPhase = action === "adopt" ? "验证并采用贴图" : "生成候选贴图";
  beginTurnTimeline(action === "adopt" ? "验证候选贴图" : (model ? `使用 ${model.displayName} 生成候选贴图` : "生成候选贴图"));
  updateStatusChrome();
  renderAssetsPanel();
  renderStream();

  try {
    const res = await desktop.generateAndAdoptAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      slotId,
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken,
      ...(action === "adopt" && candidate ? { previewCandidateId: candidate.id } : {
        prompt,
        ...(overrideRef ? { providerId: overrideRef.providerId, modelId: overrideRef.modelId } : {}),
        useCurrentSlotAsReference: draft.useReference,
        idempotencyKey: turnToken,
        previewOnly: true as const,
      }),
    });
    if (!isCurrent()) return;
    const latest = await refreshSnapshot(snap.projectSessionId);
    if (!isCurrent()) return;
    if (action === "preview" && res.previewDataUrl && res.candidateId &&
        latest?.pointers.casVersion === snap.pointers.casVersion && !state.activeTurnCancelledLocally) {
      draft.candidate = { id: res.candidateId, dataUrl: res.previewDataUrl, casVersion: snap.pointers.casVersion };
    } else if (action === "adopt" && res.committed && res.revision) {
      if (res.workspaceSyncPending || isSyncPendingSnapshot(latest)) {
        showToast("贴图版本已保存，重新打开项目可恢复工作区同步。");
      } else if (latest?.pointers.previewRev === res.revision.revision) {
        renderVersionPopover();
        state.openAssetGenSlotId = null;
        syncDraftFromSnapshot(getDirtyPatch());
        setActiveTab("game");
        await mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: res.revision.revision, captureFreeze: true });
        if (isCurrent()) showToast(`已采用贴图（v${res.revision.revision}）`);
      }
    } else if (!state.activeTurnCancelledLocally && !res.workspaceConflict) {
      showToast(res.errorMessage ?? "未能完成贴图操作，请确认当前版本后重试。");
    }
  } catch (err) {
    if (isCurrent() && !state.activeTurnCancelledLocally) {
      showToast(`贴图操作失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  } finally {
    if (state.activeTurnToken === turnToken) {
      state.isMutatingTurn = false;
      state.activeTurnToken = null;
      state.activeTurnStartedAtMs = null;
      state.activeTurnCancelledLocally = false;
      if (state.liveProgressTimerId !== null) {
        window.clearInterval(state.liveProgressTimerId);
        state.liveProgressTimerId = null;
      }
      state.activeTurnPhase = null;
      state.liveStreamSteps = [];
      state.liveTimeline = [];
      updateStatusChrome();
      renderAssetsPanel();
      renderStream();
    }
  }
}

async function handleAdoptInlineGeneratedImage(
  slotId: string,
  img: GeneratedTurnImage,
): Promise<void> {
  const snap = state.snapshot;
  if (!snap || snap.pointers.previewRev === null || isAnyWriteRunning()) return;
  const turnToken = makeTurnToken("adopt-inline");
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnPhase = "采纳生成的贴图";
  updateStatusChrome();
  try {
    const res = await desktop.adoptInlineGeneratedImage({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      slotId,
      dataBase64: img.dataBase64,
      ...(img.prompt ? { prompt: img.prompt } : {}),
      expectedRevision: snap.pointers.previewRev,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken,
    });
    await refreshSnapshot();
    syncDraftFromSnapshot();
    renderAssetsPanel();
    renderVersionPopover();
    if (res.committed && res.revision) {
      setActiveTab("game");
      await mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      showToast(`已将生成贴图采纳到槽位 ${slotId}（v${res.revision.revision}）`);
    } else {
      showToast(`贴图采纳失败：${res.errorMessage ?? "尺寸或校验未通过"}`);
    }
  } catch (err) {
    showToast(`贴图采纳失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.isMutatingTurn = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    renderStream();
  }
}

async function handleUpdateLockedRules(
  lockedRules: LockedRule[],
  customInstructions?: string,
): Promise<void> {
  const snap = state.snapshot;
  if (!snap?.constraints || state.projectSwitching || isAnyWriteRunning() || isSyncPendingSnapshot(snap) ||
      (snap.pointers.previewRev === null && customInstructions === undefined)) return;
  const turnToken = makeTurnToken("rules");
  state.isMutatingTurn = true;
  state.activeTurnToken = turnToken;
  state.activeTurnPhase =
    customInstructions !== undefined ? "保存项目级 AI 指令" : "更新创作护栏";
  updateStatusChrome();
  renderTuningPanel();
  try {
    const res = await desktop.updateLockedRules({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      lockedRules,
      ...(customInstructions !== undefined ? { customInstructions } : {}),
      expectedRevision: snap.pointers.previewRev ?? 0,
      expectedCasVersion: snap.pointers.casVersion,
      turnToken,
    });
    await refreshSnapshot(snap.projectSessionId);
    renderTuningPanel();
    renderVersionPopover();
    if (res.workspaceSyncPending) {
      showToast("已保存项目设置，重新打开项目可恢复本地工作区同步。", 4200);
    } else if (res.committed) {
      showToast(
        customInstructions !== undefined
          ? "已保存项目级 AI 指令"
          : `已更新创作护栏（当前共 ${lockedRules.length} 条）`,
      );
    } else {
      showToast(`更新护栏失败：${res.errorMessage ?? "未知错误"}`);
    }
  } catch (err) {
    showToast(`更新护栏失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.isMutatingTurn = false;
    state.activeTurnToken = null;
    state.activeTurnPhase = null;
    updateStatusChrome();
    renderTuningPanel();
  }
}

async function refreshAiConfiguration(): Promise<void> {
  const [settings, presets, configured] = await Promise.all([
    desktop.getAiSettings().catch(() => ({ ...DEFAULT_AI_SETTINGS })),
    desktop.getByokPresets().catch(() => [] as ByokPresetDefinition[]),
    desktop.listConfiguredProviders().catch(() => [] as string[]),
  ]);
  state.aiSettings = settings;
  state.byokPresets = presets;
  state.configuredProviders = configured;
  await refreshMediaCapabilities();
  updateAiFooterChrome();
  if (
    settings.activeEngine === "pi-byok" &&
    configured.includes(settings.byok.providerId) &&
    !state.byokModelsByPreset.has(settings.byok.presetId)
  ) {
    void loadByokModelsForPreset(settings.byok.presetId, { silent: true });
  }
}

function updateSettingsFooterButton(): void {
  const tab = state.aiModalTab;
  if (tab === "godot-4") {
    dom.btnAiCancel.classList.remove("hidden");
    dom.btnAiSaveApply.textContent = "保存 Godot 路径";
    dom.aiModalFootHint.textContent = "仅保存本机 Godot 4 路径，不影响当前 AI 模型设置";
    return;
  }
  if (tab === "providers" || tab === "mcp" || tab === "diagnostics") {
    dom.btnAiCancel.classList.add("hidden");
    dom.btnAiSaveApply.textContent = "完成";
    dom.aiModalFootHint.textContent =
      tab === "providers"
        ? "服务商密钥、启用开关与默认模型变更均已实时保存"
        : tab === "mcp"
          ? state.desktopInfo?.mcpCliPath
            ? "可将 MCP 命令复制到外部 Agent 客户端使用"
            : "准备 Press Make CLI 后，复制 MCP 命令到外部 Agent 客户端"
          : "脱敏诊断包仅含运行环境信息，不含密钥、源码与对话内容";
    return;
  }
  dom.btnAiCancel.classList.remove("hidden");
  const engine = state.agentEngineTab;
  if (engine === "codex-cli") {
    dom.btnAiSaveApply.textContent = "保存并使用本机 Codex";
    dom.aiModalFootHint.textContent = "保存后立即将底部创作对话切换为本机 Codex CLI";
    return;
  }
  if (engine === "claude-code") {
    dom.btnAiSaveApply.textContent = "保存并使用 Claude Code";
    dom.aiModalFootHint.textContent = "保存后立即将底部创作对话切换为本机 Claude Code CLI";
    return;
  }
  const preset = state.byokPresets.find((p) => p.id === dom.selByokPreset.value);
  const label = preset?.displayName ?? "此 API Key";
  dom.btnAiSaveApply.textContent = `保存并使用 ${label}`;
  dom.aiModalFootHint.textContent = `保存后立即将底部创作对话切换为 ${label}（其他服务商 Key 与默认能力模型保持独立）`;
}

function setNavBadge(el: HTMLSpanElement, text: string, tone: "default" | "active" | "ready"): void {
  el.textContent = text;
  el.classList.toggle("is-active", tone === "active");
  el.classList.toggle("is-ready", tone === "ready");
}

function updateSettingsNavBadges(): void {
  const codexInUse = state.aiSettings.activeEngine === "codex-cli" && state.aiSettings.codex.enabled;
  if (codexInUse) {
    setNavBadge(dom.navBadgeCodex, "使用中", "active");
  } else if (state.codexStatus?.found && state.codexStatus.compatible && state.codexStatus.signedIn) {
    setNavBadge(dom.navBadgeCodex, "已就绪", "ready");
  } else if (state.codexStatus) {
    setNavBadge(dom.navBadgeCodex, "待配置", "default");
  } else {
    setNavBadge(dom.navBadgeCodex, "待检测", "default");
  }

  const claudeInUse = state.aiSettings.activeEngine === "claude-code" && Boolean(state.aiSettings.claudeCode?.enabled);
  if (claudeInUse) {
    setNavBadge(dom.navBadgeClaude, "使用中", "active");
  } else if (state.claudeStatus?.found && state.claudeStatus.compatible && state.claudeStatus.signedIn) {
    setNavBadge(dom.navBadgeClaude, "已就绪", "ready");
  } else if (state.claudeStatus) {
    setNavBadge(dom.navBadgeClaude, "待配置", "default");
  } else {
    setNavBadge(dom.navBadgeClaude, "待检测", "default");
  }

  const keyCount = state.configuredProviders.length;
  const byokInUse = state.aiSettings.activeEngine === "pi-byok" && isAiReady();
  if (byokInUse) {
    setNavBadge(dom.navBadgeByok, "使用中", "active");
  } else if (keyCount > 0) {
    setNavBadge(dom.navBadgeByok, `${keyCount} 个已存`, "ready");
  } else {
    setNavBadge(dom.navBadgeByok, "未配置", "default");
  }

  // Top-level sidebar badges: Agent & Providers
  if (codexInUse) {
    setNavBadge(dom.navBadgeAgent, "Codex", "active");
  } else if (claudeInUse) {
    setNavBadge(dom.navBadgeAgent, "Claude", "active");
  } else if (byokInUse) {
    const custom = (state.aiSettings.customProviders ?? []).find((c) => c.id === state.aiSettings.byok.providerId);
    const preset = state.byokPresets.find((p) => p.id === state.aiSettings.byok.presetId);
    setNavBadge(dom.navBadgeAgent, custom?.displayName ?? preset?.displayName ?? "BYOK", "active");
  } else {
    setNavBadge(dom.navBadgeAgent, "未配置", "default");
  }

  const caps = getEffectiveMediaCapabilities();
  const connectedCount = caps.providers.filter((p) => p.connected).length;
  setNavBadge(
    dom.navBadgeProviders,
    `${connectedCount} 已连接`,
    connectedCount > 1 ? "ready" : "default",
  );

  const gst = state.godotStatus;
  if (!gst) {
    setNavBadge(dom.navBadgeGodot, "按需检测", "default");
  } else if (gst.available) {
    setNavBadge(dom.navBadgeGodot, "已就绪", "ready");
  } else if (gst.found && gst.problem === null) {
    setNavBadge(dom.navBadgeGodot, "缺模板", "default");
  } else {
    setNavBadge(dom.navBadgeGodot, "未安装", "default");
  }
  setNavBadge(dom.navBadgeMcp, "13 工具", "ready");
  setNavBadge(dom.navBadgeDiagnostics, `v${state.desktopInfo?.appVersion ?? "0.1.0"}`, "default");
}

function setAgentEngineTab(engine: AiEngineMode): void {
  state.agentEngineTab = engine;
  for (const btn of dom.agentEngineTabs.querySelectorAll<HTMLButtonElement>("[data-agent-engine]")) {
    const active = btn.dataset.agentEngine === engine;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  dom.aiPanelCodex.classList.toggle("active", engine === "codex-cli");
  dom.aiPanelByok.classList.toggle("active", engine === "pi-byok");
  dom.aiPanelClaude.classList.toggle("active", engine === "claude-code");
  updateSettingsFooterButton();
  if (state.aiModalTab === "agent") {
    if (engine === "pi-byok") {
      const curPreset = (dom.selByokPreset.value || state.aiSettings.byok.presetId) as ByokPresetId;
      void loadByokModelsForPreset(curPreset, { forceRefresh: false });
    }
  }
}

function setAiModalTab(tab: SettingsModalTab): void {
  state.aiModalTab = tab;
  for (const btn of dom.aiModalTabs.querySelectorAll<HTMLButtonElement>(".modal-tab")) {
    btn.classList.toggle("active", btn.dataset.settingsTab === tab);
  }
  dom.aiPanelAgent.classList.toggle("active", tab === "agent");
  dom.aiPanelProviders.classList.toggle("active", tab === "providers");
  dom.aiPanelGodot.classList.toggle("active", tab === "godot-4");
  dom.aiPanelMcp.classList.toggle("active", tab === "mcp");
  dom.aiPanelDiagnostics.classList.toggle("active", tab === "diagnostics");
  updateSettingsFooterButton();
  updateSettingsNavBadges();
  if (tab === "godot-4") {
    void refreshGodotStatus();
  } else if (tab === "providers") {
    renderProvidersPanel();
  } else if (tab === "mcp") {
    renderMcpSettingsPanel();
  } else if (tab === "diagnostics") {
    renderDiagnosticsSettingsPanel();
  } else if (tab === "agent") {
    setAgentEngineTab(state.agentEngineTab);
  }
}

/* ==================== CAPABILITY-DRIVEN PROVIDERS REGISTRY UI ==================== */

function getProviderAvatarText(provider: ProviderCatalogEntry): string {
  switch (provider.id) {
    case "openai":
      return "O";
    case "google":
      return "G";
    case "anthropic":
      return "A";
    case "deepseek":
      return "DS";
    case "openrouter":
      return "OR";
    case "codex-cli":
      return "CX";
    case "claude-code":
      return "CC";
    case "pressmake-procedural":
      return "♪";
    default: {
      const cleaned = provider.displayName.trim();
      const ascii = cleaned.replace(/[^A-Za-z0-9]/g, "");
      if (ascii.length >= 2) return ascii.slice(0, 2).toUpperCase();
      return cleaned.slice(0, 1).toUpperCase() || "P";
    }
  }
}

async function persistMediaDefaultChange(
  capability: MediaDefaultCapabilityKey,
  ref: MediaModelRef | null,
): Promise<void> {
  const nextSettings = applyMediaDefaultChange(state.aiSettings, capability, ref);
  try {
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    renderProvidersPanel();
    renderAssetsPanel();
    updateAiFooterChrome();
    showToast(ref ? `已更新默认模型：${ref.modelId}` : "已切换为自动选择默认模型");
  } catch (err) {
    showToast(`保存默认模型失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    renderProvidersPanel();
  }
}

function formatCapabilityModelLabel(m: CapabilityModelOption): string {
  if (m.displayName === m.providerName || m.displayName.startsWith(m.providerName)) {
    return m.displayName;
  }
  if (m.providerId === "pressmake-procedural") {
    return m.displayName;
  }
  return `${m.providerName} · ${m.displayName}`;
}

function appendCapabilityDefaultSelectRow(
  container: HTMLElement,
  opts: {
    label: string;
    capability: MediaDefaultCapabilityKey;
    models: readonly CapabilityModelOption[];
    resolvedDefault: CapabilityModelOption | null;
    configuredRef: MediaModelRef | null | undefined;
    fallbackAutoLabel?: string;
    subRow?: boolean;
  },
): void {
  const row = document.createElement("div");
  row.className = opts.subRow ? "provider-default-row sub-row" : "provider-default-row";

  const labelEl = document.createElement("span");
  labelEl.className = "provider-default-label";
  labelEl.textContent = opts.label;

  const ctrl = document.createElement("div");
  ctrl.className = "provider-default-control";

  const hasBuiltinAuto = Boolean(opts.fallbackAutoLabel);
  if (opts.models.length === 0 && !hasBuiltinAuto) {
    const empty = document.createElement("span");
    empty.className = "provider-default-empty";
    empty.textContent = "先连接一个支持它的服务商";
    ctrl.appendChild(empty);
  } else {
    const sel = document.createElement("select");
    sel.className = "text-field provider-default-select";
    sel.dataset.defaultCapability = opts.capability;

    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    const autoName = opts.resolvedDefault
      ? formatCapabilityModelLabel(opts.resolvedDefault)
      : opts.fallbackAutoLabel ?? "自动";
    autoOpt.textContent = `自动 · ${autoName}`;
    sel.appendChild(autoOpt);

    // Group options cleanly by provider
    const byProvider = new Map<string, { name: string; items: CapabilityModelOption[] }>();
    for (const m of opts.models) {
      let bucket = byProvider.get(m.providerId);
      if (!bucket) {
        bucket = { name: m.providerName, items: [] };
        byProvider.set(m.providerId, bucket);
      }
      bucket.items.push(m);
    }
    if (byProvider.size <= 1) {
      for (const m of opts.models) {
        const opt = document.createElement("option");
        opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
        opt.textContent = formatCapabilityModelLabel(m);
        sel.appendChild(opt);
      }
    } else {
      for (const bucket of byProvider.values()) {
        const group = document.createElement("optgroup");
        group.label = bucket.name;
        for (const m of bucket.items) {
          const opt = document.createElement("option");
          opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
          opt.textContent = m.displayName;
          group.appendChild(opt);
        }
        sel.appendChild(group);
      }
    }

    const encodedConfigured = encodeMediaModelRef(opts.configuredRef);
    const hasMatch = Boolean(
      encodedConfigured &&
        opts.models.some(
          (m) =>
            m.providerId === opts.configuredRef?.providerId &&
            m.modelId === opts.configuredRef?.modelId,
        ),
    );
    sel.value = hasMatch ? encodedConfigured : "";
    sel.addEventListener("change", () => {
      void persistMediaDefaultChange(opts.capability, decodeMediaModelRef(sel.value));
    });
    ctrl.appendChild(sel);
  }

  row.append(labelEl, ctrl);
  container.appendChild(row);
}

function renderDefaultModelsCard(caps: MediaCapabilitiesStatus): void {
  dom.providerDefaultsRows.innerHTML = "";
  const configured = state.aiSettings.mediaDefaults ?? caps.configuredDefaults ?? {};

  // 1. Conversation model row -> jumps directly to Agent tab
  const chatRow = document.createElement("div");
  chatRow.className = "provider-default-row";
  const chatLabel = document.createElement("span");
  chatLabel.className = "provider-default-label";
  chatLabel.textContent = "对话模型";
  const chatCtrl = document.createElement("div");
  chatCtrl.className = "provider-default-control";
  const chatBtn = document.createElement("button");
  chatBtn.type = "button";
  chatBtn.id = "btn-default-chat-jump";
  chatBtn.className = "provider-default-chat-btn";
  const chatSummary = document.createElement("span");
  chatSummary.className = "provider-default-chat-summary";
  chatSummary.textContent = getActiveConversationModelSummary();
  const chatChevron = document.createElement("span");
  chatChevron.className = "provider-default-chat-chevron";
  chatChevron.setAttribute("aria-hidden", "true");
  chatChevron.textContent = "›";
  chatBtn.append(chatSummary, chatChevron);
  chatBtn.addEventListener("click", () => {
    setAiModalTab("agent");
  });
  chatCtrl.appendChild(chatBtn);
  chatRow.append(chatLabel, chatCtrl);
  dom.providerDefaultsRows.appendChild(chatRow);

  appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
    label: "图片",
    capability: "image",
    models: caps.availableModels.image,
    resolvedDefault: caps.resolvedDefaults.image,
    configuredRef: configured.image,
  });

  // 3. Audio subgroup: 配音 / 音效 / 音乐
  const audioHeader = document.createElement("div");
  audioHeader.className = "provider-default-group-header";
  audioHeader.textContent = "音频";
  dom.providerDefaultsRows.appendChild(audioHeader);

  appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
    label: "配音",
    capability: "speech",
    models: caps.availableModels.speech,
    resolvedDefault: caps.resolvedDefaults.speech,
    configuredRef: configured.speech,
    subRow: true,
  });
  appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
    label: "音效",
    capability: "sfx",
    models: caps.availableModels.sfx,
    resolvedDefault: caps.resolvedDefaults.sfx,
    configuredRef: configured.sfx,
    fallbackAutoLabel: "内置程序化音频",
    subRow: true,
  });
  appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
    label: "音乐",
    capability: "music",
    models: caps.availableModels.music,
    resolvedDefault: caps.resolvedDefaults.music,
    configuredRef: configured.music,
    fallbackAutoLabel: "内置程序化音频",
    subRow: true,
  });
}

async function handleToggleProviderEnabled(
  provider: ProviderCatalogEntry,
  nextEnabled: boolean,
): Promise<void> {
  if (provider.id === "codex-cli") {
    const nextSettings: AiSettings = {
      ...state.aiSettings,
      codex: { ...state.aiSettings.codex, enabled: nextEnabled },
    };
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    dom.chkCodexEnabled.checked = nextEnabled;
    await refreshMediaCapabilities();
    renderProvidersPanel();
    renderAssetsPanel();
    updateAiFooterChrome();
    showToast(nextEnabled ? "已启用本机 Codex CLI" : "已停用本机 Codex CLI");
    return;
  }
  if (provider.id === "claude-code") {
    const prevClaude = state.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
    const nextSettings: AiSettings = {
      ...state.aiSettings,
      claudeCode: { ...prevClaude, enabled: nextEnabled },
    };
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    dom.chkClaudeEnabled.checked = nextEnabled;
    await refreshMediaCapabilities();
    renderProvidersPanel();
    renderAssetsPanel();
    updateAiFooterChrome();
    showToast(nextEnabled ? "已启用本机 Claude Code CLI" : "已停用本机 Claude Code CLI");
    return;
  }
  if (!provider.builtIn) {
    const nextCustom = (state.aiSettings.customProviders ?? []).map((c) =>
      c.id === provider.id ? { ...c, enabled: nextEnabled } : c,
    );
    const nextSettings: AiSettings = {
      ...state.aiSettings,
      customProviders: nextCustom,
    };
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    renderProvidersPanel();
    renderAssetsPanel();
    updateAiFooterChrome();
    if (nextEnabled && !provider.connected) {
      state.expandedProviderId = provider.id;
      renderProvidersPanel();
      showToast(`请为「${provider.displayName}」填写 API Key 或本地地址`);
    } else {
      showToast(`${nextEnabled ? "已启用" : "已停用"} ${provider.displayName}`);
    }
    return;
  }

  // Built-in cloud BYOK or local-builtin override
  const prevProviders: Record<string, BuiltinProviderOverride> = {
    ...(state.aiSettings.providers ?? {}),
  };
  prevProviders[provider.id] = {
    ...prevProviders[provider.id],
    enabled: nextEnabled,
  };
  const nextSettings: AiSettings = {
    ...state.aiSettings,
    providers: prevProviders,
  };
  state.aiSettings = await desktop.saveAiSettings(nextSettings);
  await refreshMediaCapabilities();
  if (nextEnabled && provider.requiresSecret && !provider.hasSecret) {
    state.expandedProviderId = provider.id;
    showToast(`请展开配置为「${provider.displayName}」填写 API Key`);
  } else {
    showToast(`${nextEnabled ? "已启用" : "已停用"} ${provider.displayName}`);
  }
  renderProvidersPanel();
  renderAssetsPanel();
  updateAiFooterChrome();
}

function buildProviderConfigDrawer(provider: ProviderCatalogEntry): HTMLElement {
  const drawer = document.createElement("div");
  drawer.className = "provider-config-drawer";

  if (provider.kind === "local-builtin") {
    const note = document.createElement("p");
    note.className = "agent-muted";
    note.textContent =
      "Press Make 内置零依赖程序化音频合成器（procedural-sfx / procedural-bgm），离线即开即用。如需外部音效或音乐模型，连接对应服务商后可在上方「默认模型」切换。";
    drawer.appendChild(note);
    return drawer;
  }

  if (provider.kind === "local-cli") {
    const isCodex = provider.id === "codex-cli";
    const statusRow = document.createElement("div");
    statusRow.className = "codex-status-row";
    const statusTitle = document.createElement("strong");
    const statusDetail = document.createElement("p");
    statusDetail.className = "agent-muted";

    if (isCodex) {
      const st = state.codexStatus;
      statusTitle.textContent = !st
        ? "等待检测本机 Codex CLI"
        : st.found && st.compatible && st.signedIn
          ? `已就绪 · Codex ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`
          : st.found
            ? `已检测到 Codex ${st.version ?? ""}（未登录或版本不兼容）`
            : "未检测到本机 Codex CLI";
      statusDetail.textContent =
        st?.diagnostic ?? (st?.binaryPath ? `路径：${st.binaryPath}` : "复用本机已登录的 Codex CLI，免 API Key。");
    } else {
      const st = state.claudeStatus;
      statusTitle.textContent = !st
        ? "等待检测本机 Claude Code CLI"
        : st.found && st.compatible && st.signedIn
          ? `已就绪 · Claude Code ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`
          : st.found
            ? `已检测到 Claude Code ${st.version ?? ""}（未登录或版本不兼容）`
            : "未检测到本机 Claude Code CLI";
      statusDetail.textContent =
        st?.diagnostic ?? (st?.binaryPath ? `路径：${st.binaryPath}` : "复用本机已登录的 Claude Code CLI，免 API Key。");
    }

    const recheckBtn = document.createElement("button");
    recheckBtn.type = "button";
    recheckBtn.className = "outline-btn";
    recheckBtn.textContent = "重新检测";
    recheckBtn.addEventListener("click", async () => {
      recheckBtn.disabled = true;
      recheckBtn.textContent = "检测中…";
      try {
        if (isCodex) {
          await probeCodexSettings(true);
        } else {
          await probeClaudeCodeSettings(true);
        }
        await refreshMediaCapabilities();
      } finally {
        renderProvidersPanel();
      }
    });
    statusRow.append(statusTitle, recheckBtn);
    drawer.append(statusRow, statusDetail);

    const binLabel = document.createElement("label");
    binLabel.className = "field-label";
    const binSpan = document.createElement("span");
    binSpan.textContent = `自定义 ${provider.displayName} 可执行路径（留空自动发现）`;
    const binInput = document.createElement("input");
    binInput.className = "text-field";
    binInput.type = "text";
    binInput.placeholder = isCodex ? "/opt/homebrew/bin/codex" : "/opt/homebrew/bin/claude";
    binInput.value = isCodex
      ? state.aiSettings.codex.binaryPath ?? ""
      : state.aiSettings.claudeCode?.binaryPath ?? "";
    binLabel.append(binSpan, binInput);
    drawer.appendChild(binLabel);

    let imgCheck: HTMLInputElement | null = null;
    if (isCodex) {
      const imgLbl = document.createElement("label");
      imgLbl.className = "toggle-row";
      imgCheck = document.createElement("input");
      imgCheck.type = "checkbox";
      imgCheck.checked = Boolean(state.aiSettings.codex.imageGenerationEnabled);
      const imgTxt = document.createElement("span");
      imgTxt.textContent = "开放 Codex 图片生成能力供画布与 Agent 使用";
      imgLbl.append(imgCheck, imgTxt);
      drawer.appendChild(imgLbl);
    }

    const actions = document.createElement("div");
    actions.className = "provider-config-actions";
    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.className = "outline-btn";
    jumpBtn.textContent = "在 Agent 中管理模型与权限 →";
    jumpBtn.addEventListener("click", () => {
      state.agentEngineTab = isCodex ? "codex-cli" : "claude-code";
      setAiModalTab("agent");
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "primary-btn";
    saveBtn.textContent = "保存配置";
    saveBtn.addEventListener("click", async () => {
      const pathVal = binInput.value.trim();
      let nextSettings: AiSettings;
      if (isCodex) {
        dom.inpCodexBinary.value = pathVal;
        dom.chkCodexImage.checked = Boolean(imgCheck?.checked);
        nextSettings = {
          ...state.aiSettings,
          codex: {
            ...state.aiSettings.codex,
            binaryPath: pathVal || undefined,
            imageGenerationEnabled: Boolean(imgCheck?.checked),
          },
        };
      } else {
        const prevClaude = state.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
        dom.inpClaudeBinary.value = pathVal;
        nextSettings = {
          ...state.aiSettings,
          claudeCode: {
            ...prevClaude,
            binaryPath: pathVal || undefined,
          },
        };
      }
      try {
        state.aiSettings = await desktop.saveAiSettings(nextSettings);
        if (isCodex) await probeCodexSettings(true);
        else await probeClaudeCodeSettings(true);
        await refreshMediaCapabilities();
        renderProvidersPanel();
        showToast(`已保存 ${provider.displayName} 配置`);
      } catch (err) {
        showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });

    const right = document.createElement("div");
    right.className = "provider-config-actions-right";
    right.appendChild(saveBtn);
    actions.append(jumpBtn, right);
    drawer.appendChild(actions);
    return drawer;
  }

  if (provider.kind === "byok-cloud") {
    const override = state.aiSettings.providers?.[provider.id];

    // API Key Row (independent per provider.id!)
    const keySection = document.createElement("div");
    keySection.className = "field-label";
    const keyHead = document.createElement("div");
    keyHead.className = "settings-section-head";
    const keyTitle = document.createElement("span");
    keyTitle.textContent = `${provider.displayName} API Key`;
    const keyBadge = document.createElement("span");
    keyBadge.className = provider.hasSecret ? "secret-badge saved" : "secret-badge";
    keyBadge.textContent = provider.hasSecret ? "已独立加密保存" : "未保存";
    keyHead.append(keyTitle, keyBadge);

    const keyRow = document.createElement("div");
    keyRow.className = "secret-row";
    const keyInput = document.createElement("input");
    keyInput.className = "text-field";
    keyInput.type = "password";
    keyInput.autocomplete = "off";
    keyInput.placeholder = provider.hasSecret
      ? "已保存在系统钥匙串（粘贴新 Key 可覆盖）"
      : `粘贴 ${provider.displayName} API Key…`;
    const saveKeyBtn = document.createElement("button");
    saveKeyBtn.type = "button";
    saveKeyBtn.className = "primary-btn";
    saveKeyBtn.textContent = "保存 Key";
    saveKeyBtn.addEventListener("click", async () => {
      const secret = keyInput.value.trim();
      if (!secret) {
        showToast("请先粘贴 API Key");
        keyInput.focus();
        return;
      }
      try {
        const res = await desktop.setProviderSecret({ providerId: provider.id, secret });
        state.configuredProviders = res.configuredProviders;
        keyInput.value = "";
        if (state.aiSettings.providers?.[provider.id]?.enabled === false) {
          const prevProviders: Record<string, BuiltinProviderOverride> = {
            ...(state.aiSettings.providers ?? {}),
          };
          prevProviders[provider.id] = { ...prevProviders[provider.id], enabled: true };
          state.aiSettings = await desktop.saveAiSettings({
            ...state.aiSettings,
            providers: prevProviders,
          });
        }
        await refreshMediaCapabilities();
        renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
        renderProvidersPanel();
        renderAssetsPanel();
        updateAiFooterChrome();
        showToast(`已加密保存 ${provider.displayName} API Key`);
      } catch (err) {
        showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    keyRow.append(keyInput, saveKeyBtn);
    if (provider.hasSecret) {
      const clearKeyBtn = document.createElement("button");
      clearKeyBtn.type = "button";
      clearKeyBtn.className = "outline-btn";
      clearKeyBtn.textContent = "清除 Key";
      clearKeyBtn.addEventListener("click", async () => {
        try {
          const res = await desktop.deleteProviderSecret({ providerId: provider.id });
          state.configuredProviders = res.configuredProviders;
          await refreshMediaCapabilities();
          renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
          renderProvidersPanel();
          renderAssetsPanel();
          updateAiFooterChrome();
          showToast(`已清除 ${provider.displayName} API Key`);
        } catch (err) {
          showToast(`清除 Key 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      keyRow.appendChild(clearKeyBtn);
    }
    keySection.append(keyHead, keyRow);
    drawer.appendChild(keySection);

    // Optional Base URL override
    const baseUrlLabel = document.createElement("label");
    baseUrlLabel.className = "field-label";
    const baseUrlSpan = document.createElement("span");
    baseUrlSpan.textContent = "自定义 Base URL（可选，用于代理或镜像覆盖，留空使用官方地址）";
    const baseUrlInput = document.createElement("input");
    baseUrlInput.className = "text-field";
    baseUrlInput.type = "text";
    baseUrlInput.value = override?.baseUrl ?? "";
    baseUrlInput.placeholder = provider.baseUrl ?? "https://api.example.com/v1";
    baseUrlLabel.append(baseUrlSpan, baseUrlInput);
    drawer.appendChild(baseUrlLabel);

    let imgModelsInput: HTMLInputElement | null = null;
    if (provider.capabilities.includes("image")) {
      const lbl = document.createElement("label");
      lbl.className = "field-label";
      const sp = document.createElement("span");
      sp.textContent = "生图模型列表（逗号分隔，留空使用内置列表）";
      imgModelsInput = document.createElement("input");
      imgModelsInput.className = "text-field";
      imgModelsInput.type = "text";
      imgModelsInput.value = (override?.imageModels ?? provider.imageModels).join(", ");
      imgModelsInput.placeholder = "例如：gpt-image-1, dall-e-3";
      lbl.append(sp, imgModelsInput);
      drawer.appendChild(lbl);
    }

    let speechModelsInput: HTMLInputElement | null = null;
    let speechVoiceInput: HTMLInputElement | null = null;
    if (provider.capabilities.includes("speech")) {
      const grid = document.createElement("div");
      grid.className = "field-grid";

      const mLbl = document.createElement("label");
      mLbl.className = "field-label";
      const mSp = document.createElement("span");
      mSp.textContent = "配音模型列表（逗号分隔）";
      speechModelsInput = document.createElement("input");
      speechModelsInput.className = "text-field";
      speechModelsInput.type = "text";
      speechModelsInput.value = (override?.speechModels ?? provider.speechModels).join(", ");
      speechModelsInput.placeholder = "例如：gpt-4o-mini-tts, tts-1";
      mLbl.append(mSp, speechModelsInput);

      const vLbl = document.createElement("label");
      vLbl.className = "field-label";
      const vSp = document.createElement("span");
      vSp.textContent = "默认音色（可选）";
      speechVoiceInput = document.createElement("input");
      speechVoiceInput.className = "text-field";
      speechVoiceInput.type = "text";
      speechVoiceInput.value = override?.defaultSpeechVoice ?? provider.defaultSpeechVoice ?? "";
      speechVoiceInput.placeholder = provider.speechProtocol === "gemini-tts" ? "Sadaltager" : "coral";
      vLbl.append(vSp, speechVoiceInput);

      grid.append(mLbl, vLbl);
      drawer.appendChild(grid);
    }

    const testStatus = document.createElement("span");
    testStatus.className = "agent-muted";
    testStatus.textContent = state.providerTestStatusById.get(provider.id) ?? "";

    const actions = document.createElement("div");
    actions.className = "provider-config-actions";

    const testBtn = document.createElement("button");
    testBtn.type = "button";
    testBtn.className = "outline-btn";
    testBtn.textContent = "测试连接";
    testBtn.addEventListener("click", async () => {
      const pendingKey = keyInput.value.trim();
      state.providerTestStatusById.set(provider.id, "正在测试连接…");
      testStatus.textContent = "正在测试连接…";
      try {
        if (pendingKey) {
          const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
          state.configuredProviders = res.configuredProviders;
          keyInput.value = "";
        }
        const preset = state.byokPresets.find((p) => p.providerId === provider.id);
        const testRes = await desktop.testByokConnection({
          ...(preset ? { presetId: preset.id } : {}),
          providerId: provider.id,
          modelId: preset?.defaultModelId ?? provider.llmModels[0] ?? "gpt-4.1",
          ...(baseUrlInput.value.trim() ? { baseUrl: baseUrlInput.value.trim() } : {}),
          ...(provider.llmProtocol ? { apiProtocol: provider.llmProtocol } : {}),
        });
        const msg = testRes.ok
          ? `连接成功（${testRes.latencyMs}ms）`
          : `连接失败：${testRes.errorMessage ?? "请检查 API Key 或网络"}`;
        state.providerTestStatusById.set(provider.id, msg);
        testStatus.textContent = msg;
        if (pendingKey) {
          await refreshMediaCapabilities();
          renderProvidersPanel();
        }
      } catch (err) {
        const msg = `测试异常：${err instanceof Error ? err.message : String(err)}`;
        state.providerTestStatusById.set(provider.id, msg);
        testStatus.textContent = msg;
      }
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "primary-btn";
    saveBtn.textContent = "保存配置";
    saveBtn.addEventListener("click", async () => {
      try {
        const pendingKey = keyInput.value.trim();
        if (pendingKey) {
          const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
          state.configuredProviders = res.configuredProviders;
          keyInput.value = "";
        }
        const customBase = baseUrlInput.value.trim();
        if (customBase && !/^https?:\/\//i.test(customBase)) {
          showToast("Base URL 必须以 http:// 或 https:// 开头");
          return;
        }
        const imgList = imgModelsInput ? parseModelIdList(imgModelsInput.value) : undefined;
        const speechList = speechModelsInput ? parseModelIdList(speechModelsInput.value) : undefined;
        const voiceVal = speechVoiceInput?.value.trim() || undefined;
        const prevProviders: Record<string, BuiltinProviderOverride> = {
          ...(state.aiSettings.providers ?? {}),
        };
        prevProviders[provider.id] = {
          ...prevProviders[provider.id],
          enabled: prevProviders[provider.id]?.enabled ?? true,
          ...(customBase ? { baseUrl: customBase.replace(/\/+$/, "") } : { baseUrl: undefined }),
          ...(imgList && imgList.length > 0 ? { imageModels: imgList } : { imageModels: undefined }),
          ...(speechList && speechList.length > 0 ? { speechModels: speechList } : { speechModels: undefined }),
          ...(voiceVal ? { defaultSpeechVoice: voiceVal } : { defaultSpeechVoice: undefined }),
        };
        state.aiSettings = await desktop.saveAiSettings({
          ...state.aiSettings,
          providers: prevProviders,
        });
        await refreshMediaCapabilities();
        renderProvidersPanel();
        renderAssetsPanel();
        updateAiFooterChrome();
        showToast(`已保存 ${provider.displayName} 配置`);
      } catch (err) {
        showToast(`保存配置失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });

    const right = document.createElement("div");
    right.className = "provider-config-actions-right";
    right.append(testBtn, saveBtn);
    actions.append(testStatus, right);
    drawer.appendChild(actions);
    return drawer;
  }

  // Case: User-added Custom Provider (full edit + key + test + delete!)
  const customCfg = (state.aiSettings.customProviders ?? []).find((c) => c.id === provider.id);
  const gridTop = document.createElement("div");
  gridTop.className = "field-grid";

  const nameLbl = document.createElement("label");
  nameLbl.className = "field-label";
  const nameSp = document.createElement("span");
  nameSp.textContent = "服务商名称";
  const nameInput = document.createElement("input");
  nameInput.className = "text-field";
  nameInput.type = "text";
  nameInput.value = customCfg?.displayName ?? provider.displayName;
  nameLbl.append(nameSp, nameInput);

  const urlLbl = document.createElement("label");
  urlLbl.className = "field-label";
  const urlSp = document.createElement("span");
  urlSp.textContent = "Base URL";
  const urlInput = document.createElement("input");
  urlInput.className = "text-field";
  urlInput.type = "text";
  urlInput.value = customCfg?.baseUrl ?? provider.baseUrl ?? "";
  urlLbl.append(urlSp, urlInput);

  gridTop.append(nameLbl, urlLbl);
  drawer.appendChild(gridTop);

  // Key row
  const keySection = document.createElement("div");
  keySection.className = "field-label";
  const keyHead = document.createElement("div");
  keyHead.className = "settings-section-head";
  const keySp = document.createElement("span");
  keySp.textContent = "API Key（本地 127.0.0.1 / localhost 网关可留空）";
  const keyBadge = document.createElement("span");
  keyBadge.className = provider.hasSecret ? "secret-badge saved" : "secret-badge";
  keyBadge.textContent = provider.hasSecret
    ? "已独立加密保存"
    : isLoopbackBaseUrl(urlInput.value)
      ? "本地免 Key"
      : "未保存";
  keyHead.append(keySp, keyBadge);

  const keyRow = document.createElement("div");
  keyRow.className = "secret-row";
  const keyInput = document.createElement("input");
  keyInput.className = "text-field";
  keyInput.type = "password";
  keyInput.autocomplete = "off";
  keyInput.placeholder = provider.hasSecret ? "已保存（粘贴新 Key 可覆盖）" : "可选：粘贴 API Key…";
  keyRow.appendChild(keyInput);
  if (provider.hasSecret) {
    const clearKeyBtn = document.createElement("button");
    clearKeyBtn.type = "button";
    clearKeyBtn.className = "outline-btn";
    clearKeyBtn.textContent = "清除 Key";
    clearKeyBtn.addEventListener("click", async () => {
      try {
        const res = await desktop.deleteProviderSecret({ providerId: provider.id });
        state.configuredProviders = res.configuredProviders;
        await refreshMediaCapabilities();
        renderProvidersPanel();
        updateAiFooterChrome();
        showToast(`已清除 ${provider.displayName} API Key`);
      } catch (err) {
        showToast(`清除 Key 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    keyRow.appendChild(clearKeyBtn);
  }
  keySection.append(keyHead, keyRow);
  drawer.appendChild(keySection);

  // Capabilities checkboxes
  const capWrap = document.createElement("div");
  capWrap.className = "field-label";
  const capLabel = document.createElement("span");
  capLabel.textContent = "支持能力";
  const capChecksRow = document.createElement("div");
  capChecksRow.className = "provider-cap-checks";
  const activeCaps = new Set<ProviderCapability>(customCfg?.capabilities ?? provider.capabilities);
  const capInputs = new Map<ProviderCapability, HTMLInputElement>();
  for (const cap of ["llm", "image", "speech"] as const) {
    const pill = document.createElement("label");
    pill.className = "cap-check-pill";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = cap;
    cb.checked = activeCaps.has(cap);
    capInputs.set(cap, cb);
    const txt = document.createElement("span");
    txt.textContent = PROVIDER_CAPABILITY_LABELS[cap];
    pill.append(cb, txt);
    capChecksRow.appendChild(pill);
  }
  capWrap.append(capLabel, capChecksRow);
  drawer.appendChild(capWrap);

  // Protocol & Model rows (LLM, Image, Speech)
  const llmGrid = document.createElement("div");
  llmGrid.className = "field-grid";
  const llmProtoLbl = document.createElement("label");
  llmProtoLbl.className = "field-label";
  const llmProtoSp = document.createElement("span");
  llmProtoSp.textContent = "语言协议";
  const llmProtoSel = document.createElement("select");
  llmProtoSel.className = "text-field";
  for (const [val, text] of [
    ["openai-completions", "OpenAI Chat Completions"],
    ["openai-responses", "OpenAI Responses"],
    ["anthropic-messages", "Anthropic Messages"],
    ["google-generative-ai", "Google Gemini"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = text;
    llmProtoSel.appendChild(o);
  }
  llmProtoSel.value = customCfg?.llmProtocol ?? "openai-completions";
  llmProtoLbl.append(llmProtoSp, llmProtoSel);

  const llmModelsLbl = document.createElement("label");
  llmModelsLbl.className = "field-label";
  const llmModelsSp = document.createElement("span");
  llmModelsSp.textContent = "语言模型 ID（逗号分隔）";
  const llmModelsInput = document.createElement("input");
  llmModelsInput.className = "text-field";
  llmModelsInput.type = "text";
  llmModelsInput.value = (customCfg?.llmModels ?? []).join(", ");
  llmModelsInput.placeholder = "例如：qwen2.5-coder:32b, deepseek-chat";
  llmModelsLbl.append(llmModelsSp, llmModelsInput);
  llmGrid.append(llmProtoLbl, llmModelsLbl);
  drawer.appendChild(llmGrid);

  const imgGrid = document.createElement("div");
  imgGrid.className = "field-grid";
  const imgProtoLbl = document.createElement("label");
  imgProtoLbl.className = "field-label";
  const imgProtoSp = document.createElement("span");
  imgProtoSp.textContent = "生图协议";
  const imgProtoSel = document.createElement("select");
  imgProtoSel.className = "text-field";
  for (const [val, text] of [
    ["openai-images", "OpenAI Images (/images/generations)"],
    ["gemini-image", "Gemini Image (:generateContent)"],
    ["openrouter-chat-image", "OpenRouter Chat Image"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = text;
    imgProtoSel.appendChild(o);
  }
  imgProtoSel.value = customCfg?.imageProtocol ?? "openai-images";
  imgProtoLbl.append(imgProtoSp, imgProtoSel);

  const imgModelsLbl = document.createElement("label");
  imgModelsLbl.className = "field-label";
  const imgModelsSp = document.createElement("span");
  imgModelsSp.textContent = "生图模型 ID（逗号分隔）";
  const imgModelsInput = document.createElement("input");
  imgModelsInput.className = "text-field";
  imgModelsInput.type = "text";
  imgModelsInput.value = (customCfg?.imageModels ?? []).join(", ");
  imgModelsInput.placeholder = "例如：gpt-image-1, flux-dev";
  imgModelsLbl.append(imgModelsSp, imgModelsInput);
  imgGrid.append(imgProtoLbl, imgModelsLbl);
  drawer.appendChild(imgGrid);

  const speechGrid = document.createElement("div");
  speechGrid.className = "field-grid";
  const speechProtoLbl = document.createElement("label");
  speechProtoLbl.className = "field-label";
  const speechProtoSp = document.createElement("span");
  speechProtoSp.textContent = "配音协议";
  const speechProtoSel = document.createElement("select");
  speechProtoSel.className = "text-field";
  for (const [val, text] of [
    ["openai-speech", "OpenAI Speech (/audio/speech)"],
    ["gemini-tts", "Gemini TTS (:generateContent)"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = text;
    speechProtoSel.appendChild(o);
  }
  speechProtoSel.value = customCfg?.speechProtocol ?? "openai-speech";
  speechProtoLbl.append(speechProtoSp, speechProtoSel);

  const speechModelsLbl = document.createElement("label");
  speechModelsLbl.className = "field-label";
  const speechModelsSp = document.createElement("span");
  speechModelsSp.textContent = "配音模型 ID（逗号分隔）";
  const speechModelsInput = document.createElement("input");
  speechModelsInput.className = "text-field";
  speechModelsInput.type = "text";
  speechModelsInput.value = (customCfg?.speechModels ?? []).join(", ");
  speechModelsInput.placeholder = "例如：kokoro-v1, tts-1";
  speechModelsLbl.append(speechModelsSp, speechModelsInput);
  speechGrid.append(speechProtoLbl, speechModelsLbl);
  drawer.appendChild(speechGrid);

  const voiceLbl = document.createElement("label");
  voiceLbl.className = "field-label";
  const voiceSp = document.createElement("span");
  voiceSp.textContent = "默认音色（可选）";
  const voiceInput = document.createElement("input");
  voiceInput.className = "text-field";
  voiceInput.type = "text";
  voiceInput.value = customCfg?.defaultSpeechVoice ?? "";
  voiceInput.placeholder = "例如：coral、af_heart";
  voiceLbl.append(voiceSp, voiceInput);
  drawer.appendChild(voiceLbl);

  const errBox = document.createElement("div");
  errBox.className = "provider-form-error hidden";
  drawer.appendChild(errBox);

  const statusLine = document.createElement("span");
  statusLine.className = "agent-muted";
  statusLine.textContent = state.providerTestStatusById.get(provider.id) ?? "";

  const actions = document.createElement("div");
  actions.className = "provider-config-actions";

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "provider-danger-btn";
  deleteBtn.textContent = "删除服务商";
  deleteBtn.addEventListener("click", async () => {
    try {
      const nextSettings = removeCustomProviderFromSettings(state.aiSettings, provider.id);
      state.aiSettings = await desktop.saveAiSettings(nextSettings);
      if (state.configuredProviders.includes(provider.id)) {
        const res = await desktop.deleteProviderSecret({ providerId: provider.id }).catch(() => null);
        if (res) state.configuredProviders = res.configuredProviders;
      }
      state.customLlmModelsById.delete(provider.id);
      state.expandedProviderId = null;
      await refreshMediaCapabilities();
      renderProvidersPanel();
      renderAssetsPanel();
      updateAiFooterChrome();
      showToast(`已删除自定义服务商「${provider.displayName}」并清理相关默认配置`);
    } catch (err) {
      showToast(`删除服务商失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const testBtn = document.createElement("button");
  testBtn.type = "button";
  testBtn.className = "outline-btn";
  testBtn.textContent = "测试连接";
  testBtn.addEventListener("click", async () => {
    const pendingKey = keyInput.value.trim();
    statusLine.textContent = "正在测试连接…";
    try {
      if (pendingKey) {
        const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
        state.configuredProviders = res.configuredProviders;
        keyInput.value = "";
      }
      const models = parseModelIdList(llmModelsInput.value);
      const res = await desktop.testByokConnection({
        presetId: "custom-openai",
        providerId: provider.id,
        modelId: models[0] ?? "gpt-4.1",
        baseUrl: urlInput.value.trim(),
        apiProtocol: llmProtoSel.value as ByokApiProtocol,
      });
      const msg = res.ok
        ? `连接成功（${res.latencyMs}ms）`
        : `连接失败：${res.errorMessage ?? "请检查地址或 API Key"}`;
      state.providerTestStatusById.set(provider.id, msg);
      statusLine.textContent = msg;
    } catch (err) {
      const msg = `测试异常：${err instanceof Error ? err.message : String(err)}`;
      state.providerTestStatusById.set(provider.id, msg);
      statusLine.textContent = msg;
    }
  });

  const syncVisibility = () => {
    const hasLlm = Boolean(capInputs.get("llm")?.checked);
    llmGrid.classList.toggle("hidden", !hasLlm);
    testBtn.classList.toggle("hidden", !hasLlm);
    imgGrid.classList.toggle("hidden", !capInputs.get("image")?.checked);
    const hasSp = Boolean(capInputs.get("speech")?.checked);
    speechGrid.classList.toggle("hidden", !hasSp);
    voiceLbl.classList.toggle("hidden", !hasSp);
  };
  for (const cb of capInputs.values()) {
    cb.addEventListener("change", syncVisibility);
  }
  syncVisibility();

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "primary-btn";
  saveBtn.textContent = "保存修改";
  saveBtn.addEventListener("click", async () => {
    const selectedCaps: ProviderCapability[] = [];
    for (const [cap, cb] of capInputs.entries()) {
      if (cb.checked) selectedCaps.push(cap);
    }
    const existingIds = (state.aiSettings.customProviders ?? []).map((c) => c.id);
    const validated = validateCustomProviderDraft(
      {
        id: provider.id,
        displayName: nameInput.value,
        enabled: customCfg?.enabled ?? true,
        baseUrl: urlInput.value,
        capabilities: selectedCaps,
        llmProtocol: llmProtoSel.value as ByokApiProtocol,
        imageProtocol: imgProtoSel.value as ImageAdapterProtocol,
        speechProtocol: speechProtoSel.value as SpeechAdapterProtocol,
        llmModelsRaw: llmModelsInput.value,
        imageModelsRaw: imgModelsInput.value,
        speechModelsRaw: speechModelsInput.value,
        defaultSpeechVoice: voiceInput.value,
      },
      existingIds,
      provider.id,
    );
    if (!validated.ok) {
      errBox.textContent = validated.error;
      errBox.classList.remove("hidden");
      return;
    }
    errBox.classList.add("hidden");
    try {
      const pendingKey = keyInput.value.trim();
      if (pendingKey) {
        const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
        state.configuredProviders = res.configuredProviders;
        keyInput.value = "";
      }
      const nextCustom = (state.aiSettings.customProviders ?? []).map((c) =>
        c.id === provider.id ? validated.config : c,
      );
      state.aiSettings = await desktop.saveAiSettings({
        ...state.aiSettings,
        customProviders: nextCustom,
      });
      await refreshMediaCapabilities();
      renderProvidersPanel();
      renderAssetsPanel();
      updateAiFooterChrome();
      showToast(`已更新服务商「${validated.config.displayName}」`);
    } catch (err) {
      showToast(`保存修改失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const right = document.createElement("div");
  right.className = "provider-config-actions-right";
  right.append(testBtn, saveBtn);
  actions.append(deleteBtn, statusLine, right);
  drawer.appendChild(actions);
  return drawer;
}

function renderProviderCard(provider: ProviderCatalogEntry): HTMLElement {
  const isExpanded = state.expandedProviderId === provider.id;
  const wrap = document.createElement("div");
  wrap.className = isExpanded ? "provider-card-wrap expanded" : "provider-card-wrap";
  wrap.dataset.providerId = provider.id;

  const card = document.createElement("div");
  card.className = "provider-card";

  const left = document.createElement("div");
  left.className = "provider-card-left";

  const avatar = document.createElement("div");
  avatar.className = `provider-avatar kind-${provider.kind}`;
  avatar.textContent = getProviderAvatarText(provider);

  const info = document.createElement("div");
  info.className = "provider-card-info";

  const nameRow = document.createElement("div");
  nameRow.className = "provider-card-name-row";
  const nameEl = document.createElement("span");
  nameEl.className = "provider-card-name";
  nameEl.textContent = provider.displayName;
  nameRow.appendChild(nameEl);

  if (provider.statusHint) {
    const statusBadge = document.createElement("span");
    statusBadge.className = provider.connected && provider.enabled ? "secret-badge saved" : "secret-badge";
    statusBadge.textContent = provider.statusHint;
    nameRow.appendChild(statusBadge);
  }

  const desc = document.createElement("div");
  desc.className = "provider-card-desc";
  desc.textContent = provider.description;

  const tags = document.createElement("div");
  tags.className = "provider-cap-tags";
  for (const cap of provider.capabilities) {
    const tag = document.createElement("span");
    tag.className = `provider-cap-tag cap-${cap}`;
    tag.textContent = PROVIDER_CAPABILITY_LABELS[cap] ?? cap;
    tags.appendChild(tag);
  }
  if (!provider.builtIn) {
    const customTag = document.createElement("span");
    customTag.className = "provider-cap-tag cap-custom";
    customTag.textContent = "自定义";
    tags.appendChild(customTag);
  }

  info.append(nameRow, desc, tags);
  left.append(avatar, info);

  const actions = document.createElement("div");
  actions.className = "provider-card-actions";

  // Accessible Toggle Switch
  const switchLabel = document.createElement("label");
  switchLabel.className = "pm-switch";
  switchLabel.title = provider.enabled ? `停用 ${provider.displayName}` : `启用 ${provider.displayName}`;
  const switchInput = document.createElement("input");
  switchInput.type = "checkbox";
  switchInput.checked = provider.connected ? provider.enabled : false;
  switchInput.setAttribute("aria-label", `启用 ${provider.displayName}`);
  switchInput.addEventListener("change", () => {
    void handleToggleProviderEnabled(provider, switchInput.checked);
  });
  const switchTrack = document.createElement("span");
  switchTrack.className = "pm-switch-track";
  switchLabel.append(switchInput, switchTrack);

  // Gear config button
  const gearBtn = document.createElement("button");
  gearBtn.type = "button";
  gearBtn.className = isExpanded ? "provider-gear-btn active" : "provider-gear-btn";
  gearBtn.title = `配置 ${provider.displayName}`;
  gearBtn.setAttribute("aria-label", `配置 ${provider.displayName}`);
  gearBtn.setAttribute("aria-expanded", String(isExpanded));
  gearBtn.textContent = "⚙";
  gearBtn.addEventListener("click", () => {
    state.expandedProviderId = isExpanded ? null : provider.id;
    renderProvidersPanel();
  });

  actions.append(switchLabel, gearBtn);
  card.append(left, actions);
  wrap.appendChild(card);

  if (isExpanded) {
    wrap.appendChild(buildProviderConfigDrawer(provider));
  }
  return wrap;
}

function syncCustomProviderAddFormUi(): void {
  dom.providerAddCard.classList.toggle("hidden", !state.providerAddOpen);
  const checked = new Set<string>();
  for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    if (cb.checked) checked.add(cb.value);
  }
  dom.customProvLlmFields.classList.toggle("hidden", !checked.has("llm"));
  dom.customProvImageFields.classList.toggle("hidden", !checked.has("image"));
  dom.customProvSpeechFields.classList.toggle("hidden", !checked.has("speech"));

  const url = dom.inpCustomProvBaseUrl.value.trim();
  if (isLoopbackBaseUrl(url)) {
    dom.customProvKeyHint.textContent =
      "检测到本机 loopback 地址（localhost / 127.0.0.1），API Key 可留空直接连接。";
  } else {
    dom.customProvKeyHint.textContent =
      "支持任意 OpenAI 兼容中转或本机开源推理服务（如 Ollama / vLLM / Kokoro / Fish Speech）；填写 Key 将独立加密存储于系统钥匙串。";
  }
}

function resetCustomProviderAddForm(): void {
  state.customProvIdManuallyEdited = false;
  dom.inpCustomProvName.value = "";
  dom.inpCustomProvId.value = "";
  dom.inpCustomProvBaseUrl.value = "";
  dom.inpCustomProvKey.value = "";
  for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    cb.checked = cb.value === "llm";
  }
  dom.selCustomProvLlmProto.value = "openai-completions";
  dom.inpCustomProvLlmModels.value = "";
  dom.selCustomProvImageProto.value = "openai-images";
  dom.inpCustomProvImageModels.value = "";
  dom.selCustomProvSpeechProto.value = "openai-speech";
  dom.inpCustomProvSpeechModels.value = "";
  dom.inpCustomProvSpeechVoice.value = "";
  dom.customProvError.textContent = "";
  dom.customProvError.classList.add("hidden");
  syncCustomProviderAddFormUi();
}

async function handleSubmitCustomProviderAdd(): Promise<void> {
  const selectedCaps: ProviderCapability[] = [];
  for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    if (cb.checked) selectedCaps.push(cb.value as ProviderCapability);
  }
  const existingIds = (state.aiSettings.customProviders ?? []).map((c) => c.id);
  const validated = validateCustomProviderDraft(
    {
      id: dom.inpCustomProvId.value,
      displayName: dom.inpCustomProvName.value,
      baseUrl: dom.inpCustomProvBaseUrl.value,
      capabilities: selectedCaps,
      llmProtocol: dom.selCustomProvLlmProto.value as ByokApiProtocol,
      imageProtocol: dom.selCustomProvImageProto.value as ImageAdapterProtocol,
      speechProtocol: dom.selCustomProvSpeechProto.value as SpeechAdapterProtocol,
      llmModelsRaw: dom.inpCustomProvLlmModels.value,
      imageModelsRaw: dom.inpCustomProvImageModels.value,
      speechModelsRaw: dom.inpCustomProvSpeechModels.value,
      defaultSpeechVoice: dom.inpCustomProvSpeechVoice.value,
    },
    existingIds,
  );
  if (!validated.ok) {
    dom.customProvError.textContent = validated.error;
    dom.customProvError.classList.remove("hidden");
    return;
  }
  dom.customProvError.classList.add("hidden");
  const cfg = validated.config;

  try {
    const rawKey = dom.inpCustomProvKey.value.trim();
    const nextSettings: AiSettings = {
      ...state.aiSettings,
      customProviders: [...(state.aiSettings.customProviders ?? []), cfg],
    };
    // Save & validate custom provider settings BEFORE persisting any keychain secret
    // so a rejected or conflicting provider ID can never overwrite an existing secret.
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    if (rawKey) {
      const secretRes = await desktop.setProviderSecret({ providerId: cfg.id, secret: rawKey });
      state.configuredProviders = secretRes.configuredProviders;
    }
    state.providerAddOpen = false;
    resetCustomProviderAddForm();
    await refreshMediaCapabilities();
    renderProvidersPanel();
    renderAssetsPanel();
    updateAiFooterChrome();
    showToast(`已添加服务商「${cfg.displayName}」`);
  } catch (err) {
    dom.customProvError.textContent = `添加失败：${err instanceof Error ? err.message : String(err)}`;
    dom.customProvError.classList.remove("hidden");
  }
}

function renderProvidersPanel(): void {
  const caps = getEffectiveMediaCapabilities();

  // Sync capability filter pills active state
  for (const pill of dom.providerCapFilters.querySelectorAll<HTMLButtonElement>("[data-cap-filter]")) {
    const active = pill.dataset.capFilter === state.providerFilter;
    pill.classList.toggle("active", active);
    pill.setAttribute("aria-selected", String(active));
  }
  if (dom.inpProviderSearch.value !== state.providerSearch) {
    dom.inpProviderSearch.value = state.providerSearch;
  }
  syncCustomProviderAddFormUi();
  renderDefaultModelsCard(caps);

  const { connected, available } = filterProvidersCatalog(caps.providers, {
    filter: state.providerFilter,
    query: state.providerSearch,
  });

  dom.providersConnectedCount.textContent = String(connected.length);
  dom.providersConnectedSection.classList.toggle("hidden", connected.length === 0);
  dom.providersConnectedList.innerHTML = "";
  for (const p of connected) {
    dom.providersConnectedList.appendChild(renderProviderCard(p));
  }

  dom.providersAvailableCount.textContent = String(available.length);
  dom.providersAvailableSection.classList.toggle("hidden", available.length === 0);
  dom.providersAvailableList.innerHTML = "";
  for (const p of available) {
    dom.providersAvailableList.appendChild(renderProviderCard(p));
  }

  dom.providersEmptyState.classList.toggle("hidden", connected.length + available.length > 0);
  updateSettingsNavBadges();
}

const BYOK_KEY_GUIDES: Record<string, string> = {
  google: "获取或查看 Gemini API Key：aistudio.google.com/apikey（官方地址已内置，保存后自动拉取全部可用模型）",
  openai: "获取 OpenAI API Key：platform.openai.com/api-keys（官方地址已内置，保存后自动拉取模型列表）",
  anthropic: "获取 Claude API Key：console.anthropic.com/settings/keys（官方地址已内置）",
  deepseek: "获取 DeepSeek API Key：platform.deepseek.com/api_keys（官方地址已内置）",
  openrouter: "获取 OpenRouter API Key：openrouter.ai/keys（一个 Key 调用多家模型）",
  "custom-openai": "兼容中转 / 本地 Ollama / 自建网关：填写下方 Base URL 后可点「刷新模型」自动拉取列表。",
};

function formatContextBadge(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 2 || Math.abs(m - Math.round(m)) < 0.08 ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function getFallbackCatalogForPreset(presetId: ByokPresetId): ByokModelDiscoveryResult {
  const preset = state.byokPresets.find((p) => p.id === presetId) ?? state.byokPresets[0];
  const models: ByokModelCatalogItem[] = (preset?.suggestedModels ?? []).map((id) => ({
    id,
    name: id,
    providerId: preset?.providerId ?? presetId,
    source: "preset",
    recommended: true,
  }));
  return {
    presetId,
    providerId: preset?.providerId ?? presetId,
    source: "preset",
    models,
    fetchedAt: "",
  };
}

function syncByokFeedbackVisibility(): void {
  const hasTest = dom.byokTestStatus.textContent?.trim().length ?? 0;
  const hasWarn = dom.byokModelsWarning.textContent?.trim().length ?? 0;
  dom.byokFeedbackLine.classList.toggle("hidden", hasTest === 0 && hasWarn === 0);
}

function syncByokSelectedSummary(presetId: ByokPresetId): void {
  const selectedId = dom.inpByokModel.value.trim();
  const catalog = state.byokModelsByPreset.get(presetId) ?? getFallbackCatalogForPreset(presetId);
  const found = catalog.models.find((m) => m.id === selectedId);
  dom.byokSelectedModelName.textContent = found?.name ?? (selectedId || "未选择");
  dom.byokSelectedModelId.textContent =
    selectedId && found && found.name !== selectedId ? selectedId : selectedId ? "" : "";
  if (selectedId && (!found || found.name !== selectedId)) {
    dom.byokSelectedModelId.textContent = selectedId;
  }
}

function renderByokModelPicker(presetId: ByokPresetId): void {
  const catalog = state.byokModelsByPreset.get(presetId) ?? getFallbackCatalogForPreset(presetId);
  const loading = state.byokModelsLoadingPreset === presetId;
  const selectedId = dom.inpByokModel.value.trim();
  const query = state.byokModelSearch.trim();
  const qLower = query.toLowerCase();

  if (loading) {
    dom.byokModelsSource.textContent = "正在拉取模型…";
    dom.byokModelsSource.classList.remove("saved");
  } else if (catalog.source === "live") {
    dom.byokModelsSource.textContent = `在线同步 · ${catalog.models.length} 个模型`;
    dom.byokModelsSource.classList.add("saved");
  } else if (catalog.source === "builtin") {
    dom.byokModelsSource.textContent = `内置目录 · ${catalog.models.length} 个模型`;
    dom.byokModelsSource.classList.remove("saved");
  } else {
    dom.byokModelsSource.textContent = `预设推荐 · ${catalog.models.length} 个`;
    dom.byokModelsSource.classList.remove("saved");
  }
  dom.btnByokRefreshModels.disabled = loading;
  dom.byokModelsWarning.textContent = catalog.warning ?? "";
  syncByokFeedbackVisibility();
  syncByokSelectedSummary(presetId);

  const listItems: ByokModelCatalogItem[] = [...catalog.models];
  if (selectedId && !listItems.some((m) => m.id === selectedId)) {
    listItems.unshift({
      id: selectedId,
      name: selectedId,
      providerId: catalog.providerId,
      source: "preset",
    });
  }

  const filtered = qLower
    ? listItems.filter(
        (m) => m.id.toLowerCase().includes(qLower) || m.name.toLowerCase().includes(qLower),
      )
    : listItems;

  dom.byokModelList.innerHTML = "";
  const capped = filtered.slice(0, 150);

  for (const model of capped) {
    const isSelected = model.id === selectedId;
    const isCustomPinned = !catalog.models.some((m) => m.id === model.id);
    const row = document.createElement("button");
    row.type = "button";
    row.role = "option";
    row.className = "byok-model-row";
    row.classList.toggle("selected", isSelected);
    row.setAttribute("aria-selected", String(isSelected));
    row.dataset.modelId = model.id;

    const main = document.createElement("div");
    main.className = "byok-model-row-main";
    const top = document.createElement("div");
    top.className = "byok-model-row-top";
    const nameSpan = document.createElement("span");
    nameSpan.className = "byok-model-row-name";
    nameSpan.textContent = model.name;
    top.appendChild(nameSpan);
    if (model.recommended) {
      const rec = document.createElement("span");
      rec.className = "byok-model-pill rec";
      rec.textContent = "推荐";
      top.appendChild(rec);
    } else if (isCustomPinned) {
      const cust = document.createElement("span");
      cust.className = "byok-model-pill custom";
      cust.textContent = "自定义";
      top.appendChild(cust);
    }
    main.appendChild(top);
    if (model.name !== model.id) {
      const idSpan = document.createElement("span");
      idSpan.className = "byok-model-row-id";
      idSpan.textContent = model.id;
      main.appendChild(idSpan);
    }

    const meta = document.createElement("div");
    meta.className = "byok-model-row-meta";
    const ctx = formatContextBadge(model.contextWindow);
    if (ctx) {
      const p = document.createElement("span");
      p.className = "byok-model-pill";
      p.textContent = ctx;
      meta.appendChild(p);
    }
    if (model.reasoning) {
      const p = document.createElement("span");
      p.className = "byok-model-pill";
      p.textContent = "思考";
      meta.appendChild(p);
    }
    if (model.supportsImages) {
      const p = document.createElement("span");
      p.className = "byok-model-pill";
      p.textContent = "视觉";
      meta.appendChild(p);
    }
    const check = document.createElement("span");
    check.className = "byok-model-check";
    check.textContent = isSelected ? "✓" : "";
    meta.appendChild(check);

    row.append(main, meta);
    row.addEventListener("click", () => {
      dom.inpByokModel.value = model.id;
      dom.byokTestStatus.textContent = "";
      renderByokModelPicker(presetId);
    });
    dom.byokModelList.appendChild(row);
  }

  // Allow 1-click custom model ID entry whenever user's search query isn't an exact match
  if (query && !listItems.some((m) => m.id.toLowerCase() === qLower)) {
    const customRow = document.createElement("button");
    customRow.type = "button";
    customRow.className = "byok-model-row custom-entry";
    const main = document.createElement("div");
    main.className = "byok-model-row-main";
    const nameSpan = document.createElement("span");
    nameSpan.className = "byok-model-row-name";
    nameSpan.textContent = `使用自定义模型 ID：「${query}」`;
    const idSpan = document.createElement("span");
    idSpan.className = "byok-model-row-id";
    idSpan.textContent = "列表未收录的预览版或私有中转模型也可直接使用";
    main.append(nameSpan, idSpan);
    customRow.appendChild(main);
    customRow.addEventListener("click", () => {
      dom.inpByokModel.value = query;
      state.byokModelSearch = "";
      dom.inpByokModelSearch.value = "";
      dom.byokTestStatus.textContent = "";
      renderByokModelPicker(presetId);
    });
    dom.byokModelList.appendChild(customRow);
  } else if (capped.length === 0) {
    const empty = document.createElement("div");
    empty.className = "byok-model-empty";
    empty.textContent = loading ? "正在从服务商拉取模型列表…" : "暂无匹配模型";
    dom.byokModelList.appendChild(empty);
  } else if (filtered.length > capped.length) {
    const more = document.createElement("div");
    more.className = "byok-model-empty";
    more.textContent = `仅展示前 ${capped.length} 个（共 ${filtered.length} 个），请输入关键词快速筛选`;
    dom.byokModelList.appendChild(more);
  }
}

async function loadByokModelsForPreset(
  presetId: ByokPresetId,
  opts?: { forceRefresh?: boolean; silent?: boolean },
): Promise<ByokModelDiscoveryResult | null> {
  if (typeof desktop.listByokModels !== "function") {
    return null;
  }
  const preset = state.byokPresets.find((p) => p.id === presetId);
  const isCustom = presetId === "custom-openai";
  const seq = ++state.byokModelLoadSeq;
  if (!opts?.silent) {
    state.byokModelsLoadingPreset = presetId;
    if (dom.selByokPreset.value === presetId) {
      renderByokModelPicker(presetId);
    }
  }
  try {
    const res = await desktop.listByokModels({
      presetId,
      ...(preset ? { providerId: preset.providerId } : {}),
      ...(isCustom && dom.inpByokBaseUrl.value.trim() ? { baseUrl: dom.inpByokBaseUrl.value.trim() } : {}),
      ...(isCustom && dom.selByokProtocol.value
        ? { apiProtocol: dom.selByokProtocol.value as ByokApiProtocol }
        : preset?.defaultApiProtocol
          ? { apiProtocol: preset.defaultApiProtocol }
          : {}),
      ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
    });
    state.byokModelsByPreset.set(presetId, res);
    if (seq === state.byokModelLoadSeq && state.byokModelsLoadingPreset === presetId) {
      state.byokModelsLoadingPreset = null;
    }
    if (dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId) {
      renderByokModelPicker(presetId);
    }
    if (state.modelSwitcherOpen) {
      renderModelSwitcherList();
    }
    updateAiFooterChrome();
    return res;
  } catch {
    if (seq === state.byokModelLoadSeq && state.byokModelsLoadingPreset === presetId) {
      state.byokModelsLoadingPreset = null;
    }
    if (dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId) {
      renderByokModelPicker(presetId);
    }
    return null;
  }
}

function snapshotCurrentByokProfileDraft(): void {
  const curId = dom.selByokPreset.value as ByokPresetId;
  if (!curId) return;
  const isCustom = curId === "custom-openai";
  const modelId = dom.inpByokModel.value.trim();
  const baseUrl = isCustom ? dom.inpByokBaseUrl.value.trim() : "";
  const apiProtocol = isCustom ? (dom.selByokProtocol.value as ByokApiProtocol | "") : "";
  const thinkingLevel = dom.selByokThinking.value as ByokThinkingLevel | "";
  state.byokProfileDrafts[curId] = {
    ...(modelId ? { modelId } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiProtocol ? { apiProtocol } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function renderByokProviderCards(selectedId: ByokPresetId): void {
  dom.byokProviderGrid.innerHTML = "";
  for (const preset of state.byokPresets) {
    const hasKey = state.configuredProviders.includes(preset.providerId);
    const card = document.createElement("button");
    card.type = "button";
    card.className = "byok-provider-card";
    card.dataset.presetId = preset.id;
    card.classList.toggle("selected", preset.id === selectedId);
    const nameEl = document.createElement("span");
    nameEl.className = "byok-provider-name";
    nameEl.textContent = preset.displayName;
    const statusEl = document.createElement("span");
    statusEl.className = hasKey ? "byok-provider-status saved" : "byok-provider-status";
    statusEl.textContent = hasKey ? "已存 Key" : "未配置";
    card.append(nameEl, statusEl);
    card.addEventListener("click", () => {
      if (dom.selByokPreset.value === preset.id) return;
      snapshotCurrentByokProfileDraft();
      dom.selByokPreset.value = preset.id;
      dom.inpByokSecret.value = "";
      dom.byokTestStatus.textContent = "";
      state.byokModelSearch = "";
      dom.inpByokModelSearch.value = "";
      renderByokPresetFields(preset.id, false);
      void loadByokModelsForPreset(preset.id, { forceRefresh: false });
    });
    dom.byokProviderGrid.appendChild(card);
  }
}

function renderByokPresetFields(presetId: ByokPresetId, keepExistingValues = false): void {
  const preset = state.byokPresets.find((p) => p.id === presetId) ?? state.byokPresets[0];
  if (!preset) return;
  if (!keepExistingValues) {
    const profile = resolveByokProfileForPreset(
      state.aiSettings,
      state.byokPresets,
      preset.id,
      state.byokProfileDrafts,
    );
    dom.inpByokModel.value = profile.modelId;
    dom.inpByokBaseUrl.value = preset.id === "custom-openai" ? profile.baseUrl : "";
    dom.selByokProtocol.value = preset.id === "custom-openai" ? profile.apiProtocol : "";
    dom.selByokThinking.value = profile.thinkingLevel;
  }
  const isCustom = preset.id === "custom-openai";
  dom.byokCustomEndpointBox.classList.toggle("hidden", !isCustom);
  dom.inpByokBaseUrl.placeholder = preset.defaultBaseUrl || "https://your-endpoint.example/v1";

  renderByokProviderCards(preset.id);
  renderByokModelPicker(preset.id);

  const hasKey = state.configuredProviders.includes(preset.providerId);
  dom.byokSecretSectionTitle.textContent = `2. ${preset.displayName} API Key`;
  dom.byokKeyBadge.textContent = hasKey ? "已存 Key（加密）" : "未保存";
  dom.byokKeyBadge.classList.toggle("saved", hasKey);
  dom.btnByokDeleteKey.classList.toggle("hidden", !hasKey);
  dom.btnByokSaveFetch.classList.toggle("hidden", dom.inpByokSecret.value.trim().length === 0);
  dom.inpByokSecret.placeholder = hasKey
    ? "已独立加密保存（如需更换，粘贴新 Key 后点右侧保存覆盖）"
    : `粘贴 ${preset.displayName} API Key，点右侧保存并自动拉取全部模型…`;
  dom.byokKeyGuide.textContent = BYOK_KEY_GUIDES[preset.id] ?? "";
  updateSettingsFooterButton();
  updateSettingsNavBadges();
}

async function persistPendingByokSecretIfPresent(providerId: string): Promise<boolean> {
  const pendingSecret = dom.inpByokSecret.value.trim();
  if (!pendingSecret) return false;
  const res = await desktop.setProviderSecret({ providerId, secret: pendingSecret });
  state.configuredProviders = res.configuredProviders;
  dom.inpByokSecret.value = "";
  dom.btnByokSaveFetch.classList.add("hidden");
  renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
  await refreshMediaCapabilities();
  updateAiFooterChrome();
  return true;
}

function closeModelSwitcher(): void {
  if (!state.modelSwitcherOpen) return;
  state.modelSwitcherOpen = false;
  dom.modelSwitcherPopover.classList.add("hidden");
  dom.btnComposerAi.classList.remove("open");
}

async function loadCustomLlmModels(
  custom: CustomProviderConfig,
  opts?: { forceRefresh?: boolean },
): Promise<ByokModelDiscoveryResult | null> {
  if (typeof desktop.listByokModels !== "function") return null;
  try {
    const res = await desktop.listByokModels({
      presetId: "custom-openai",
      providerId: custom.id,
      baseUrl: custom.baseUrl,
      apiProtocol: custom.llmProtocol,
      ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
    });
    state.customLlmModelsById.set(custom.id, res);
    if (state.modelSwitcherOpen) renderModelSwitcherList();
    updateAiFooterChrome();
    return res;
  } catch {
    return null;
  }
}

function openModelSwitcher(): void {
  state.modelSwitcherOpen = true;
  state.modelSwitcherSearch = "";
  dom.inpSwitcherSearch.value = "";
  dom.modelSwitcherPopover.classList.remove("hidden");
  dom.btnComposerAi.classList.add("open");
  renderModelSwitcherList();
  dom.inpSwitcherSearch.focus();
  // Background-refresh configured provider catalogs, custom LLM providers, Codex, and Claude Code if needed
  if (!state.codexStatus && state.aiSettings.codex.enabled) {
    void desktop.probeCodexStatus().then((st) => {
      state.codexStatus = st;
      if (state.modelSwitcherOpen) renderModelSwitcherList();
      updateAiFooterChrome();
    }).catch(() => {});
  }
  if (!state.claudeStatus && typeof desktop.probeClaudeCodeStatus === "function") {
    void desktop.probeClaudeCodeStatus().then((st) => {
      state.claudeStatus = st;
      if (state.modelSwitcherOpen) renderModelSwitcherList();
      updateAiFooterChrome();
    }).catch(() => {});
  }
  for (const preset of state.byokPresets) {
    if (state.configuredProviders.includes(preset.providerId) && !state.byokModelsByPreset.has(preset.id)) {
      void loadByokModelsForPreset(preset.id, { forceRefresh: false, silent: true });
    }
  }
  for (const custom of getConnectedCustomLlmProviders()) {
    if (!state.customLlmModelsById.has(custom.id)) {
      void loadCustomLlmModels(custom, { forceRefresh: false });
    }
  }
}

async function quickSwitchCustomLlmModel(
  custom: CustomProviderConfig,
  modelId: string,
  modelName: string,
): Promise<void> {
  const prevProfiles: Record<string, ByokProviderProfile> = {
    ...(state.aiSettings.byok.providerProfiles ?? {}),
  };
  const currentKey = resolveByokProfileStorageKey(state.aiSettings.byok);
  prevProfiles[currentKey] = {
    ...prevProfiles[currentKey],
    modelId: state.aiSettings.byok.modelId,
    ...(state.aiSettings.byok.baseUrl ? { baseUrl: state.aiSettings.byok.baseUrl } : {}),
    ...(state.aiSettings.byok.apiProtocol ? { apiProtocol: state.aiSettings.byok.apiProtocol } : {}),
    ...(state.aiSettings.byok.thinkingLevel ? { thinkingLevel: state.aiSettings.byok.thinkingLevel } : {}),
  };

  const savedCustomProfile = prevProfiles[custom.id];
  const resolvedThinking =
    state.aiSettings.byok.providerId === custom.id
      ? state.aiSettings.byok.thinkingLevel ?? savedCustomProfile?.thinkingLevel
      : savedCustomProfile?.thinkingLevel;

  prevProfiles[custom.id] = {
    ...prevProfiles[custom.id],
    modelId,
    baseUrl: custom.baseUrl,
    apiProtocol: custom.llmProtocol,
    ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
  };

  const nextSettings: AiSettings = {
    ...state.aiSettings,
    activeEngine: "pi-byok",
    byok: {
      presetId: "custom-openai",
      providerId: custom.id,
      modelId,
      baseUrl: custom.baseUrl,
      apiProtocol: custom.llmProtocol,
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
      providerProfiles: prevProfiles,
    },
  };
  closeModelSwitcher();
  try {
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    updateAiFooterChrome();
    showToast(`已切换至 ${custom.displayName} · ${modelName}`);
  } catch (err) {
    showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function quickSwitchCodexModel(modelId: string, label: string): Promise<void> {
  const nextSettings: AiSettings = {
    ...state.aiSettings,
    activeEngine: "codex-cli",
    codex: {
      ...state.aiSettings.codex,
      enabled: true,
      modelId,
    },
  };
  closeModelSwitcher();
  try {
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    updateAiFooterChrome();
    showToast(`已切换至 本机 Codex · ${label}`);
  } catch (err) {
    showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function quickSwitchClaudeCodeModel(modelId: string, label: string): Promise<void> {
  const prevClaude = state.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
  const nextSettings: AiSettings = {
    ...state.aiSettings,
    activeEngine: "claude-code",
    claudeCode: {
      ...prevClaude,
      enabled: true,
      modelId,
    },
  };
  closeModelSwitcher();
  try {
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    updateAiFooterChrome();
    showToast(`已切换至 Claude Code · ${label}`);
  } catch (err) {
    showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function quickSwitchByokModel(
  preset: ByokPresetDefinition,
  model: ByokModelCatalogItem,
): Promise<void> {
  const prevProfiles: Record<string, ByokProviderProfile> = {
    ...(state.aiSettings.byok.providerProfiles ?? {}),
  };
  // Preserve current active provider's profile under providerId || presetId so switching away
  // from a custom LLM provider never corrupts providerProfiles["custom-openai"].
  const currentProfileKey = resolveByokProfileStorageKey(state.aiSettings.byok);
  prevProfiles[currentProfileKey] = {
    ...prevProfiles[currentProfileKey],
    modelId: state.aiSettings.byok.modelId,
    ...(state.aiSettings.byok.baseUrl ? { baseUrl: state.aiSettings.byok.baseUrl } : {}),
    ...(state.aiSettings.byok.apiProtocol ? { apiProtocol: state.aiSettings.byok.apiProtocol } : {}),
    ...(state.aiSettings.byok.thinkingLevel ? { thinkingLevel: state.aiSettings.byok.thinkingLevel } : {}),
  };

  const targetProfile = resolveByokProfileForPreset(state.aiSettings, state.byokPresets, preset.id);
  const resolvedBaseUrl = preset.id === "custom-openai" ? targetProfile.baseUrl : "";
  const resolvedProtocol =
    (preset.id === "custom-openai" && targetProfile.apiProtocol ? targetProfile.apiProtocol : undefined) ??
    preset.defaultApiProtocol;
  const isSameActivePreset =
    preset.id === state.aiSettings.byok.presetId &&
    preset.providerId === state.aiSettings.byok.providerId;
  const resolvedThinking = isSameActivePreset
    ? state.aiSettings.byok.thinkingLevel ?? (targetProfile.thinkingLevel || undefined)
    : targetProfile.thinkingLevel || undefined;

  prevProfiles[preset.id] = {
    ...prevProfiles[preset.id],
    modelId: model.id,
    ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
    ...(resolvedProtocol ? { apiProtocol: resolvedProtocol } : {}),
    ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
  };

  const nextSettings: AiSettings = {
    ...state.aiSettings,
    activeEngine: "pi-byok",
    byok: {
      presetId: preset.id,
      providerId: preset.providerId,
      modelId: model.id,
      ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
      apiProtocol: resolvedProtocol,
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
      providerProfiles: prevProfiles,
    },
  };
  closeModelSwitcher();
  try {
    state.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    updateAiFooterChrome();
    showToast(`已切换至 ${preset.displayName} · ${model.name}`);
  } catch (err) {
    showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function renderModelSwitcherThinkingPills(): void {
  const engine = state.aiSettings.activeEngine;
  const isCodex = engine === "codex-cli";
  const isClaude = engine === "claude-code";
  const current = isCodex
    ? state.aiSettings.codex.reasoningEffort ?? ""
    : isClaude
      ? state.aiSettings.claudeCode?.effort ?? ""
      : state.aiSettings.byok.thinkingLevel ?? "";
  const options: Array<{ value: string; label: string }> = isCodex
    ? [
        { value: "", label: "默认" },
        { value: "low", label: "低" },
        { value: "medium", label: "中" },
        { value: "high", label: "高" },
        { value: "xhigh", label: "极高" },
        { value: "max", label: "最大" },
      ]
    : isClaude
      ? [
          { value: "", label: "默认" },
          { value: "low", label: "低" },
          { value: "medium", label: "中" },
          { value: "high", label: "高" },
          { value: "max", label: "最大" },
        ]
      : [
          { value: "", label: "自动" },
          { value: "off", label: "关" },
          { value: "low", label: "低" },
          { value: "medium", label: "中" },
          { value: "high", label: "高" },
          { value: "xhigh", label: "极高" },
        ];
  dom.modelSwitcherThinkingPills.innerHTML = "";
  for (const opt of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "radio";
    btn.className = "switcher-thinking-pill";
    const active = current === opt.value;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
    btn.dataset.thinkingValue = opt.value;
    btn.textContent = opt.label;
    btn.addEventListener("click", async () => {
      if (current === opt.value) return;
      let nextSettings: AiSettings;
      if (isCodex) {
        nextSettings = {
          ...state.aiSettings,
          codex: {
            ...state.aiSettings.codex,
            ...(opt.value ? { reasoningEffort: opt.value } : { reasoningEffort: undefined }),
          },
        };
      } else if (isClaude) {
        const prevClaude = state.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
        nextSettings = {
          ...state.aiSettings,
          claudeCode: {
            ...prevClaude,
            ...(opt.value ? { effort: opt.value as ClaudeCodeEffort } : { effort: undefined }),
          },
        };
      } else {
        const profileKey = resolveByokProfileStorageKey(state.aiSettings.byok);
        const prevProfiles: Record<string, ByokProviderProfile> = {
          ...(state.aiSettings.byok.providerProfiles ?? {}),
        };
        prevProfiles[profileKey] = {
          ...prevProfiles[profileKey],
          modelId: state.aiSettings.byok.modelId,
          ...(opt.value
            ? { thinkingLevel: opt.value as ByokThinkingLevel }
            : { thinkingLevel: undefined }),
        };
        nextSettings = {
          ...state.aiSettings,
          byok: {
            ...state.aiSettings.byok,
            ...(opt.value
              ? { thinkingLevel: opt.value as ByokThinkingLevel }
              : { thinkingLevel: undefined }),
            providerProfiles: prevProfiles,
          },
        };
      }
      try {
        state.aiSettings = await desktop.saveAiSettings(nextSettings);
        updateAiFooterChrome();
        renderModelSwitcherThinkingPills();
        showToast(`思考强度已设为：${opt.label}`);
      } catch (err) {
        showToast(`更新思考强度失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.modelSwitcherThinkingPills.appendChild(btn);
  }
}

const FALLBACK_CLAUDE_CODE_MODELS = [
  { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
  { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
  { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
] as const;

function renderModelSwitcherList(): void {
  renderModelSwitcherThinkingPills();
  const q = state.modelSwitcherSearch.trim().toLowerCase();
  dom.modelSwitcherList.innerHTML = "";
  let totalShown = 0;

  // 1. Local Codex CLI group (when enabled or already detected & signed in)
  const showCodex =
    state.aiSettings.codex.enabled ||
    Boolean(state.codexStatus?.found && state.codexStatus.compatible && state.codexStatus.signedIn);
  if (showCodex) {
    const codexModels = [...(state.codexStatus?.models ?? [])];
    const currentCodexId = state.aiSettings.codex.modelId ?? "";
    if (currentCodexId && !codexModels.some((m) => m.id === currentCodexId)) {
      codexModels.unshift({ id: currentCodexId, displayName: currentCodexId, reasoningEfforts: [] });
    }
    if (codexModels.length === 0) {
      codexModels.push({ id: "gpt-6.2-sol", displayName: "默认模型", reasoningEfforts: [] });
    }
    const matchingCodex = q
      ? codexModels.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.displayName.toLowerCase().includes(q) ||
            "codex".includes(q),
        )
      : codexModels;
    if (matchingCodex.length > 0) {
      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const left = document.createElement("span");
      left.textContent = "本机 Codex CLI（免 Key）";
      const right = document.createElement("span");
      right.className = "switcher-key-badge";
      right.textContent = "本机";
      head.append(left, right);
      dom.modelSwitcherList.appendChild(head);
      for (const m of matchingCodex.slice(0, 12)) {
        const active =
          state.aiSettings.activeEngine === "codex-cli" &&
          state.aiSettings.codex.enabled &&
          (state.aiSettings.codex.modelId === m.id || (!state.aiSettings.codex.modelId && m === matchingCodex[0]));
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitemradio";
        btn.className = "model-switcher-item";
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        const main = document.createElement("div");
        main.className = "model-switcher-item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "model-switcher-item-name";
        nameEl.textContent = m.displayName;
        main.appendChild(nameEl);
        if (m.displayName !== m.id) {
          const idEl = document.createElement("span");
          idEl.className = "model-switcher-item-id";
          idEl.textContent = m.id;
          main.appendChild(idEl);
        }
        btn.appendChild(main);
        if (active) {
          const chk = document.createElement("span");
          chk.className = "model-switcher-check";
          chk.textContent = "✓";
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => void quickSwitchCodexModel(m.id, m.displayName));
        dom.modelSwitcherList.appendChild(btn);
        totalShown++;
      }
    }
  }

  // 2. Local Claude Code CLI group (when enabled or detected & signed in)
  const showClaude =
    Boolean(state.aiSettings.claudeCode?.enabled) ||
    Boolean(state.claudeStatus?.found && state.claudeStatus.compatible && state.claudeStatus.signedIn);
  if (showClaude) {
    const claudeModels: Array<{ id: string; displayName: string }> = [
      ...(state.claudeStatus?.models?.length ? state.claudeStatus.models : FALLBACK_CLAUDE_CODE_MODELS),
    ];
    const currentClaudeId = state.aiSettings.claudeCode?.modelId ?? "";
    if (currentClaudeId && !claudeModels.some((m) => m.id === currentClaudeId)) {
      claudeModels.unshift({ id: currentClaudeId, displayName: currentClaudeId });
    }
    const matchingClaude = q
      ? claudeModels.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.displayName.toLowerCase().includes(q) ||
            "claude".includes(q) ||
            "claude code".includes(q),
        )
      : claudeModels;
    if (matchingClaude.length > 0) {
      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const left = document.createElement("span");
      left.textContent = "本机 Claude Code CLI（免 Key）";
      const right = document.createElement("span");
      right.className = "switcher-key-badge";
      right.textContent = "本机";
      head.append(left, right);
      dom.modelSwitcherList.appendChild(head);
      for (const m of matchingClaude.slice(0, 12)) {
        const active =
          state.aiSettings.activeEngine === "claude-code" &&
          Boolean(state.aiSettings.claudeCode?.enabled) &&
          (state.aiSettings.claudeCode?.modelId === m.id ||
            (!state.aiSettings.claudeCode?.modelId && m === matchingClaude[0]));
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitemradio";
        btn.className = "model-switcher-item";
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        const main = document.createElement("div");
        main.className = "model-switcher-item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "model-switcher-item-name";
        nameEl.textContent = m.displayName;
        main.appendChild(nameEl);
        if (m.displayName !== m.id) {
          const idEl = document.createElement("span");
          idEl.className = "model-switcher-item-id";
          idEl.textContent = m.id;
          main.appendChild(idEl);
        }
        btn.appendChild(main);
        if (active) {
          const chk = document.createElement("span");
          chk.className = "model-switcher-check";
          chk.textContent = "✓";
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => void quickSwitchClaudeCodeModel(m.id, m.displayName));
        dom.modelSwitcherList.appendChild(btn);
        totalShown++;
      }
    }
  }

  // 3. Every configured & enabled BYOK provider (active provider pinned first)
  const configuredPresets = state.byokPresets
    .filter(
      (p) =>
        state.configuredProviders.includes(p.providerId) &&
        state.aiSettings.providers?.[p.providerId]?.enabled !== false,
    )
    .sort((a, b) =>
      a.id === state.aiSettings.byok.presetId && a.providerId === state.aiSettings.byok.providerId
        ? -1
        : b.id === state.aiSettings.byok.presetId && b.providerId === state.aiSettings.byok.providerId
          ? 1
          : 0,
    );

  for (const preset of configuredPresets) {
    const catalog = state.byokModelsByPreset.get(preset.id) ?? getFallbackCatalogForPreset(preset.id);
    const items = [...catalog.models];
    const savedProfile = state.aiSettings.byok.providerProfiles?.[preset.id];
    const preferredId =
      state.aiSettings.byok.presetId === preset.id &&
      state.aiSettings.byok.providerId === preset.providerId
        ? state.aiSettings.byok.modelId
        : savedProfile?.modelId;
    if (preferredId && !items.some((m) => m.id === preferredId)) {
      items.unshift({
        id: preferredId,
        name: preferredId,
        providerId: preset.providerId,
        source: "preset",
      });
    }
    const matching = q
      ? items.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.name.toLowerCase().includes(q) ||
            preset.displayName.toLowerCase().includes(q),
        )
      : items;
    if (matching.length === 0) continue;

    const head = document.createElement("div");
    head.className = "model-switcher-group-title";
    const srcLabel = catalog.source === "live" ? "在线" : catalog.source === "builtin" ? "目录" : "推荐";
    const left = document.createElement("span");
    left.textContent = preset.displayName;
    const right = document.createElement("span");
    right.style.display = "inline-flex";
    right.style.alignItems = "center";
    right.style.gap = "5px";
    const keyBadge = document.createElement("span");
    keyBadge.className = "switcher-key-badge";
    keyBadge.textContent = "已存 Key";
    const countMeta = document.createElement("span");
    countMeta.textContent = `${srcLabel} · ${matching.length}`;
    right.append(keyBadge, countMeta);
    head.append(left, right);
    dom.modelSwitcherList.appendChild(head);

    for (const m of matching.slice(0, 30)) {
      const active =
        state.aiSettings.activeEngine === "pi-byok" &&
        state.aiSettings.byok.providerId === preset.providerId &&
        state.aiSettings.byok.presetId === preset.id &&
        state.aiSettings.byok.modelId === m.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "menuitemradio";
      btn.className = "model-switcher-item";
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      const main = document.createElement("div");
      main.className = "model-switcher-item-main";
      const nameEl = document.createElement("span");
      nameEl.className = "model-switcher-item-name";
      nameEl.textContent = m.name;
      main.appendChild(nameEl);
      if (m.name !== m.id) {
        const idEl = document.createElement("span");
        idEl.className = "model-switcher-item-id";
        idEl.textContent = m.id;
        main.appendChild(idEl);
      }
      btn.appendChild(main);
      if (active) {
        const chk = document.createElement("span");
        chk.className = "model-switcher-check";
        chk.textContent = "✓";
        btn.appendChild(chk);
      }
      btn.addEventListener("click", () => void quickSwitchByokModel(preset, m));
      dom.modelSwitcherList.appendChild(btn);
      totalShown++;
    }
  }

  // 3b. Connected Custom Providers with "llm" capability
  const connectedCustomLlms = getConnectedCustomLlmProviders().sort((a, b) =>
    a.id === state.aiSettings.byok.providerId
      ? -1
      : b.id === state.aiSettings.byok.providerId
        ? 1
        : 0,
  );
  for (const custom of connectedCustomLlms) {
    const discovered = state.customLlmModelsById.get(custom.id);
    const items: Array<{ id: string; name: string }> = [];
    const seenIds = new Set<string>();
    const addModel = (id: string, name?: string) => {
      const trimmed = id.trim();
      if (!trimmed || seenIds.has(trimmed)) return;
      seenIds.add(trimmed);
      items.push({ id: trimmed, name: name?.trim() || trimmed });
    };
    if (state.aiSettings.byok.providerId === custom.id && state.aiSettings.byok.modelId) {
      addModel(state.aiSettings.byok.modelId);
    }
    for (const id of custom.llmModels ?? []) {
      addModel(id);
    }
    for (const m of discovered?.models ?? []) {
      addModel(m.id, m.name);
    }
    if (items.length === 0) continue;

    const matching = q
      ? items.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.name.toLowerCase().includes(q) ||
            custom.displayName.toLowerCase().includes(q) ||
            custom.id.toLowerCase().includes(q),
        )
      : items;
    if (matching.length === 0) continue;

    const head = document.createElement("div");
    head.className = "model-switcher-group-title";
    const left = document.createElement("span");
    left.textContent = custom.displayName;
    const right = document.createElement("span");
    right.style.display = "inline-flex";
    right.style.alignItems = "center";
    right.style.gap = "5px";
    const badge = document.createElement("span");
    badge.className = "switcher-key-badge";
    badge.textContent = state.configuredProviders.includes(custom.id) ? "自定义 · 已存 Key" : "自定义 · 本机免 Key";
    const countMeta = document.createElement("span");
    countMeta.textContent = `${matching.length}`;
    right.append(badge, countMeta);
    head.append(left, right);
    dom.modelSwitcherList.appendChild(head);

    for (const m of matching.slice(0, 30)) {
      const active =
        state.aiSettings.activeEngine === "pi-byok" &&
        state.aiSettings.byok.providerId === custom.id &&
        state.aiSettings.byok.modelId === m.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "menuitemradio";
      btn.className = "model-switcher-item";
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      const main = document.createElement("div");
      main.className = "model-switcher-item-main";
      const nameEl = document.createElement("span");
      nameEl.className = "model-switcher-item-name";
      nameEl.textContent = m.name;
      main.appendChild(nameEl);
      if (m.name !== m.id) {
        const idEl = document.createElement("span");
        idEl.className = "model-switcher-item-id";
        idEl.textContent = m.id;
        main.appendChild(idEl);
      }
      btn.appendChild(main);
      if (active) {
        const chk = document.createElement("span");
        chk.className = "model-switcher-check";
        chk.textContent = "✓";
        btn.appendChild(chk);
      }
      btn.addEventListener("click", () => void quickSwitchCustomLlmModel(custom, m.id, m.name));
      dom.modelSwitcherList.appendChild(btn);
      totalShown++;
    }
  }

  // 4. Unconfigured BYOK providers quick-jump when not searching or matching provider name
  const unconfiguredPresets = state.byokPresets.filter(
    (p) =>
      !state.configuredProviders.includes(p.providerId) &&
      (!q || p.displayName.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)),
  );
  if (unconfiguredPresets.length > 0 && (!q || totalShown === 0)) {
    const head = document.createElement("div");
    head.className = "model-switcher-group-title";
    head.textContent = "连接更多服务商";
    dom.modelSwitcherList.appendChild(head);
    for (const preset of unconfiguredPresets) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "model-switcher-setup-row";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = preset.displayName;
      const hintSpan = document.createElement("span");
      hintSpan.textContent = "去配置 →";
      row.append(nameSpan, hintSpan);
      row.addEventListener("click", () => {
        closeModelSwitcher();
        void openAiSettingsModal("providers", undefined, { expandProviderId: preset.providerId });
      });
      dom.modelSwitcherList.appendChild(row);
    }
  }

  if (totalShown === 0 && unconfiguredPresets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "model-switcher-empty";
    empty.textContent = q ? "未找到匹配的模型" : "尚未配置可用模型，点击右上角「设置」添加";
    dom.modelSwitcherList.appendChild(empty);
  }
}

function renderCodexStatusBox(initial?: { modelId: string; allowedMcpServers: readonly string[] }): void {
  const modelId = initial?.modelId ??
    (state.codexModelEdited ? dom.selCodexModel.value : state.aiSettings.codex.modelId ?? "");
  const renderedMcp = initial ? [] : [...dom.codexMcpList.querySelectorAll<HTMLInputElement>("input")];
  const selectedMcp = new Set(initial?.allowedMcpServers ?? renderedMcp.filter((el) => el.checked).map((el) => el.value));
  const st = state.codexStatus;
  if (!st) {
    dom.codexStatusTitle.textContent = "正在检测本机 Codex CLI…";
    dom.codexStatusDetail.textContent = "自动复用本机已登录的 Codex / ChatGPT 订阅，绝不读取或复制凭据。";
  } else if (!st.found) {
    dom.codexStatusTitle.textContent = "未检测到本机 Codex CLI";
    dom.codexStatusDetail.textContent = st.diagnostic ?? "请先安装 Codex 桌面端或 npm i -g @openai/codex。";
  } else if (!st.compatible) {
    dom.codexStatusTitle.textContent = `检测到 Codex ${st.version ?? ""}（协议不兼容）`;
    dom.codexStatusDetail.textContent = st.diagnostic ?? "请升级 Codex CLI 后点击重新检测。";
  } else if (!st.signedIn) {
    dom.codexStatusTitle.textContent = `已检测到 Codex ${st.version ?? ""}（待登录）`;
    dom.codexStatusDetail.textContent = st.diagnostic ?? "请在终端执行 `codex login` 登录后点击重新检测。";
  } else {
    dom.codexStatusTitle.textContent = `已就绪 · Codex ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`;
    dom.codexStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length} 个模型 · 支持原生自动生图`;
  }

  dom.selCodexModel.innerHTML = "";
  const models = [...(st?.models ?? [])];
  if (modelId && !models.some((model) => model.id === modelId)) {
    models.unshift({ id: modelId, displayName: modelId, reasoningEfforts: [] });
  }
  if (!models.length) models.push({ id: "gpt-6.2-sol", displayName: "默认模型", reasoningEfforts: [] });
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.displayName} (${m.id})`;
    dom.selCodexModel.appendChild(opt);
  }
  if (modelId) dom.selCodexModel.value = modelId;

  const caps = st?.capabilities;
  const capLabels: string[] = [];
  if (caps?.apps) capLabels.push("Apps");
  if (caps?.hooks) capLabels.push("Hooks");
  if (caps?.multiAgent) capLabels.push("Multi-Agent");
  dom.codexCapabilitiesBadge.textContent = capLabels.length ? capLabels.join(" · ") : "标准能力";

  const allNames = Array.from(new Set([
    ...(st?.discoveredMcpServers ?? []), ...renderedMcp.map((el) => el.value), ...selectedMcp,
  ]));
  dom.codexMcpList.innerHTML = "";
  if (allNames.length === 0) {
    const empty = document.createElement("span");
    empty.className = "agent-muted";
    empty.textContent = "未在本机 Codex 配置中发现外部 MCP 服务器（所有外部 MCP 默认保持关闭）。";
    dom.codexMcpList.appendChild(empty);
  } else {
    for (const name of allNames) {
      const lbl = document.createElement("label");
      lbl.className = "codex-mcp-item";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = name;
      cb.checked = selectedMcp.has(name);
      cb.disabled = state.aiModalProjectId === null;
      const txt = document.createElement("span");
      txt.textContent = name;
      lbl.append(cb, txt);
      dom.codexMcpList.appendChild(lbl);
    }
  }
  updateSettingsNavBadges();
}

async function probeCodexSettings(forceRefresh = false): Promise<void> {
  const sequence = ++state.codexProbeSequence;
  const binaryPath = dom.inpCodexBinary.value.trim();
  dom.codexStatusTitle.textContent = "正在检测本机 Codex CLI…";
  const isCurrent = () => sequence === state.codexProbeSequence &&
    dom.aiSettingsModal.classList.contains("open") && dom.inpCodexBinary.value.trim() === binaryPath;
  try {
    const status = await desktop.probeCodexStatus({
      ...(binaryPath ? { binaryPath } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (!isCurrent()) return;
    state.codexStatus = status;
    renderCodexStatusBox();
    if (state.aiModalTab === "providers") renderProvidersPanel();
  } catch (err) {
    if (!isCurrent()) return;
    dom.codexStatusTitle.textContent = "检测失败";
    dom.codexStatusDetail.textContent = err instanceof Error ? err.message : String(err);
  }
}

function renderClaudeEffortPills(): void {
  for (const btn of dom.claudeEffortPills.querySelectorAll<HTMLButtonElement>("[data-claude-effort]")) {
    const val = btn.dataset.claudeEffort ?? "";
    const active = state.claudeEffortDraft === val;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  }
}

function renderClaudeCodeStatusBox(initialModelId?: string): void {
  const modelId =
    initialModelId ??
    (state.claudeModelEdited ? dom.selClaudeModel.value : state.aiSettings.claudeCode?.modelId ?? "");
  const st = state.claudeStatus;
  if (!st) {
    dom.claudeStatusTitle.textContent = "正在检测本机 Claude Code CLI…";
    dom.claudeStatusDetail.textContent = "自动检测本机 `claude` CLI 版本与登录状态，绝不读取或复制凭据。";
  } else if (!st.found) {
    dom.claudeStatusTitle.textContent = "未检测到本机 Claude Code CLI";
    dom.claudeStatusDetail.textContent =
      st.diagnostic ?? "请先安装 Claude Code CLI（npm i -g @anthropic-ai/claude-code），或下方填写自定义路径。";
  } else if (!st.compatible) {
    dom.claudeStatusTitle.textContent = `检测到 Claude Code ${st.version ?? ""}（协议不兼容）`;
    dom.claudeStatusDetail.textContent = st.diagnostic ?? "请升级 Claude Code CLI 后点击重新检测。";
  } else if (!st.signedIn) {
    dom.claudeStatusTitle.textContent = `已检测到 Claude Code ${st.version ?? ""}（待登录）`;
    dom.claudeStatusDetail.textContent = st.diagnostic ?? "请在终端执行 `claude login` 登录后点击重新检测。";
  } else {
    const acct = [st.accountEmail, st.subscriptionType].filter(Boolean).join(" · ");
    dom.claudeStatusTitle.textContent = `已就绪 · Claude Code ${st.version ?? ""}${acct ? ` (${acct})` : ""}`;
    dom.claudeStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length || FALLBACK_CLAUDE_CODE_MODELS.length} 个可用模型`;
  }

  dom.selClaudeModel.innerHTML = "";
  const models: Array<{ id: string; displayName: string }> = [
    ...(st?.models?.length ? st.models : FALLBACK_CLAUDE_CODE_MODELS),
  ];
  if (modelId && !models.some((m) => m.id === modelId)) {
    models.unshift({ id: modelId, displayName: modelId });
  }
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
    dom.selClaudeModel.appendChild(opt);
  }
  if (modelId) dom.selClaudeModel.value = modelId;
  renderClaudeEffortPills();
  updateSettingsNavBadges();
}

async function probeClaudeCodeSettings(forceRefresh = false): Promise<void> {
  if (typeof desktop.probeClaudeCodeStatus !== "function") {
    dom.claudeStatusTitle.textContent = "当前宿主暂未启用 Claude Code CLI 检测";
    return;
  }
  const sequence = ++state.claudeProbeSequence;
  const binaryPath = dom.inpClaudeBinary.value.trim();
  dom.claudeStatusTitle.textContent = "正在检测本机 Claude Code CLI…";
  const isCurrent = () =>
    sequence === state.claudeProbeSequence &&
    dom.aiSettingsModal.classList.contains("open") &&
    dom.inpClaudeBinary.value.trim() === binaryPath;
  try {
    const status = await desktop.probeClaudeCodeStatus({
      ...(binaryPath ? { binaryPath } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    if (!isCurrent()) return;
    state.claudeStatus = status;
    renderClaudeCodeStatusBox();
    if (state.aiModalTab === "providers") renderProvidersPanel();
  } catch (err) {
    if (!isCurrent()) return;
    dom.claudeStatusTitle.textContent = "检测失败";
    dom.claudeStatusDetail.textContent = err instanceof Error ? err.message : String(err);
  }
}

let aiSettingsOpenSequence = 0;
let aiSettingsInteraction = 0;

function defaultAgentSettingsTab(): AiEngineMode {
  if (isAiReady()) return state.aiSettings.activeEngine;
  const codex = state.codexStatus;
  if (codex?.found && codex.compatible && codex.signedIn) return "codex-cli";
  const claude = state.claudeStatus;
  if (claude?.found && claude.compatible && claude.signedIn) return "claude-code";
  return "pi-byok";
}

async function openAiSettingsModal(
  preferredTarget?: LegacySettingsModalTarget,
  preferredByokPreset?: ByokPresetId,
  opts?: {
    providerFilter?: ProviderCapabilityFilter;
    expandProviderId?: string;
  },
): Promise<void> {
  const request = ++aiSettingsOpenSequence;
  const explicitEngine = preferredTarget === "pi-byok" || preferredTarget === "codex-cli" || preferredTarget === "claude-code"
    ? preferredTarget : undefined;
  const target = explicitEngine ? "agent" : (preferredTarget as SettingsModalTab | undefined) ?? "agent";
  el("settings-context-hint").textContent = opts?.providerFilter === "image"
    ? "连接支持图片生成的服务商，再为素材槽生成候选贴图。"
    : opts?.providerFilter === "audio"
      ? "连接支持语音合成的服务商，再生成和试听配音。"
      : target === "agent"
        ? "选择用于对话改游的引擎。你可以使用 API Key，或登录已安装的本机 CLI。"
        : "管理 AI 对话、生图、配音与本地游戏引擎";
  if (dom.aiSettingsModal.classList.contains("open")) {
    if (opts?.providerFilter) state.providerFilter = opts.providerFilter;
    if (opts?.expandProviderId) state.expandedProviderId = opts.expandProviderId;
    if (explicitEngine) state.agentEngineTab = explicitEngine;
    setAiModalTab(target);
    return;
  }
  await refreshAiConfiguration();
  if (request !== aiSettingsOpenSequence) return;
  dom.selByokPreset.innerHTML = "";
  for (const p of state.byokPresets) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.displayName;
    dom.selByokPreset.appendChild(opt);
  }

  // Seed working profile drafts from all saved per-provider profiles without losing any provider!
  state.byokProfileDrafts = {};
  if (state.aiSettings.byok.providerProfiles) {
    for (const [k, v] of Object.entries(state.aiSettings.byok.providerProfiles)) {
      state.byokProfileDrafts[k] = { ...v };
    }
  }
  const activeProfileKey = resolveByokProfileStorageKey(state.aiSettings.byok);
  state.byokProfileDrafts[activeProfileKey] = {
    ...state.byokProfileDrafts[activeProfileKey],
    modelId: state.aiSettings.byok.modelId,
    ...(state.aiSettings.byok.baseUrl ? { baseUrl: state.aiSettings.byok.baseUrl } : {}),
    ...(state.aiSettings.byok.apiProtocol ? { apiProtocol: state.aiSettings.byok.apiProtocol } : {}),
    ...(state.aiSettings.byok.thinkingLevel ? { thinkingLevel: state.aiSettings.byok.thinkingLevel } : {}),
  };

  const targetPreset: ByokPresetId =
    preferredByokPreset && state.byokPresets.some((p) => p.id === preferredByokPreset)
      ? preferredByokPreset
      : state.aiSettings.byok.presetId;
  dom.selByokPreset.value = targetPreset;
  dom.inpByokSecret.value = "";
  dom.byokTestStatus.textContent = "";
  state.byokModelSearch = "";
  dom.inpByokModelSearch.value = "";
  renderByokPresetFields(targetPreset, false);

  dom.chkCodexEnabled.checked = state.aiSettings.codex.enabled;
  dom.chkCodexImage.checked = state.aiSettings.codex.imageGenerationEnabled;
  dom.selCodexEffort.value = state.aiSettings.codex.reasoningEffort ?? "";
  dom.inpCodexBinary.value = state.aiSettings.codex.binaryPath ?? "";
  dom.selCodexWebSearch.value = state.aiSettings.codex.webSearchMode ?? "cached";
  const projectId = state.snapshot?.project.projectId ?? null;
  state.aiModalProjectId = projectId;
  state.codexModelEdited = false;
  const projectPermissions = projectId && Object.hasOwn(state.aiSettings.codex.projectPermissions, projectId)
    ? state.aiSettings.codex.projectPermissions[projectId]
    : undefined;
  dom.selCodexNetwork.value = projectPermissions?.shellNetworkMode ?? "disabled";
  dom.selCodexNetwork.disabled = projectId === null;

  const cc: NonNullable<AiSettings["claudeCode"]> =
    state.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
  dom.chkClaudeEnabled.checked = Boolean(cc.enabled);
  dom.selClaudePermission.value = cc.permissionMode ?? "acceptEdits";
  dom.inpClaudeBinary.value = cc.binaryPath ?? "";
  state.claudeEffortDraft = cc.effort ?? "";
  state.claudeModelEdited = false;
  renderClaudeCodeStatusBox(cc.modelId ?? "");
  dom.inpGlobalCustomInstructions.value = state.aiSettings.customInstructions ?? "";
  dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;

  if (opts?.providerFilter) {
    state.providerFilter = opts.providerFilter;
  } else if (target === "providers") {
    state.providerFilter = "all";
  }
  state.expandedProviderId = opts?.expandProviderId ?? null;
  state.providerAddOpen = false;
  resetCustomProviderAddForm();

  state.agentEngineTab = explicitEngine ?? defaultAgentSettingsTab();
  dom.aiSettingsModal.classList.add("open");
  dom.aiSettingsModal.setAttribute("aria-hidden", "false");
  renderCodexStatusBox({
    modelId: state.aiSettings.codex.modelId ?? "",
    allowedMcpServers: projectPermissions?.allowedMcpServers ?? [],
  });
  setAiModalTab(target);
  const interaction = aiSettingsInteraction;
  const selectReadyEngine = () => {
    if (request !== aiSettingsOpenSequence || explicitEngine || interaction !== aiSettingsInteraction || isAiReady()) return;
    const engine = defaultAgentSettingsTab();
    if (engine !== state.agentEngineTab) setAgentEngineTab(engine);
  };
  void probeCodexSettings().then(selectReadyEngine);
  void probeClaudeCodeSettings().then(selectReadyEngine);
}

function closeAiSettingsModal(): void {
  aiSettingsOpenSequence++;
  state.codexProbeSequence++;
  state.claudeProbeSequence++;
  state.aiModalProjectId = null;
  dom.aiSettingsModal.classList.remove("open");
  dom.aiSettingsModal.setAttribute("aria-hidden", "true");
  dom.inpByokSecret.value = "";
  if (state.openAssetGenSlotId) renderAssetsPanel();
}

let localTuningPending = false;

async function handleComposerSubmit(): Promise<void> {
  const draft = dom.composerInput.value;
  const rawInput = draft.trim();
  const attachments = [...state.composerAttachments];
  if (!rawInput && attachments.length === 0) return;
  const snap = getTurnReadyProject();
  if (!snap) return;
  if (localTuningPending) {
    showToast("正在等待舞台确认调参");
    return;
  }
  const raw = rawInput || "请参考我附上的参考图片来调整当前游戏。";
  const selectedObj = state.selectedObject;
  let accepted = false;
  const onStarted = () => {
    if (accepted || state.snapshot?.projectSessionId !== snap.projectSessionId) return;
    accepted = true;
    if (dom.composerInput.value === draft) {
      dom.composerInput.value = "";
      closeSkillMentionPopover();
    }
    state.composerAttachments = state.composerAttachments.filter((item) => !attachments.includes(item));
    renderComposerAttachments();
    if (state.selectedObject === selectedObj && selectedObj) clearSelectionUi();
    const ctxPrefix = selectedObj ? `[${selectedObj.label}] ` : "";
    addNote("user", `${ctxPrefix}${raw}`, {
      ...(attachments.length ? { userAttachments: attachments } : {}),
    });
  };

  // If a real AI engine (BYOK API Key, Codex CLI, or Claude Code CLI) is configured, run a full verified AI turn!
  if (isAiReady()) {
    const selectedRef: StableObjectRef | undefined = selectedObj
      ? {
          sceneId: selectedObj.sceneId ?? stage.getCurrentPreview()?.sceneId ?? "cove-main",
          objectId: selectedObj.objectId,
          label: selectedObj.label,
          kind:
            selectedObj.kind === "player" ||
            selectedObj.kind === "enemy" ||
            selectedObj.kind === "npc" ||
            selectedObj.kind === "prop" ||
            selectedObj.kind === "ui" ||
            selectedObj.kind === "fx" ||
            selectedObj.kind === "platform" ||
            selectedObj.kind === "pickup"
              ? selectedObj.kind
              : "prop",
        }
      : undefined;
    const turnOpts = {
      ...(selectedRef ? { selectedObject: selectedRef } : {}),
      ...(attachments.length > 0 ? { userAttachments: attachments } : {}),
      onStarted,
    };
    if (state.composerMode === "plan") {
      await runAiPlanTurn(raw, turnOpts);
    } else {
      await runAiAgentTurn(raw, turnOpts);
    }
    return;
  }

  if (state.composerMode === "plan") {
    showPlanConnectionPrompt();
    return;
  }

  if (snap.config && attachments.length === 0 && !selectedObj) {
    const specs = snap.config.specs;
    const patch = parseZeroKeyTuning(raw, specs, state.draftValues);
    const keys = Object.keys(patch);
    if (keys.length) {
      const preview = stage.getCurrentPreview();
      if (!preview || stage.getBridgeMode() !== "connected" || state.aiPreviewPending) {
        showToast("打开可调参的试玩舞台后再试，已保留输入。");
        return;
      }
      const before = { ...state.draftValues };
      localTuningPending = true;
      try {
        const ack = await stage.bridge.tune(patch);
        if (!isCurrentWorkspaceRevision(snap) || stage.getCurrentPreview() !== preview ||
            stage.getAbState()?.active || state.projectSwitching || isAnyWriteRunning() || isSyncPendingSnapshot(snap)) return;
        const applied = specs.filter(({ key }) => ack?.appliedKeys.includes(key) && before[key] === state.draftValues[key]);
        if (!applied.length) {
          showToast("舞台未确认这次调参，已保留输入。");
          return;
        }
        if (applied.length === keys.length) onStarted();
        const explanation = applied.map((spec) => {
          const value = ack!.tuning![spec.key]!;
          setDraftParam(spec.key, value);
          return `${spec.label} → ${formatSpecValue(value, spec.type === "number" ? spec.unit : undefined)}`;
        });
        updateStatusChrome();
        renderTuningPanel();
        addNote("agent", `已即时热调：${explanation.join("，")}。`, {
          subtext: applied.length === keys.length
            ? "可以继续试玩，满意后保存为新版本。"
            : "其余参数尚未确认，已保留输入。",
        });
      } finally {
        localTuningPending = false;
      }
      return;
    }
  }

  addNote(
    "agent",
    isBlankUninitializedProject(snap)
      ? "当前空白项目尚未连接 AI 引擎：请先连接 API Key、本机 Codex 或 Claude Code CLI，再让我从零生成游戏；也可以切到「代码」标签直接编写。"
      : "尚未连接 AI 引擎：你可以直接拖动下方滑条微调手感，或一键连接本机 Codex / Claude Code CLI / 自有 API Key。",
    {
      actionLabel: "连接 AI 引擎",
      onAction: () => void openAiSettingsModal(),
    },
  );
}

function wireEvents(): void {
  dom.btnThemeToggle.addEventListener("click", () => {
    void applyTheme(state.theme === "dark" ? "light" : "dark").catch((err) => {
      showToast(`主题切换失败：${err instanceof Error ? err.message : String(err)}`);
    });
  });

  dom.btnWelcomeStart.addEventListener("click", () => void openNewProjectModal(undefined, "template"));
  dom.btnWelcomeNew.addEventListener("click", () => void openNewProjectModal(undefined, "blank"));
  dom.btnWelcomeHub.addEventListener("click", () => openProjectsHub());
  dom.btnWelcomeSeeAll.addEventListener("click", () => openProjectsHub());
  dom.btnWelcomeAi.addEventListener("click", () => void openAiSettingsModal());
  dom.btnWelcomeAiPill.addEventListener("click", () => void openAiSettingsModal());
  for (const card of dom.welcomeQuickTemplates.querySelectorAll<HTMLButtonElement>("[data-quick-skeleton]")) {
    card.addEventListener("click", () => {
      const engineId = (card.dataset.quickEngine as "phaser-2d" | "three-3d" | "godot-4" | undefined) ?? "phaser-2d";
      const skeletonId = card.dataset.quickSkeleton ?? "sunlit-cove";
      const name = card.dataset.quickName ?? "Sunlit Cove";
      void startZeroKeyQuickStart({ engineId, skeletonId, name });
    });
  }
  for (const btn of dom.assetsCatPills.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.assetsCat as "all" | "visual" | "audio" | "model3d" | undefined;
      if (!next) return;
      state.assetsCategory = next;
      applyAssetsCategoryFilter();
    });
  }
  for (const chip of dom.blankIdeaChips.querySelectorAll<HTMLButtonElement>("[data-blank-idea]")) {
    chip.addEventListener("click", () => {
      const idea = chip.dataset.blankIdea?.trim();
      if (!idea) return;
      dom.composerInput.value = idea;
      dom.composerInput.focus();
      dom.composerInput.setSelectionRange(idea.length, idea.length);
      if (!isAiReady()) {
        showToast("已填入想法！请先点左下角连接 AI 引擎即可发送生成", 3400);
      } else {
        showToast("已填入想法，按回车即可让 AI 开始制作！", 2600);
      }
    });
  }
  dom.btnRailHub.addEventListener("click", () => openProjectsHub());
  dom.btnRailNew.addEventListener("click", () => void openNewProjectModal());
  dom.btnRailAiSettings.addEventListener("click", () => void openAiSettingsModal());
  dom.btnComposerAi.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!hasAnySwitcherCandidate()) {
      void openAiSettingsModal();
      return;
    }
    if (state.modelSwitcherOpen) closeModelSwitcher();
    else openModelSwitcher();
  });
  dom.btnSwitcherOpenSettings.addEventListener("click", () => {
    closeModelSwitcher();
    void openAiSettingsModal("agent");
  });
  dom.btnSwitcherRefresh.addEventListener("click", () => {
    for (const preset of state.byokPresets) {
      if (state.configuredProviders.includes(preset.providerId)) {
        void loadByokModelsForPreset(preset.id, { forceRefresh: true, silent: true });
      }
    }
    for (const custom of getConnectedCustomLlmProviders()) {
      void loadCustomLlmModels(custom, { forceRefresh: true });
    }
    if (state.aiSettings.codex.enabled) {
      void desktop.probeCodexStatus({ forceRefresh: true }).then((st) => {
        state.codexStatus = st;
        if (state.modelSwitcherOpen) renderModelSwitcherList();
        updateAiFooterChrome();
      }).catch(() => {});
    }
    if (typeof desktop.probeClaudeCodeStatus === "function") {
      void desktop.probeClaudeCodeStatus({ forceRefresh: true }).then((st) => {
        state.claudeStatus = st;
        if (state.modelSwitcherOpen) renderModelSwitcherList();
        updateAiFooterChrome();
      }).catch(() => {});
    }
    showToast("正在刷新在线与本机模型列表…");
  });

  // One-Click Context Compact & New Chat Session
  dom.btnChatCompact.addEventListener("click", () => void handleCompactChatSession());
  dom.btnChatNew.addEventListener("click", () => void handleResetChatSession());

  // Composer Reference Image Paste / Drag-and-Drop / Attach
  dom.btnComposerAttach.addEventListener("click", () => {
    dom.inpComposerFile.value = "";
    dom.inpComposerFile.click();
  });
  dom.inpComposerFile.addEventListener("change", () => {
    const files = dom.inpComposerFile.files ? Array.from(dom.inpComposerFile.files) : [];
    if (files.length > 0) {
      void addComposerImageFiles(files);
    }
    dom.inpComposerFile.value = "";
  });
  dom.composerBox.addEventListener("paste", (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      ev.preventDefault();
      void addComposerImageFiles(imageFiles);
    }
  });
  dom.composerBox.addEventListener("dragover", (ev) => {
    if (ev.dataTransfer?.types && Array.from(ev.dataTransfer.types).includes("Files")) {
      ev.preventDefault();
      dom.composerBox.classList.add("drag-over");
    }
  });
  dom.composerBox.addEventListener("dragleave", (ev) => {
    if (!dom.composerBox.contains(ev.relatedTarget as Node | null)) {
      dom.composerBox.classList.remove("drag-over");
    }
  });
  dom.composerBox.addEventListener("drop", (ev) => {
    dom.composerBox.classList.remove("drag-over");
    const files = ev.dataTransfer?.files ? Array.from(ev.dataTransfer.files) : [];
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (images.length > 0) {
      ev.preventDefault();
      void addComposerImageFiles(images);
    }
  });
  dom.inpSwitcherSearch.addEventListener("input", () => {
    state.modelSwitcherSearch = dom.inpSwitcherSearch.value;
    renderModelSwitcherList();
  });
  dom.modelSwitcherPopover.addEventListener("click", (ev) => {
    ev.stopPropagation();
  });
  document.addEventListener("click", (ev) => {
    if (!state.modelSwitcherOpen) return;
    const target = ev.target as Node | null;
    if (target && !dom.modelSwitcherPopover.contains(target) && !dom.btnComposerAi.contains(target)) {
      closeModelSwitcher();
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.modelSwitcherOpen) {
      closeModelSwitcher();
    }
  });

  const openPickerFlow = async () => {
    const picked = await desktop.pickProjectDirectory();
    if (!picked.canceled) {
      closeProjectsHub();
      await openProjectByPath(picked.path);
    }
  };
  dom.btnWelcomeOpen.addEventListener("click", () => void openPickerFlow());
  dom.btnRailOpen.addEventListener("click", () => void openPickerFlow());
  dom.btnOpenProjectTop.addEventListener("click", () => openProjectsHub());

  // Projects Hub events
  dom.btnCloseHubModal.addEventListener("click", () => closeProjectsHub());
  dom.projectsHubModal.addEventListener("click", (e) => {
    if (e.target === dom.projectsHubModal) closeProjectsHub();
  });
  dom.btnHubOpenFolder.addEventListener("click", () => void openPickerFlow());
  dom.btnHubNewProject.addEventListener("click", () => void openNewProjectModal());
  dom.hubSearchInput.addEventListener("input", () => {
    state.hubSearch = dom.hubSearchInput.value;
    renderProjectsHubGrid();
  });
  for (const pill of dom.hubFilterPills.querySelectorAll<HTMLButtonElement>(".filter-pill")) {
    pill.addEventListener("click", () => {
      const f = pill.dataset.engineFilter as "all" | "phaser-2d" | "three-3d" | "godot-4" | undefined;
      if (!f) return;
      state.hubEngineFilter = f;
      for (const b of dom.hubFilterPills.querySelectorAll<HTMLButtonElement>(".filter-pill")) {
        b.classList.toggle("active", b === pill);
      }
      renderProjectsHubGrid();
    });
  }
  dom.hubSortSelect.addEventListener("change", () => {
    state.hubSort = dom.hubSortSelect.value as "updated" | "name" | "size";
    renderProjectsHubGrid();
  });

  // New Project Modal events
  dom.btnCloseNewProjModal.addEventListener("click", () => closeNewProjectModal());
  dom.btnCancelNewProj.addEventListener("click", () => closeNewProjectModal());
  dom.newProjectModal.addEventListener("click", (e) => {
    if (e.target === dom.newProjectModal) closeNewProjectModal();
  });
  dom.inpNewProjName.addEventListener("input", () => {
    state.newProjNameEdited = true;
  });
  for (const btn of dom.newProjStarterGrid.querySelectorAll<HTMLButtonElement>("[data-starter-mode]")) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.starterMode === "template" ? "template" : "blank";
      state.newProjStarterMode = mode;
      if (mode === "template") state.newProjTemplateFilter = "all";
      if (!state.newProjNameEdited) {
        dom.inpNewProjName.value = getDefaultNewProjectName(
          state.newProjEngineId,
          mode,
          state.newProjSkeletonId,
        );
      }
      renderNewProjectEngineCards();
    });
  }
  dom.btnBlankStartAi.addEventListener("click", () => {
    if (!isAiReady()) {
      void openAiSettingsModal("agent");
      return;
    }
    setComposerMode("execute");
    dom.composerInput.focus();
  });
  dom.btnBlankStartPlan.addEventListener("click", () => {
    if (!isAiReady()) {
      void openAiSettingsModal("agent");
      return;
    }
    setComposerMode("plan");
    dom.composerInput.focus();
  });
  dom.btnBlankOpenCode.addEventListener("click", () => {
    setActiveTab("code");
  });
  dom.radLocManaged.addEventListener("change", () => {
    state.newProjUseCustomDir = false;
    updateNewProjectLocationUi();
  });
  dom.radLocCustom.addEventListener("change", () => {
    state.newProjUseCustomDir = true;
    updateNewProjectLocationUi();
  });
  dom.btnPickNewProjDir.addEventListener("click", async () => {
    const picked = await desktop.pickProjectDirectory();
    if (!picked.canceled) {
      state.newProjCustomDir = picked.path;
      updateNewProjectLocationUi();
    }
  });
  dom.btnConfirmNewProj.addEventListener("click", () => void handleCreateProjectFromModal());

  // CAS Cache Cleanup inside Environment Popover
  dom.btnBridgePruneCache.addEventListener("click", () => void handlePruneProjectCache());

  // Godot 4 Stage & Settings actions
  dom.btnOpenInGodot.addEventListener("click", () => void handleOpenProjectInGodot());
  dom.btnGodotSetup.addEventListener("click", () => void openAiSettingsModal("godot-4"));
  dom.btnGodotStageConfig.addEventListener("click", () => void openAiSettingsModal("godot-4"));
  dom.btnGodotStageInstall.addEventListener("click", () => void handleStartGodotTemplateInstall());
  dom.btnGodotStageCancel.addEventListener("click", () => void handleCancelGodotTemplateInstall());
  dom.btnGodotStageRebuild.addEventListener("click", () => {
    if (state.snapshot && !isAnyWriteRunning()) {
      void runBackgroundV1Bootstrap(state.snapshot);
    }
  });
  dom.btnGodotRecheck.addEventListener("click", () => {
    void refreshGodotStatus(dom.inpGodotPath.value.trim() || undefined);
  });
  dom.btnGodotPick.addEventListener("click", async () => {
    const picked = await desktop.pickGodotExecutable();
    if (!picked.canceled) {
      dom.inpGodotPath.value = picked.path;
      const st = await saveGodotPath(picked.path);
      if (!st) return;
      showToast(st.found ? `已关联 Godot ${st.version ?? ""}` : "已保存路径，但未检测到有效 Godot 4");
    }
  });
  dom.btnGodotSavePath.addEventListener("click", async () => {
    try {
      const st = await saveGodotPath(dom.inpGodotPath.value.trim());
      if (!st) return;
      showToast(st.found ? `已应用 Godot ${st.version ?? ""}` : "已更新路径配置");
    } catch (err) {
      showToast(`保存 Godot 路径失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
  dom.btnGodotInstallTpl.addEventListener("click", () => void handleStartGodotTemplateInstall());
  dom.btnGodotCancelTpl.addEventListener("click", () => void handleCancelGodotTemplateInstall());

  dom.verBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setStageMoreOpen(false);
    dom.bridgePopover.classList.remove("open");
    dom.exportPopover.classList.remove("open");
    renderVersionPopover();
    dom.verPopover.classList.toggle("open");
  });
  dom.bridgeIcon.addEventListener("click", (e) => {
    e.stopPropagation();
    setStageMoreOpen(false);
    dom.verPopover.classList.remove("open");
    dom.exportPopover.classList.remove("open");
    dom.bridgePopover.classList.toggle("open");
    if (dom.bridgePopover.classList.contains("open")) {
      void refreshStorageUsage();
    }
  });
  document.addEventListener("click", (e) => {
    const target = e.target as Node | null;
    if (target && !dom.verPopover.contains(target) && target !== dom.verBtn) {
      dom.verPopover.classList.remove("open");
    }
    if (target && !dom.bridgePopover.contains(target) && target !== dom.bridgeIcon) {
      dom.bridgePopover.classList.remove("open");
    }
    if (target && !dom.exportPopover.contains(target) && target !== dom.btnExportZip) {
      dom.exportPopover.classList.remove("open");
    }
    if (target && !dom.stageMorePopover.contains(target) && !dom.btnStageMore.contains(target)) {
      setStageMoreOpen(false);
    }
  });

  // Global Escape modal dismiss & Cmd+Z / Ctrl+Z quick rollback to previous revision when not editing text
  window.addEventListener("beforeunload", () => {
    stopGodotInstallPolling();
    cancelStageRecording();
  });
  window.addEventListener("resize", () => setStageMoreOpen(false));
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && state.stageFullscreen) {
      setStageFullscreen(false);
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (state.stageFullscreen) {
        setStageFullscreen(false);
        return;
      }
      if (dom.lanPreviewModal.classList.contains("open")) {
        closeLanPreviewModal();
        return;
      }
      if (dom.newProjectModal.classList.contains("open")) {
        closeNewProjectModal();
        return;
      }
      if (dom.projectsHubModal.classList.contains("open")) {
        closeProjectsHub();
        return;
      }
      if (dom.assetLightboxModal.classList.contains("open")) {
        closeAssetLightbox();
        return;
      }
      if (dom.aiSettingsModal.classList.contains("open")) {
        closeAiSettingsModal();
        return;
      }
      if (dom.exportPopover.classList.contains("open")) {
        dom.exportPopover.classList.remove("open");
        return;
      }
      if (dom.stageMorePopover.classList.contains("open")) {
        setStageMoreOpen(false);
        dom.btnStageMore.focus();
        return;
      }
    }
    const target = ev.target as HTMLElement | null;
    const isEditable =
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable ||
        Boolean(target.closest(".cm-editor")));
    if (isEditable) return;
    if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && ev.key.toLowerCase() === "z") {
      const snap = state.snapshot;
      const curRev = snap?.revisions.find((r) => r.revision === snap.pointers.previewRev);
      if (curRev?.parentRevision && !isAnyWriteRunning() && !stage.getAbState()?.active) {
        ev.preventDefault();
        void handleRollback(curRev.parentRevision);
      }
    }
  });

  for (const tabBtn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
    tabBtn.addEventListener("click", () => {
      const tab = tabBtn.dataset.tab as WorkbenchTab | undefined;
      if (tab) setActiveTab(tab);
    });
  }

  dom.btnQuickReset.addEventListener("click", () => void handleResetDraft());
  dom.btnFullReset.addEventListener("click", () => void handleResetDraft());
  dom.btnQuickSave.addEventListener("click", () => void handleSaveTuning());
  dom.btnFullSave.addEventListener("click", () => void handleSaveTuning());

  dom.btnAddGuardrail.addEventListener("click", () => {
    const stmt = dom.guardrailNewInput.value.trim();
    if (!stmt || !state.snapshot || state.snapshot.pointers.previewRev === null) return;
    dom.guardrailNewInput.value = "";
    const cur = state.snapshot.constraints?.lockedRules ?? [];
    const next: LockedRule[] = [
      ...cur,
      {
        id: `pin-${Date.now().toString(36)}`,
        statement: stmt,
        lockedAtRevision: state.snapshot.pointers.previewRev,
        category: "rule",
      },
    ];
    void handleUpdateLockedRules(next);
  });

  dom.inpProjectCustomInstructions.addEventListener("input", () => {
    dom.projectInstructionsCount.textContent = `${dom.inpProjectCustomInstructions.value.length} / 4000`;
  });
  dom.btnSaveProjectInstructions.addEventListener("click", () => {
    if (!state.snapshot) return;
    const rules = state.snapshot.constraints?.lockedRules ?? [];
    void handleUpdateLockedRules(rules, dom.inpProjectCustomInstructions.value.trim());
  });

  dom.inpGlobalCustomInstructions.addEventListener("input", () => {
    dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
  });
  dom.btnSaveGlobalInstructions.addEventListener("click", async () => {
    dom.btnSaveGlobalInstructions.disabled = true;
    try {
      const trimmed = dom.inpGlobalCustomInstructions.value.trim();
      state.aiSettings = await desktop.saveAiSettings({ customInstructions: trimmed });
      dom.inpGlobalCustomInstructions.value = state.aiSettings.customInstructions ?? "";
      dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
      showToast(trimmed ? "已保存全局创作指令（立即对新对话生效）" : "已清空全局创作指令");
    } catch (err) {
      showToast(`保存全局指令失败：${err instanceof Error ? err.message : String(err)}`, 3600);
    } finally {
      dom.btnSaveGlobalInstructions.disabled = false;
    }
  });

  dom.diffFromSelect.addEventListener("change", () => {
    const val = dom.diffFromSelect.value;
    state.diffCompareFromRev = val ? Number(val) : null;
    void refreshDiffPanel();
  });
  dom.diffToSelect.addEventListener("change", () => {
    const val = dom.diffToSelect.value;
    state.diffCompareToRev = val ? Number(val) : null;
    void refreshDiffPanel();
  });

  // Dual-engine AI settings modal events
  dom.btnCloseAiModal.addEventListener("click", () => closeAiSettingsModal());
  dom.btnCloseLightbox.addEventListener("click", () => closeAssetLightbox());
  dom.assetLightboxModal.addEventListener("click", (e) => {
    if (e.target === dom.assetLightboxModal) closeAssetLightbox();
  });
  dom.btnLightboxModeStatic.addEventListener("click", () => setLightboxMode("static"));
  dom.btnLightboxModeAnim.addEventListener("click", () => setLightboxMode("anim"));
  const syncLightboxGrid = () => {
    if (!spritePlayer) return;
    const cols = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxColsInput.value) || 1)));
    const rows = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxRowsInput.value) || 1)));
    spritePlayer.setGrid(cols, rows);
  };
  dom.lightboxColsInput.addEventListener("change", syncLightboxGrid);
  dom.lightboxRowsInput.addEventListener("change", syncLightboxGrid);
  dom.lightboxFpsInput.addEventListener("change", () => {
    spritePlayer?.setFps(Number(dom.lightboxFpsInput.value) || 8);
  });
  dom.btnLightboxPlayToggle.addEventListener("click", () => spritePlayer?.toggle());
  dom.btnLightboxPrevFrame.addEventListener("click", () => spritePlayer?.step(-1));
  dom.btnLightboxNextFrame.addEventListener("click", () => spritePlayer?.step(1));
  dom.btnLightboxGlbSpin.addEventListener("click", () => {
    if (!glbViewer) return;
    const next = !glbViewer.getAutoSpin();
    glbViewer.setAutoSpin(next);
    dom.btnLightboxGlbSpin.classList.toggle("active", next);
  });
  dom.btnLightboxGlbWire.addEventListener("click", () => {
    if (!glbViewer) return;
    const next = !glbViewer.getWireframe();
    glbViewer.setWireframe(next);
    dom.btnLightboxGlbWire.classList.toggle("active", next);
  });
  dom.btnLightboxGlbReset.addEventListener("click", () => glbViewer?.resetView());
  dom.btnAiCancel.addEventListener("click", () => closeAiSettingsModal());
  dom.aiSettingsModal.addEventListener("click", (e) => {
    if (e.target === dom.aiSettingsModal) closeAiSettingsModal();
  });
  dom.aiSettingsModal.addEventListener("input", () => { aiSettingsInteraction++; }, { capture: true });
  for (const tabBtn of dom.aiModalTabs.querySelectorAll<HTMLButtonElement>(".modal-tab")) {
    tabBtn.addEventListener("click", () => {
      aiSettingsInteraction++;
      const tab = tabBtn.dataset.settingsTab as SettingsModalTab | undefined;
      if (tab) setAiModalTab(tab);
    });
  }
  for (const engineBtn of dom.agentEngineTabs.querySelectorAll<HTMLButtonElement>("[data-agent-engine]")) {
    engineBtn.addEventListener("click", () => {
      aiSettingsInteraction++;
      const engine = engineBtn.dataset.agentEngine as AiEngineMode | undefined;
      if (engine) setAgentEngineTab(engine);
    });
  }

  // Capability-Driven Providers Panel events
  dom.inpProviderSearch.addEventListener("input", () => {
    state.providerSearch = dom.inpProviderSearch.value;
    renderProvidersPanel();
  });
  for (const pill of dom.providerCapFilters.querySelectorAll<HTMLButtonElement>("[data-cap-filter]")) {
    pill.addEventListener("click", () => {
      const filter = pill.dataset.capFilter as ProviderCapabilityFilter | undefined;
      if (!filter) return;
      state.providerFilter = filter;
      renderProvidersPanel();
    });
  }
  dom.btnProviderAdd.addEventListener("click", () => {
    state.providerAddOpen = !state.providerAddOpen;
    if (state.providerAddOpen) {
      resetCustomProviderAddForm();
      syncCustomProviderAddFormUi();
      dom.inpCustomProvName.focus();
    } else {
      syncCustomProviderAddFormUi();
    }
  });
  dom.btnProviderAddClose.addEventListener("click", () => {
    state.providerAddOpen = false;
    syncCustomProviderAddFormUi();
  });
  dom.btnCustomProvCancel.addEventListener("click", () => {
    state.providerAddOpen = false;
    resetCustomProviderAddForm();
    syncCustomProviderAddFormUi();
  });
  dom.inpCustomProvName.addEventListener("input", () => {
    if (!state.customProvIdManuallyEdited) {
      dom.inpCustomProvId.value = dom.inpCustomProvName.value.trim()
        ? slugifyProviderId(dom.inpCustomProvName.value)
        : "";
    }
  });
  dom.inpCustomProvId.addEventListener("input", () => {
    state.customProvIdManuallyEdited = dom.inpCustomProvId.value.trim().length > 0;
  });
  dom.inpCustomProvBaseUrl.addEventListener("input", () => {
    syncCustomProviderAddFormUi();
  });
  for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    cb.addEventListener("change", () => syncCustomProviderAddFormUi());
  }
  dom.btnCustomProvSubmit.addEventListener("click", () => void handleSubmitCustomProviderAdd());
  dom.selByokPreset.addEventListener("change", () => {
    dom.byokTestStatus.textContent = "";
    state.byokModelSearch = "";
    dom.inpByokModelSearch.value = "";
    const presetId = dom.selByokPreset.value as ByokPresetId;
    renderByokPresetFields(presetId, false);
    void loadByokModelsForPreset(presetId, { forceRefresh: false });
  });
  dom.inpByokModelSearch.addEventListener("input", () => {
    state.byokModelSearch = dom.inpByokModelSearch.value;
    renderByokModelPicker(dom.selByokPreset.value as ByokPresetId);
  });
  dom.inpByokSecret.addEventListener("input", () => {
    dom.btnByokSaveFetch.classList.toggle("hidden", dom.inpByokSecret.value.trim().length === 0);
  });
  dom.btnByokSaveFetch.addEventListener("click", async () => {
    const presetId = dom.selByokPreset.value as ByokPresetId;
    const preset = state.byokPresets.find((p) => p.id === presetId);
    const providerId = preset?.providerId ?? presetId;
    try {
      const saved = await persistPendingByokSecretIfPresent(providerId);
      if (saved) {
        showToast(`已加密保存 ${preset?.displayName ?? providerId} API Key，正在拉取可用模型…`);
      }
      const res = await loadByokModelsForPreset(presetId, { forceRefresh: true });
      if (res && res.source === "live") {
        showToast(`已在线拉取 ${res.models.length} 个可用模型`);
      }
    } catch (err) {
      showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
  dom.btnByokRefreshModels.addEventListener("click", async () => {
    const presetId = dom.selByokPreset.value as ByokPresetId;
    const preset = state.byokPresets.find((p) => p.id === presetId);
    const providerId = preset?.providerId ?? presetId;
    try {
      await persistPendingByokSecretIfPresent(providerId);
      const res = await loadByokModelsForPreset(presetId, { forceRefresh: true });
      if (res?.source === "live") {
        showToast(`已同步 ${res.models.length} 个在线模型`);
      } else if (res?.warning) {
        showToast(res.warning, 3600);
      }
    } catch (err) {
      showToast(`刷新模型列表失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
  dom.btnByokDeleteKey.addEventListener("click", async () => {
    const preset = state.byokPresets.find((p) => p.id === dom.selByokPreset.value);
    const providerId = preset?.providerId ?? dom.selByokPreset.value;
    try {
      const res = await desktop.deleteProviderSecret({ providerId });
      state.configuredProviders = res.configuredProviders;
      state.byokModelsByPreset.delete(dom.selByokPreset.value as ByokPresetId);
      renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
      void loadByokModelsForPreset(dom.selByokPreset.value as ByokPresetId, { forceRefresh: true });
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      showToast(`已清除 ${providerId} API Key`);
    } catch (err) {
      showToast(`清除 Key 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
  dom.btnByokTest.addEventListener("click", async () => {
    const presetId = dom.selByokPreset.value as ByokPresetId;
    const preset = state.byokPresets.find((p) => p.id === presetId);
    const providerId = preset?.providerId ?? presetId;
    const isCustom = presetId === "custom-openai";
    dom.byokTestStatus.textContent = "正在保存 Key 并测试连接…";
    syncByokFeedbackVisibility();
    try {
      const savedKey = await persistPendingByokSecretIfPresent(providerId);
      if (savedKey) {
        void loadByokModelsForPreset(presetId, { forceRefresh: true });
      }
      const res = await desktop.testByokConnection({
        presetId,
        providerId,
        modelId: dom.inpByokModel.value.trim() || preset?.defaultModelId || "gpt-6.1-sol",
        ...(isCustom && dom.inpByokBaseUrl.value.trim() ? { baseUrl: dom.inpByokBaseUrl.value.trim() } : {}),
        ...(isCustom && dom.selByokProtocol.value
          ? { apiProtocol: dom.selByokProtocol.value as ByokApiProtocol }
          : preset?.defaultApiProtocol
            ? { apiProtocol: preset.defaultApiProtocol }
            : {}),
      });
      dom.byokTestStatus.textContent = res.ok
        ? `连接成功（${res.latencyMs}ms）`
        : `连接失败：${res.errorMessage ?? "请检查 API Key 或网络"}`;
      syncByokFeedbackVisibility();
    } catch (err) {
      dom.byokTestStatus.textContent = `测试异常：${err instanceof Error ? err.message : String(err)}`;
      syncByokFeedbackVisibility();
    }
  });
  dom.selCodexModel.addEventListener("change", () => { state.codexModelEdited = true; });
  dom.btnCodexRecheck.addEventListener("click", () => void probeCodexSettings(true));
  dom.selClaudeModel.addEventListener("change", () => { state.claudeModelEdited = true; });
  dom.btnClaudeRecheck.addEventListener("click", () => void probeClaudeCodeSettings(true));
  for (const pill of dom.claudeEffortPills.querySelectorAll<HTMLButtonElement>("[data-claude-effort]")) {
    pill.addEventListener("click", () => {
      const val = (pill.dataset.claudeEffort ?? "") as "" | ClaudeCodeEffort;
      state.claudeEffortDraft = val;
      renderClaudeEffortPills();
    });
  }
  dom.btnAiSaveApply.addEventListener("click", async () => {
    if (state.aiModalTab === "providers" || state.aiModalTab === "mcp" || state.aiModalTab === "diagnostics") {
      closeAiSettingsModal();
      return;
    }
    if (state.aiModalTab === "godot-4") {
      try {
        const st = await saveGodotPath(dom.inpGodotPath.value.trim());
        if (!st) return;
        closeAiSettingsModal();
        showToast(st.found ? `已保存 Godot ${st.version ?? ""} 配置` : "已保存 Godot 路径");
      } catch (err) {
        showToast(`保存 Godot 路径失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    const targetEngine = state.agentEngineTab;
    snapshotCurrentByokProfileDraft();
    const presetId = dom.selByokPreset.value as ByokPresetId;
    const preset = state.byokPresets.find((p) => p.id === presetId);
    const providerId = preset?.providerId ?? presetId;
    const isCustom = presetId === "custom-openai";
    try {
      if (targetEngine === "pi-byok") {
        await persistPendingByokSecretIfPresent(providerId);
        if (!state.configuredProviders.includes(providerId)) {
          showToast("请先粘贴 API Key，再点保存并使用");
          dom.inpByokSecret.focus();
          return;
        }
      }
    } catch (err) {
      showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const mergedProfiles: Record<string, ByokProviderProfile> = {
      ...(state.aiSettings.byok.providerProfiles ?? {}),
      ...state.byokProfileDrafts,
    };
    const chosenModelId = dom.inpByokModel.value.trim() || preset?.defaultModelId || "gpt-4.1";
    const chosenBaseUrl = isCustom && dom.inpByokBaseUrl.value.trim() ? dom.inpByokBaseUrl.value.trim() : undefined;
    const chosenProtocol =
      isCustom && dom.selByokProtocol.value
        ? (dom.selByokProtocol.value as ByokApiProtocol)
        : preset?.defaultApiProtocol;
    const chosenThinking = dom.selByokThinking.value
      ? (dom.selByokThinking.value as ByokThinkingLevel)
      : undefined;

    mergedProfiles[presetId] = {
      modelId: chosenModelId,
      ...(chosenBaseUrl ? { baseUrl: chosenBaseUrl } : {}),
      ...(chosenProtocol ? { apiProtocol: chosenProtocol } : {}),
      ...(chosenThinking ? { thinkingLevel: chosenThinking } : {}),
    };

    const existingProjectPerms = { ...(state.aiSettings.codex.projectPermissions ?? {}) };
    if (state.aiModalProjectId) {
      existingProjectPerms[state.aiModalProjectId] = {
        shellNetworkMode: dom.selCodexNetwork.value === "project-allowed" ? "project-allowed" : "disabled",
        allowedMcpServers: [...dom.codexMcpList.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')]
          .map((el) => el.value),
      };
    }

    const claudePermRaw = dom.selClaudePermission.value;
    const claudePermissionMode: ClaudeCodePermissionMode =
      claudePermRaw === "default" || claudePermRaw === "bypassPermissions"
        ? claudePermRaw
        : "acceptEdits";

    const nextSettings: AiSettings = {
      ...state.aiSettings,
      activeEngine: targetEngine,
      customInstructions: dom.inpGlobalCustomInstructions.value.trim(),
      byok: {
        presetId,
        providerId,
        modelId: chosenModelId,
        ...(chosenBaseUrl ? { baseUrl: chosenBaseUrl } : {}),
        ...(chosenProtocol ? { apiProtocol: chosenProtocol } : {}),
        ...(chosenThinking ? { thinkingLevel: chosenThinking } : {}),
        providerProfiles: mergedProfiles,
      },
      codex: {
        enabled: targetEngine === "codex-cli" ? true : dom.chkCodexEnabled.checked,
        imageGenerationEnabled: dom.chkCodexImage.checked,
        webSearchMode: (dom.selCodexWebSearch.value as "cached" | "live" | "disabled") || "cached",
        projectPermissions: existingProjectPerms,
        ...(dom.inpCodexBinary.value.trim() ? { binaryPath: dom.inpCodexBinary.value.trim() } : {}),
        ...(dom.selCodexModel.value ? { modelId: dom.selCodexModel.value } : {}),
        ...(dom.selCodexEffort.value ? { reasoningEffort: dom.selCodexEffort.value } : {}),
      },
      claudeCode: {
        enabled: targetEngine === "claude-code" ? true : dom.chkClaudeEnabled.checked,
        permissionMode: claudePermissionMode,
        ...(dom.inpClaudeBinary.value.trim() ? { binaryPath: dom.inpClaudeBinary.value.trim() } : {}),
        ...(dom.selClaudeModel.value ? { modelId: dom.selClaudeModel.value } : {}),
        ...(state.claudeEffortDraft ? { effort: state.claudeEffortDraft } : {}),
      },
    };
    try {
      state.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      closeAiSettingsModal();
      showToast(
        state.aiSettings.activeEngine === "codex-cli"
          ? `已切换至本机 Codex（${state.aiSettings.codex.modelId ?? "默认模型"}）`
          : state.aiSettings.activeEngine === "claude-code"
            ? `已切换至本机 Claude Code（${state.aiSettings.claudeCode?.modelId ?? "默认模型"}）`
            : `已切换至 ${preset?.displayName ?? providerId}（${state.aiSettings.byok.modelId}）`,
      );
    } catch (err) {
      showToast(`保存 AI 设置失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const restartStage = async () => {
    const cur = stage.getCurrentPreview();
    if (!cur) return;
    if (stage.getBridgeMode() === "connected") {
      const ok = await stage.bridge.restart(cur.seed, true);
      if (ok) return;
    }
    await mountPreviewRevision({
      ...(cur.revision !== null ? { revision: cur.revision } : {}),
      seed: cur.seed,
      sceneId: cur.sceneId,
      captureFreeze: true,
    });
  };
  dom.btnStageRestart.addEventListener("click", () => void restartStage());
  dom.btnStageMore.addEventListener("click", () => setStageMoreOpen(!dom.stageMorePopover.classList.contains("open")));
  dom.stageMorePopover.addEventListener("click", (ev) => {
    if (ev.target instanceof Element && ev.target.closest("button:not(:disabled)")) {
      setStageMoreOpen(false);
      dom.btnStageMore.focus();
    }
  }, { capture: true });

  dom.btnAspectToggle.addEventListener("click", () => {
    if (stage.getAbState()?.active) return;
    state.mobileAspect = !state.mobileAspect;
    dom.stageFrameBox.classList.toggle("mobile-aspect", state.mobileAspect);
    dom.btnAspectToggle.classList.toggle("active", state.mobileAspect);
  });

  dom.btnPickMode.addEventListener("click", () => {
    setPickMode(!state.pickMode);
  });

  dom.pickOverlay.addEventListener("click", (ev) => {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    const mapped = clientPointToNormalizedStageCoords(rect, ev.clientX, ev.clientY);
    if (!mapped.inside) return;
    void handlePickAtNormalized(mapped.normX, mapped.normY);
  });

  dom.btnSelClear.addEventListener("click", () => clearSelectionUi());
  dom.btnClearComposerSelection.addEventListener("click", () => clearSelectionUi());
  dom.btnSelTune.addEventListener("click", () => jumpToSelectedObject("tuning"));
  dom.btnSelAsset.addEventListener("click", () => jumpToSelectedObject("assets"));
  el("btn-jump-art-bible").addEventListener("click", () => {
    state.assetsCategory = "visual";
    setActiveTab("assets");
    applyAssetsCategoryFilter();
    focusCreatorTarget(dom.assetsArtBibleSection);
  });
  el("btn-jump-creator-rules").addEventListener("click", () => {
    setActiveTab("tuning");
    focusCreatorTarget(el("guardrails-section"));
  });

  dom.btnAbToggle.addEventListener("click", () => {
    const ab = stage.getAbState();
    if (ab?.active) {
      void exitAbCompare();
      return;
    }
    const snap = state.snapshot;
    if (!snap || snap.revisions.length < 2) return;
    const sorted = [...snap.revisions].sort((a, b) => a.revision - b.revision);
    const revB = sorted[sorted.length - 1]!.revision;
    const revA = sorted[sorted.length - 2]!.revision;
    void startAbCompare(revA, revB);
  });
  dom.btnAbA.addEventListener("click", () => void switchAbSide("A"));
  dom.btnAbB.addEventListener("click", () => void switchAbSide("B"));
  dom.btnAbClose.addEventListener("click", () => void exitAbCompare());

  dom.btnExportZip.addEventListener("click", (e) => {
    e.stopPropagation();
    setStageMoreOpen(false);
    dom.verPopover.classList.remove("open");
    dom.bridgePopover.classList.remove("open");
    renderExportPopover();
    el<HTMLDetailsElement>("export-advanced-details").open = false;
    dom.exportPopover.classList.toggle("open");
  });
  dom.btnExportItchZip.addEventListener("click", () => {
    dom.exportPopover.classList.remove("open");
    void handleExportZip();
  });
  dom.btnExportSingleHtml.addEventListener("click", () => void handleExportSingleHtml("standard"));
  dom.btnExportMraidHtml.addEventListener("click", () => void handleExportSingleHtml("mraid"));
  dom.exportMraidCtaInput.addEventListener("click", (e) => e.stopPropagation());
  dom.btnExportMenuSourceZip.addEventListener("click", () => {
    dom.exportPopover.classList.remove("open");
    void handleExportSourceZip();
  });
  dom.btnExportSourceZip.addEventListener("click", () => void handleExportSourceZip());
  dom.btnCaptureCover.addEventListener("click", () => void handleCaptureProjectCover());
  dom.btnRecordClip.addEventListener("click", () => void handleToggleStageRecording());
  dom.btnCopyMcpClaude.addEventListener("click", () =>
    void copyTextWithToast(dom.mcpClaudePre.textContent ?? "", "Claude Code MCP 命令"),
  );
  dom.btnCopyMcpCodex.addEventListener("click", () =>
    void copyTextWithToast(dom.mcpCodexPre.textContent ?? "", "Codex CLI MCP 命令"),
  );
  dom.btnCopyMcpJson.addEventListener("click", () =>
    void copyTextWithToast(dom.mcpJsonPre.textContent ?? "", "mcp.json 配置"),
  );
  dom.btnExportDiagnosticsZip.addEventListener("click", () => void handleExportDiagnosticsZip());
  dom.btnDiagnosticsToggle.addEventListener("click", () => {
    state.diagnosticsOpen = !state.diagnosticsOpen;
    renderDiagnosticsDrawer();
  });

  // Fullscreen Playtest
  dom.btnStageFullscreen.addEventListener("click", () => {
    setStageFullscreen(!state.stageFullscreen);
  });
  dom.btnExitFullscreen.addEventListener("click", () => {
    setStageFullscreen(false);
  });

  // LAN QR Code Mobile Playtest Modal
  dom.btnLanPreview.addEventListener("click", () => void openLanPreviewModal());
  dom.btnCloseLanModal.addEventListener("click", () => closeLanPreviewModal());
  dom.btnLanCloseKeep.addEventListener("click", () => closeLanPreviewModal());
  dom.lanPreviewModal.addEventListener("click", (e) => {
    if (e.target === dom.lanPreviewModal) closeLanPreviewModal();
  });
  dom.btnLanStop.addEventListener("click", () => void stopLanPreviewSession());
  dom.lanUrlSelect.addEventListener("change", () => {
    const pickedUrl = dom.lanUrlSelect.value;
    dom.lanUrlInput.value = pickedUrl;
    const isPrimary = !state.lanPreview || pickedUrl === state.lanPreview.url;
    dom.lanAltIpHint.classList.toggle("hidden", isPrimary);
    if (!isPrimary) {
      dom.lanAltIpHint.textContent = "已切换备选局域网地址：上方二维码对应主推荐 IP，可点右侧「复制链接」发送到手机打开。";
    }
  });
  dom.btnLanCopyUrl.addEventListener("click", async () => {
    const text = dom.lanUrlInput.value.trim();
    if (!text) return;
    try {
      await writeClipboardText(text);
      showToast("已复制局域网试玩链接");
    } catch {
      dom.lanUrlInput.select();
      showToast("请按 Cmd/Ctrl+C 复制链接");
    }
  });

  // Live Runtime Console / JS Error Drawer
  dom.btnConsoleToggle.addEventListener("click", () => {
    state.consoleOpen = !state.consoleOpen;
    renderStageConsoleDrawer();
  });
  for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
    pill.addEventListener("click", () => {
      const f = pill.dataset.consoleFilter as "all" | "error" | "warn" | "log" | undefined;
      if (!f) return;
      state.consoleFilter = f;
      renderStageConsoleDrawer();
    });
  }
  dom.btnConsoleClear.addEventListener("click", () => {
    stage.clearConsoleEntries();
    renderStageConsoleDrawer();
  });
  dom.btnConsoleCopy.addEventListener("click", async () => {
    const entries = stage.getConsoleEntries();
    if (entries.length === 0) {
      showToast("控制台当前没有可复制的日志");
      return;
    }
    const text = entries
      .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}${e.stack ? `\n${e.stack}` : ""}`)
      .join("\n\n");
    try {
      await writeClipboardText(text);
      showToast(`已复制 ${entries.length} 条控制台日志`);
    } catch {
      showToast("复制失败，请检查系统剪贴板权限");
    }
  });
  dom.btnConsoleSendAi.addEventListener("click", () => void handleSendConsoleErrorsToAi());

  // Vendor-Agnostic Assets Media Capabilities & AI Voiceover Studio
  dom.assetsImgCapBadge.addEventListener("click", () => {
    void openAiSettingsModal("providers", undefined, { providerFilter: "image" });
  });
  dom.btnAssetsOpenImageProviders.addEventListener("click", () => {
    void openAiSettingsModal("providers", undefined, { providerFilter: "image" });
  });
  dom.ttsCapBadge.addEventListener("click", () => {
    void openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
  });
  dom.btnTtsOpenSpeechSettings.addEventListener("click", () => {
    void openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
  });
  dom.ttsModelSelect.addEventListener("change", () => {
    state.ttsModelOverride = dom.ttsModelSelect.value;
    renderMediaCapabilitiesUi();
  });
  dom.ttsVoiceSelect.addEventListener("change", () => {
    const isCustom = dom.ttsVoiceSelect.value === CUSTOM_SPEECH_VOICE_SENTINEL;
    dom.ttsVoiceCustomInput.classList.toggle("hidden", !isCustom);
    if (isCustom) {
      dom.ttsVoiceCustomInput.focus();
    }
  });
  dom.btnTtsPreview.addEventListener("click", () => void handleGenerateTts(false));
  dom.btnTtsAdopt.addEventListener("click", () => void handleGenerateTts(true));
  dom.btnSfxRandomSeed.addEventListener("click", () => {
    dom.sfxSeedInput.value = String(Math.floor(Math.random() * 100_000));
  });
  dom.btnSfxPreview.addEventListener("click", () => void handleSynthesizeProceduralAudio(false));
  dom.btnSfxAdopt.addEventListener("click", () => void handleSynthesizeProceduralAudio(true));
  dom.prop3dPrimaryPicker.addEventListener("input", () => {
    dom.prop3dPrimaryInput.value = dom.prop3dPrimaryPicker.value.toUpperCase();
  });
  dom.prop3dPrimaryInput.addEventListener("change", () => {
    const clean = normalizeHexInput(dom.prop3dPrimaryInput.value, dom.prop3dPrimaryPicker.value.toUpperCase());
    dom.prop3dPrimaryInput.value = clean;
    dom.prop3dPrimaryPicker.value = clean;
  });
  dom.prop3dAccentPicker.addEventListener("input", () => {
    dom.prop3dAccentInput.value = dom.prop3dAccentPicker.value.toUpperCase();
  });
  dom.prop3dAccentInput.addEventListener("change", () => {
    const clean = normalizeHexInput(dom.prop3dAccentInput.value, dom.prop3dAccentPicker.value.toUpperCase());
    dom.prop3dAccentInput.value = clean;
    dom.prop3dAccentPicker.value = clean;
  });
  dom.btnProp3dRandomSeed.addEventListener("click", () => {
    dom.prop3dSeedInput.value = String(Math.floor(Math.random() * 100_000));
  });
  dom.btnProp3dPreview.addEventListener("click", () => void handleGenerateProcedural3DProp(false));
  dom.btnProp3dAdopt.addEventListener("click", () => void handleGenerateProcedural3DProp(true));
  dom.btnProp3dOpenLightbox.addEventListener("click", () => {
    if (!state.prop3dLastPreview) return;
    openGlbLightbox(
      state.prop3dLastPreview.title,
      state.prop3dLastPreview.meta,
      state.prop3dLastPreview.glbDataUrl,
    );
  });

  dom.btnRefreshMediaAssets.addEventListener("click", () => {
    resetWorkspaceMedia();
    void refreshWorkspaceMediaSection();
  });
  dom.btnCodeRefresh.addEventListener("click", () => void refreshCodeExplorer());
  dom.btnCodeFind.addEventListener("click", () => {
    codeEditor?.openSearch();
  });
  dom.btnCodeRevert.addEventListener("click", () => {
    const selected = state.codeSelectedPath;
    if (!selected || dom.btnCodeRevert.disabled) return;
    state.codeDrafts.delete(selected);
    void openCodeFile(selected);
    updateCodeEditorChrome();
  });
  dom.btnCodeSave.addEventListener("click", () => void handleSaveManualCodeEdit());

  dom.btnCancelTurn.addEventListener("click", () => {
    state.activeTurnCancelledLocally = true;
    const snap = state.snapshot;
    if (!snap) return;
    void desktop
      .cancelActiveTurn({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(state.activeTurnToken ? { turnToken: state.activeTurnToken } : {}),
      })
      .then((res) => {
        if (res.outcome === "cancelled") {
          showToast("已取消当前更新任务");
        } else if (res.outcome === "already_committed_syncing") {
          showToast("新版本已完成保存，正在完成最后同步");
        }
      })
      .catch((err) => {
        showToast(`取消请求失败：${err instanceof Error ? err.message : String(err)}`);
      });
  });

  // Strict IME composition hygiene for Chinese / Japanese / Korean input methods
  dom.composerInput.addEventListener("compositionstart", () => {
    state.imeComposing = true;
    closeSkillMentionPopover();
  });
  dom.composerInput.addEventListener("compositionend", () => {
    state.imeComposing = false;
    updateSkillMentionFromComposer();
  });
  const updateFocusedSkillMention = () => {
    if (document.activeElement === dom.composerInput && !state.imeComposing) updateSkillMentionFromComposer();
  };
  dom.composerInput.addEventListener("input", updateFocusedSkillMention);
  dom.composerInput.addEventListener("click", updateFocusedSkillMention);
  dom.composerInput.addEventListener("keyup", (ev) => {
    if (ev.key !== "Escape" && !isComposerImeActive({
      isComposing: ev.isComposing, keyCode: ev.keyCode, imeComposingState: state.imeComposing,
    })) updateFocusedSkillMention();
  });
  document.addEventListener("selectionchange", updateFocusedSkillMention);
  dom.composerInput.addEventListener("selectionchange", updateFocusedSkillMention);
  dom.composerInput.addEventListener("focus", () => {
    skillMentionBlur.cancel();
    updateFocusedSkillMention();
  });
  dom.composerInput.addEventListener("blur", skillMentionBlur.schedule);
  dom.composerInput.addEventListener("keydown", (ev) => {
    const keyboard = {
      key: ev.key,
      shiftKey: ev.shiftKey,
      isComposing: ev.isComposing,
      keyCode: ev.keyCode,
      imeComposingState: state.imeComposing,
    };
    if (isComposerImeActive(keyboard)) return;
    if (state.skillMentionOpen && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(ev.key)) {
      updateSkillMentionFromComposer();
    }
    if (state.skillMentionOpen) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        state.skillMentionIndex = (state.skillMentionIndex + 1) % state.skillMentionMatches.length;
        renderSkillMentionPopover();
        return;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        state.skillMentionIndex =
          (state.skillMentionIndex - 1 + state.skillMentionMatches.length) % state.skillMentionMatches.length;
        renderSkillMentionPopover();
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeSkillMentionPopover();
        return;
      }
      if ((ev.key === "Enter" && !ev.shiftKey) || ev.key === "Tab") {
        const picked = state.skillMentionMatches[state.skillMentionIndex];
        if (picked && insertSelectedSkillMention(picked.slug)) {
          ev.preventDefault();
          return;
        }
      }
    }
    if (shouldSubmitComposerKeydown(keyboard)) {
      ev.preventDefault();
      closeSkillMentionPopover();
      void handleComposerSubmit();
    }
  });
  dom.btnComposerSkills.addEventListener("click", () => void openSkillsStudioModal());
  dom.btnMentionManageSkills.addEventListener("mousedown", (e) => {
    e.preventDefault();
    void openSkillsStudioModal();
  });
  dom.btnCloseSkillsModal.addEventListener("click", () => closeSkillsStudioModal());
  dom.skillsStudioModal.addEventListener("click", (e) => {
    if (e.target === dom.skillsStudioModal) closeSkillsStudioModal();
  });
  dom.btnSkillNew.addEventListener("click", () => {
    if (!state.snapshot || state.projectSwitching || state.skillMutation) return;
    state.skillsModalCreatingNew = true;
    renderSkillsStudioModal();
    dom.inpSkillSlug.focus();
  });
  dom.btnSkillInsertComposer.addEventListener("click", () => {
    if (!state.skillsModalSelectedSlug) return;
    const slug = state.skillsModalSelectedSlug;
    closeSkillsStudioModal();
    insertSelectedSkillMention(slug, true);
  });
  for (const field of [dom.inpSkillSlug, dom.inpSkillName, dom.inpSkillDesc, dom.inpSkillBody]) {
    field.addEventListener("input", captureSkillEditorDraft);
  }
  dom.btnSkillSave.addEventListener("click", () => void handleSaveProjectSkillFromModal());
  dom.btnSkillDelete.addEventListener("click", () => void handleDeleteProjectSkillFromModal());

  // M10: Art Style Bible events
  dom.artBiblePaletteInput.addEventListener("input", () => {
    renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
  });
  dom.btnArtBibleSave.addEventListener("click", () => void handleSaveArtBible(false));
  dom.btnArtBibleClear.addEventListener("click", () => void handleSaveArtBible(true));
  dom.btnModeExecute.addEventListener("click", () => setComposerMode("execute"));
  dom.btnModePlan.addEventListener("click", () => setComposerMode("plan"));
  dom.btnComposerSend.addEventListener("click", () => void handleComposerSubmit());

  stage.bridge.onProjection((proj) => {
    if (state.diagnosticsOpen) {
      renderDiagnosticsDrawer();
    }
    if (state.selectedObject && proj.selectedObjectId === state.selectedObject.objectId) {
      const updated = proj.objects.find((o) => o.objectId === state.selectedObject?.objectId);
      if (updated) {
        renderSelectedObjectUi(updated);
      }
    }
  });
  stage.bridge.onModeChange((_mode: BridgeMode) => {
    updateStatusChrome();
    renderTuningPanel();
  });
  stage.onConsoleEntry(() => {
    renderStageConsoleDrawer();
  });
  stage.onConsoleReset(() => {
    renderStageConsoleDrawer();
  });

  const localizeToolLabel = (toolName: string): string => {
    switch (toolName) {
      case "pressmake_generate_image":
      case "generate_image":
        return "AI 生成图片";
      case "pressmake_generate_tts":
        return "AI 生成配音";
      case "pressmake_playtest_candidate":
        return "候选试玩自检";
      case "pressmake_image_process":
        return "处理精灵贴图";
      case "pressmake_generate_audio":
        return "合成程序化音效";
      case "pressmake_submit_plan":
        return "整理执行方案";
      case "pressmake_ask_questionnaire":
        return "生成澄清问卷";
      case "write_file":
        return "写入文件";
      case "edit_file":
        return "修改代码";
      case "read_file":
        return "读取文件";
      case "list_files":
        return "扫描目录";
      default:
        return toolName.includes("tuning") ? "微调手感参数" : `执行 ${toolName}`;
    }
  };

  desktop.onStudioEvent((seqEv) => {
    const snap = state.snapshot;
    if (!snap || state.projectSwitching || seqEv.projectSessionId !== snap.projectSessionId) return;
    const ev = seqEv.event;
    const type = String(ev.type ?? "");
    const now = Date.now();

    if (type === "turn_failed" && ev.code === "MANUAL_EDIT_CONFLICT") {
      const conflict = WorkspaceEditConflictSchema.safeParse(ev.workspaceConflict);
      if (conflict.success) showWorkspaceEditConflict(snap, conflict.data);
      return;
    }

    if (type === "turn_started") {
      if (seqEv.turnToken && seqEv.turnToken === state.activeTurnToken) {
        settleComposerTurnStart(seqEv.turnToken, true);
      }
      state.activeTurnPhase = "准备更新";
      if (state.isMutatingTurn) {
        state.liveStreamSteps.push("准备更新");
      }
      updateStatusChrome();
      if (state.isMutatingTurn) renderLiveStream("timeline");
      return;
    }

    if (type === "build_started") {
      state.activeTurnPhase = "打包游戏";
      if (state.isMutatingTurn) {
        finalizeRunningTimelineSteps("done");
        state.liveStreamSteps.push("打包游戏");
        state.liveTimeline.push({
          id: `build-${now}-${state.liveTimeline.length}`,
          kind: "build",
          label: "构建与打包游戏",
          status: "running",
          startedAtMs: now,
        });
      }
      updateStatusChrome();
      if (state.isMutatingTurn) renderLiveStream("timeline");
      return;
    }

    if (type === "build_finished" && state.isMutatingTurn) {
      const ok = Boolean(ev.ok);
      const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
      const digest = typeof ev.artifactDigestLabel === "string" ? ev.artifactDigestLabel : undefined;
      const runningBuild = [...state.liveTimeline]
        .reverse()
        .find((s) => s.kind === "build" && s.status === "running");
      if (runningBuild) {
        runningBuild.status = ok ? "done" : "error";
        if (durationMs !== undefined) runningBuild.durationMs = durationMs;
        runningBuild.summary = ok ? (digest ? `构建通过 · ${digest}` : "构建通过") : "构建编译失败";
      } else {
        state.liveTimeline.push({
          id: `build-fin-${now}`,
          kind: "build",
          label: "构建与打包游戏",
          status: ok ? "done" : "error",
          ...(durationMs !== undefined ? { durationMs } : {}),
          summary: ok ? "构建通过" : "构建编译失败",
          startedAtMs: now,
        });
      }
      renderLiveStream("timeline");
      return;
    }

    if (type === "playtest_started") {
      state.activeTurnPhase = "自动试玩检查";
      if (state.isMutatingTurn) {
        finalizeRunningTimelineSteps("done");
        state.liveStreamSteps.push("自动试玩检查");
        state.liveTimeline.push({
          id: `playtest-${now}-${state.liveTimeline.length}`,
          kind: "playtest",
          label: "双视口自动试玩验收",
          status: "running",
          startedAtMs: now,
        });
      }
      updateStatusChrome();
      if (state.isMutatingTurn) renderLiveStream("timeline");
      return;
    }

    if (type === "playtest_finished" && state.isMutatingTurn) {
      const promotable = Boolean(ev.promotable);
      const passedCount = Number(ev.passedCount ?? 0);
      const totalCount = Number(ev.totalCount ?? 0);
      const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
      const runningPt = [...state.liveTimeline]
        .reverse()
        .find((s) => s.kind === "playtest" && s.status === "running");
      const summary = `断言 ${passedCount}/${totalCount}${promotable ? " 全部通过" : " 未通过"}`;
      if (runningPt) {
        runningPt.status = promotable ? "done" : "error";
        if (durationMs !== undefined) runningPt.durationMs = durationMs;
        runningPt.summary = summary;
      } else {
        state.liveTimeline.push({
          id: `playtest-fin-${now}`,
          kind: "playtest",
          label: "双视口自动试玩验收",
          status: promotable ? "done" : "error",
          ...(durationMs !== undefined ? { durationMs } : {}),
          summary,
          startedAtMs: now,
        });
      }
      renderLiveStream("timeline");
      return;
    }

    if (type === "turn_committed" || type === "turn_sync_pending") {
      const label = type === "turn_committed" ? "保存版本" : "同步工作区";
      state.activeTurnPhase = label;
      if (state.isMutatingTurn) {
        finalizeRunningTimelineSteps("done");
        state.liveStreamSteps.push(label);
        state.liveTimeline.push({
          id: `phase-${now}-${state.liveTimeline.length}`,
          kind: "phase",
          label,
          status: "done",
          startedAtMs: now,
        });
      }
      updateStatusChrome();
      if (state.isMutatingTurn) renderLiveStream("timeline");
      return;
    }

    if (type === "assistant_delta" && typeof ev.text === "string" && state.isMutatingTurn) {
      state.liveStreamText += ev.text;
      renderLiveStream("text");
      return;
    }

    if (type === "thinking_pulse" && typeof ev.thinkingChars === "number" && state.isMutatingTurn) {
      state.liveThinkingChars = ev.thinkingChars;
      const snippet = typeof ev.thinkingSnippet === "string" ? ev.thinkingSnippet.trim() : "";
      const activeThinking = [...state.liveTimeline]
        .reverse()
        .find((s) => s.kind === "thinking" && s.status === "running");
      const thinkLabel = `深度思考（已推演 ${formatCompactTokens(ev.thinkingChars)} 字）`;
      if (activeThinking) {
        activeThinking.label = thinkLabel;
        if (snippet) activeThinking.snippet = snippet;
      } else {
        state.liveTimeline.push({
          id: `think-${now}-${state.liveTimeline.length}`,
          kind: "thinking",
          label: thinkLabel,
          ...(snippet ? { snippet } : {}),
          status: "running",
          startedAtMs: now,
        });
      }
      renderLiveStream("timeline");
      return;
    }

    if (type === "tool_started" && typeof ev.toolName === "string" && state.isMutatingTurn) {
      // Complete any running thinking/initial-phase step when a tool begins
      for (const s of state.liveTimeline) {
        if ((s.kind === "thinking" || s.kind === "phase") && s.status === "running") {
          s.status = "done";
          s.durationMs = Math.max(0, now - s.startedAtMs);
        }
      }
      const target = typeof ev.target === "string" && ev.target.trim() ? ev.target.trim() : undefined;
      const callId = typeof ev.callId === "string" && ev.callId.trim() ? ev.callId.trim() : undefined;
      const label = localizeToolLabel(ev.toolName);
      const stepText = target ? `${label} ${target}` : label;
      if (state.liveStreamSteps[state.liveStreamSteps.length - 1] !== stepText) {
        state.liveStreamSteps.push(stepText);
      }
      state.liveTimeline.push({
        id: callId ? `tool-${callId}` : `tool-${now}-${state.liveTimeline.length}`,
        kind: "tool",
        label,
        ...(target ? { target } : {}),
        ...(callId ? { callId } : {}),
        status: "running",
        startedAtMs: now,
      });
      renderLiveStream("timeline");
      return;
    }

    if (type === "tool_finished" && typeof ev.toolName === "string" && state.isMutatingTurn) {
      const ok = Boolean(ev.ok);
      const callId = typeof ev.callId === "string" && ev.callId.trim() ? ev.callId.trim() : undefined;
      const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
      const summary =
        typeof ev.summary === "string" && ev.summary.trim()
          ? ev.summary.trim()
          : typeof ev.errorMessage === "string" && ev.errorMessage.trim()
            ? ev.errorMessage.trim()
            : undefined;
      const matched =
        (callId ? [...state.liveTimeline].reverse().find((s) => s.callId === callId) : undefined) ??
        [...state.liveTimeline]
          .reverse()
          .find((s) => s.kind === "tool" && s.status === "running");
      if (matched) {
        matched.status = ok ? "done" : "error";
        if (durationMs !== undefined) matched.durationMs = durationMs;
        else matched.durationMs = Math.max(0, now - matched.startedAtMs);
        if (summary) matched.summary = summary;
      } else {
        state.liveTimeline.push({
          id: callId ? `tool-${callId}` : `tool-fin-${now}-${state.liveTimeline.length}`,
          kind: "tool",
          label: localizeToolLabel(ev.toolName),
          ...(callId ? { callId } : {}),
          status: ok ? "done" : "error",
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(summary ? { summary } : {}),
          startedAtMs: now,
        });
      }
      renderLiveStream("timeline");
      return;
    }

    if (type === "asset_generated" && state.isMutatingTurn) {
      const mediaType = typeof ev.mediaType === "string" ? ev.mediaType : "";
      const filename = typeof ev.filename === "string" ? ev.filename : undefined;
      const source = typeof ev.source === "string" ? ev.source : undefined;
      const isAudio = mediaType.startsWith("audio/");
      state.liveTimeline.push({
        id: `asset-${now}-${state.liveTimeline.length}`,
        kind: "asset",
        label: isAudio ? "已生成音频素材" : "已生成图像素材",
        ...(filename ? { target: filename } : {}),
        ...(source ? { summary: `来源：${source}` } : {}),
        status: "done",
        startedAtMs: now,
      });
      renderLiveStream("timeline");
      return;
    }

    if ((type === "plan_proposed" || type === "questionnaire_requested") && state.isMutatingTurn) {
      const label = type === "plan_proposed" ? "已生成执行方案" : "已生成澄清问题";
      finalizeRunningTimelineSteps("done");
      state.liveStreamSteps.push(label);
      state.liveTimeline.push({
        id: `plan-${now}-${state.liveTimeline.length}`,
        kind: "phase",
        label,
        status: "done",
        startedAtMs: now,
      });
      renderLiveStream("timeline");
      return;
    }

    if (type === "ai_repair_started" && state.isMutatingTurn) {
      const round = Number(ev.repairAttempt ?? 1);
      const reason = typeof ev.reason === "string" ? ev.reason : undefined;
      state.activeTurnPhase = `自动修复（第 ${round} 次）`;
      finalizeRunningTimelineSteps("done");
      state.liveStreamSteps.push(`检测到问题，自动修复第 ${round} 次`);
      state.liveTimeline.push({
        id: `repair-${now}-${round}`,
        kind: "repair",
        label: `自动定向修复（第 ${round} 轮）`,
        ...(reason ? { summary: reason } : {}),
        status: "running",
        startedAtMs: now,
      });
      updateStatusChrome();
      renderLiveStream("timeline");
    }
  });
}

function exposeTestHook(): void {
  window.__PM_WORKBENCH_TEST__ = {
    getState: () => {
      const firstSlider = dom.quickSliders.querySelector<HTMLInputElement>("input[type='range']");
      return {
        theme: state.theme,
        platform: dom.appWindow.getAttribute("data-platform"),
        activeTab: state.activeTab,
        mobileAspect: state.mobileAspect,
        stageFullscreen: state.stageFullscreen,
        iframeCount: document.querySelectorAll("iframe").length,
        bridgeMode: stage.getBridgeMode(),
        currentPreview: stage.getCurrentPreview(),
        abState: stage.getAbState(),
        selectedObject: state.selectedObject,
        dirtyKeys: [...state.dirtyKeys],
        workspaceSyncPending: state.workspaceSyncPending,
        slidersDisabled: firstSlider ? firstSlider.disabled : true,
        verLabel: dom.verBtnLabel.textContent,
        stateText: dom.stageStateText.textContent,
        streamCount: state.streamNotes.length,
        aiSettings: state.aiSettings,
        mediaCaps: state.mediaCaps,
        consoleCount: stage.getConsoleEntries().length,
      };
    },
    setTheme: (theme: WorkbenchTheme) => applyTheme(theme),
    setActiveTab: (tab: WorkbenchTab) => setActiveTab(tab),
    setStageFullscreen: (enabled: boolean) => setStageFullscreen(enabled),
    getConsoleEntries: () => [...stage.getConsoleEntries()],
    getCodeEditorValue: () => codeEditor?.getValue() ?? "",
    setCodeEditorValue: (value: string) => {
      codeEditor?.replaceContent(value);
    },
    openAiSettings: (
      tab?: LegacySettingsModalTarget,
      preset?: ByokPresetId,
      opts?: { providerFilter?: ProviderCapabilityFilter; expandProviderId?: string },
    ) => openAiSettingsModal(tab, preset, opts),
    closeAiSettings: () => closeAiSettingsModal(),
    openProjectsHub: () => openProjectsHub(),
    closeProjectsHub: () => closeProjectsHub(),
    openNewProjectModal: (
      engine?: "phaser-2d" | "three-3d" | "godot-4",
      mode?: "blank" | "template",
    ) => openNewProjectModal(engine, mode),
    closeNewProjectModal: () => closeNewProjectModal(),
    refreshManagedProjects: () => refreshManagedProjects(),
    getManagedProjects: () => state.managedProjects,
    setMobileAspect: (enabled: boolean) => {
      state.mobileAspect = enabled;
      dom.stageFrameBox.classList.toggle("mobile-aspect", enabled);
      dom.btnAspectToggle.classList.toggle("active", enabled);
    },
    setPickMode: (active: boolean) => setPickMode(active),
    clearSelection: () => clearSelectionUi(),
    mountPreview: async (preview: PreviewSessionInfo, enableBridge = true) => {
      dom.welcomeOverlay.classList.add("hidden");
      return stage.mount(dom.stageFrame, {
        preview,
        enableBridge,
        captureFreezeFrame: false,
      });
    },
    tuneLive: (patch: Record<string, number | boolean>) => stage.bridge.tune(patch),
    pickAtNormalized: (nx: number, ny: number) => handlePickAtNormalized(nx, ny),
    getLastProjection: () => stage.getLastProjection(),
    getStageBoxRect: () => {
      const r = dom.stageFrameBox.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    swapAb: async (preview: PreviewSessionInfo) => {
      dom.welcomeOverlay.classList.add("hidden");
      return stage.mount(dom.stageFrame, {
        preview,
        enableBridge: true,
        captureFreezeFrame: true,
        onFreezeFrame: setFreezeFrame,
        captureRect: captureStageFreezeUrl,
      });
    },
    startAbCompare: (revA: number, revB: number) => startAbCompare(revA, revB),
    switchAbSide: (side: "A" | "B") => switchAbSide(side),
    exitAbCompare: () => exitAbCompare(),
    syncFromHost: async () => {
      const snap = await refreshSnapshot();
      if (snap) {
        syncDraftFromSnapshot();
        renderRail();
        renderTuningPanel();
        renderAssetsPanel();
        renderVersionPopover();
        renderStream();
        updateStatusChrome();
      }
      return snap;
    },
    waitForInit: () => initReadyPromise,
  };
}

let resolveInitReady!: () => void;
const initReadyPromise = new Promise<void>((resolve) => {
  resolveInitReady = resolve;
});

async function init(): Promise<void> {
  try {
    codeEditor = new CodeEditorController({
      parent: dom.codeEditorHost,
      theme: state.theme,
      readOnly: true,
      placeholder:
        "在左侧点击任意源码文件即可查看或手工编辑（Cmd/Ctrl+S 触发自动构建与双视口试玩门禁，Cmd/Ctrl+F 查找，绝不破坏当前可玩版本）…",
      onChange: (value) => {
        const draft = selectedCodeDraft();
        if (!draft || codeEditor?.isReadOnly()) return;
        draft.content = value;
        updateCodeEditorChrome();
      },
      onSave: () => {
        void handleSaveManualCodeEdit();
      },
      onCursorChange: (pos) => {
        dom.codeCursorPos.textContent = `Ln ${pos.line}, Col ${pos.col}`;
      },
    });
    spritePlayer = new SpriteSheetPlayer(dom.lightboxSpriteCanvas, {
      onFrameRendered: (rect) => {
        setLightboxFrameStatus(`帧 ${rect.index + 1} / ${rect.totalFrames} (${rect.sw}×${rect.sh})`, true);
      },
      onInvalidGrid: ({ imageWidth, imageHeight, cols, rows }) => {
        setLightboxFrameStatus(`图片 ${imageWidth}×${imageHeight} 无法按 ${cols}×${rows} 等分，请调整行列。`);
      },
      onPlayStateChange: (playing) => {
        dom.btnLightboxPlayToggle.textContent = playing ? "暂停" : "播放";
      },
    });
    glbViewer = new GlbTurntableViewer(dom.lightboxGlbCanvas, {
      onSceneLoaded: (scene) => {
        const dims = scene.bounds.size.map((n) => n.toFixed(1)).join("×");
        dom.lightboxGlbStats.textContent = `${scene.totalTriangles.toLocaleString()} 三角面${scene.truncated ? "（已抽稀显示）" : ""} · ${scene.materialCount} 材质 · 包围盒 ${dims} · 拖拽旋转 / 滚轮缩放`;
      },
      onError: (err) => {
        dom.lightboxGlbCanvas.classList.add("hidden");
        dom.lightboxGlbButtons.classList.add("hidden");
        const reason = err instanceof GlbViewerBudgetError ? "模型超出交互预览预算" : "无法显示交互预览";
        dom.lightboxGlbStats.textContent = `${reason} · 已显示模型体检信息（${err.message}）`;
      },
    });
    populateTtsModelAndVoiceSelects();
    renderProceduralSfxStudio();
    renderProcedural3DStudio();
    wireEvents();
    exposeTestHook();

    const savedTheme: WorkbenchTheme = (() => {
      try {
        return window.localStorage.getItem("pressmake.theme") === "light" ? "light" : "dark";
      } catch {
        return "dark";
      }
    })();
    await applyTheme(savedTheme).catch(() => {});

    const info = await desktop.getDesktopInfo().catch(() => null);
    state.desktopInfo = info;
    if (info) {
      dom.appWindow.setAttribute("data-platform", info.platform);
      if (info.platform === "win32") {
        syncWindowsTitlebarOverlayInset();
        window.addEventListener("resize", syncWindowsTitlebarOverlayInset);
      }
      dom.bridgePopTitle.textContent = `本机运行环境 · ${info.platform} (${info.arch})`;
      dom.bridgePopBody.textContent = `Electron ${info.electronVersion} · Node ${info.nodeVersion} · 游戏运行在离线安全沙箱，API Key 仅存本机系统保险箱。`;
    }

    await refreshAiConfiguration();
    state.engineCatalog = await desktop.listEngineCatalog().catch(() => []);
    await refreshManagedProjects();
    const existing = await refreshSnapshot();
    if (existing) {
      applyStageAspectForSkeleton(existing.project.skeletonId);
      await refreshChatHistory(existing);
      syncDraftFromSnapshot();
      renderTuningPanel();
      renderAssetsPanel();
      renderVersionPopover();
      showWorkspaceRecoveryBackup(existing);
      renderStream();
      updateStatusChrome();
      void refreshStorageUsage();
      if (isBlankUninitializedProject(existing)) {
        dom.welcomeOverlay.classList.add("hidden");
        if (existing.project.engineId === "godot-4") {
          await refreshGodotStatus();
        }
        updateStatusChrome();
        renderGodotUi();
      } else if (existing.project.engineId === "godot-4" && existing.pointers.previewRev === null) {
        dom.welcomeOverlay.classList.add("hidden");
        await refreshGodotStatus();
        updateStatusChrome();
        renderGodotUi();
      } else {
        await mountPreviewRevision({ captureFreeze: false });
      }
    } else {
      renderStream();
      updateStatusChrome();
    }
  } finally {
    resolveInitReady();
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  void init();
}
