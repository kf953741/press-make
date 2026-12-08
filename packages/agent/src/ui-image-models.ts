/**
 * Refreshed image model catalog & capability flags for high-craft Game UI & sprite asset generation.
 *
 * Replaces retired OpenAI stock IDs (`gpt-image-1`, `gpt-image-1-mini`, `dall-e-3`),
 * retired Google `gemini-3.1-flash-image-preview`, and 0-provider OpenRouter `openai/gpt-5-image-mini`.
 * Designed to be imported directly by `provider-registry.ts` at merge integration.
 */

export type UiImageModelStatus = "recommended" | "legacy-compat" | "retired";

export interface UiImageModelCapability {
  readonly providerId: "openai" | "google" | "openrouter" | "codex-cli" | (string & {});
  readonly modelId: string;
  readonly status: UiImageModelStatus;
  /** Whether the upstream wire protocol accepts native PNG transparency (`background: "transparent"`). */
  readonly supportsNativeAlpha: boolean;
  /** Whether the adapter forwards inline raster reference images on the image generation route. */
  readonly supportsInlineReferences: boolean;
  /** Whether an `/images/edits` route can be used when reference-guided editing is added. */
  readonly supportsImageEditsRoute?: boolean;
  /** Non-retired recommended replacement when `status === "retired"` or sunsetting. */
  readonly replacementModelId?: string;
  /** Upstream scheduled shutdown date (ISO YYYY-MM-DD) when announced. */
  readonly sunsetDate?: string;
  readonly notes?: string;
}

export const DEFAULT_OPENAI_UI_IMAGE_MODEL = "gpt-image-2.6";
export const RECOMMENDED_GOOGLE_UI_IMAGE_MODEL = "nano-banana-2.1";
export const LEGACY_COMPAT_GOOGLE_UI_IMAGE_MODEL = "gemini-2.5-flash-image";
export const DEFAULT_OPENROUTER_UI_IMAGE_MODEL = "google/gemini-2.5-flash-image-preview";

/** Active, non-retired image models recommended for PressMake UI & sprite generation. */
export const REFRESHED_UI_IMAGE_MODELS: readonly UiImageModelCapability[] = [
  {
    providerId: "openai",
    modelId: "gpt-image-2.6",
    status: "recommended",
    supportsNativeAlpha: true,
    supportsInlineReferences: false,
    supportsImageEditsRoute: true,
    notes: "Current OpenAI image model with native transparent PNG output (`background: 'transparent'`).",
  },
  {
    providerId: "openai",
    modelId: "gpt-image-1.5",
    status: "recommended",
    supportsNativeAlpha: true,
    supportsInlineReferences: false,
    supportsImageEditsRoute: true,
    notes: "Secondary active OpenAI image model with native alpha PNG output.",
  },
  {
    providerId: "google",
    modelId: "nano-banana-2.1",
    status: "recommended",
    supportsNativeAlpha: false,
    supportsInlineReferences: true,
    notes: "Google recommended general image model with up to 6 inline raster references (use clean chroma backdrop).",
  },
  {
    providerId: "google",
    modelId: "gemini-2.5-flash-image",
    status: "legacy-compat",
    supportsNativeAlpha: false,
    supportsInlineReferences: true,
    replacementModelId: "nano-banana-2.1",
    sunsetDate: "2027-03-15",
    notes: "Active until 2027-03-15; supports up to 6 inline raster references with uniform chroma backdrop.",
  },
  {
    providerId: "openrouter",
    modelId: "google/gemini-2.5-flash-image-preview",
    status: "recommended",
    supportsNativeAlpha: false,
    supportsInlineReferences: true,
    notes: "OpenRouter multimodal chat image route supporting inline raster references.",
  },
  {
    providerId: "openrouter",
    modelId: "openai/gpt-image-2.6",
    status: "recommended",
    supportsNativeAlpha: true,
    supportsInlineReferences: false,
    notes: "Active OpenRouter OpenAI image route replacing 0-provider openai/gpt-5-image-mini.",
  },
  {
    providerId: "codex-cli",
    modelId: "codex-image",
    status: "recommended",
    supportsNativeAlpha: false,
    supportsInlineReferences: true,
    notes: "Local Codex CLI image thread supporting up to 4 raster references; request-level alpha depends on backend.",
  },
] as const;

/** Retired or zero-provider legacy stock IDs tracked for migration warnings and replacement lookups. */
export const RETIRED_UI_IMAGE_MODELS: readonly UiImageModelCapability[] = [
  {
    providerId: "openai",
    modelId: "gpt-image-1",
    status: "retired",
    supportsNativeAlpha: true,
    supportsInlineReferences: false,
    replacementModelId: "gpt-image-2.6",
    notes: "Retired OpenAI stock image model; migrate to gpt-image-2.6.",
  },
  {
    providerId: "openai",
    modelId: "gpt-image-1-mini",
    status: "retired",
    supportsNativeAlpha: true,
    supportsInlineReferences: false,
    replacementModelId: "gpt-image-2.6",
    notes: "Retired December 1; migrate to gpt-image-2.6.",
  },
  {
    providerId: "openai",
    modelId: "dall-e-3",
    status: "retired",
    supportsNativeAlpha: false,
    supportsInlineReferences: false,
    replacementModelId: "gpt-image-2.6",
    notes: "Retired OpenAI image model without native alpha; migrate to gpt-image-2.6.",
  },
  {
    providerId: "google",
    modelId: "gemini-3.1-flash-image-preview",
    status: "retired",
    supportsNativeAlpha: false,
    supportsInlineReferences: true,
    replacementModelId: "nano-banana-2.1",
    notes: "Retired Google preview image model; migrate to nano-banana-2.1.",
  },
  {
    providerId: "openrouter",
    modelId: "openai/gpt-5-image-mini",
    status: "retired",
    supportsNativeAlpha: false,
    supportsInlineReferences: false,
    replacementModelId: "openai/gpt-image-2.6",
    notes: "Zero active providers on OpenRouter; migrate to openai/gpt-image-2.6 or google/gemini-2.5-flash-image-preview.",
  },
] as const;

/**
 * Drop-in refreshed model lists per built-in provider for `provider-registry.ts` integration.
 */
export const REFRESHED_PROVIDER_IMAGE_MODEL_LISTS = Object.freeze({
  openai: Object.freeze(["gpt-image-2.6", "gpt-image-1.5"] as const),
  google: Object.freeze(["nano-banana-2.1", "gemini-2.5-flash-image"] as const),
  openrouter: Object.freeze(["google/gemini-2.5-flash-image-preview", "openai/gpt-image-2.6"] as const),
});

const ALL_KNOWN_MODELS = [...REFRESHED_UI_IMAGE_MODELS, ...RETIRED_UI_IMAGE_MODELS];

export function isRetiredImageModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return RETIRED_UI_IMAGE_MODELS.some((m) => m.modelId.toLowerCase() === normalized);
}

export function getReplacementImageModel(modelId: string): string | undefined {
  const normalized = modelId.trim().toLowerCase();
  return ALL_KNOWN_MODELS.find((m) => m.modelId.toLowerCase() === normalized)?.replacementModelId;
}

export function getRefreshedImageModelsForProvider(providerId: string): readonly UiImageModelCapability[] {
  const normalized = providerId.trim().toLowerCase();
  return REFRESHED_UI_IMAGE_MODELS.filter((m) => m.providerId.toLowerCase() === normalized);
}

/**
 * Resolves native-alpha and inline-reference capabilities for any built-in or custom model ID.
 */
export function resolveImageModelCapability(
  providerId: string,
  modelId: string,
): UiImageModelCapability {
  const normProvider = providerId.trim().toLowerCase();
  const normModel = modelId.trim().toLowerCase();
  const exact = ALL_KNOWN_MODELS.find(
    (m) => m.modelId.toLowerCase() === normModel && m.providerId.toLowerCase() === normProvider,
  ) ?? ALL_KNOWN_MODELS.find((m) => m.modelId.toLowerCase() === normModel);
  if (exact) return exact;

  const isGptImage = /(?:^|\/)gpt-image/i.test(normModel);
  const isGeminiOrOpenRouter =
    normProvider === "google" ||
    normProvider === "openrouter" ||
    normProvider === "codex-cli" ||
    /gemini|nano-banana/i.test(normModel);

  return {
    providerId: providerId.trim() || "custom",
    modelId: modelId.trim() || "unknown",
    status: "recommended",
    supportsNativeAlpha: isGptImage,
    supportsInlineReferences: isGeminiOrOpenRouter && !isGptImage,
    ...(isGptImage ? { supportsImageEditsRoute: true } : {}),
  };
}

export interface TransparentPromptOptions {
  /** Whether the selected model/wire request natively outputs true PNG alpha. */
  readonly supportsNativeAlpha?: boolean;
  /** Optional explicit flat chroma backdrop color phrase when native alpha is unsupported. */
  readonly chromaKeyLabel?: string;
}

/**
 * Appends clean transparency instructions tailored to model capabilities:
 * - Native-alpha models request clean true transparency with generous margin.
 * - Chroma-backdrop models request a single solid uniform color and reject painted checkerboards.
 */
export function buildTransparentAssetPrompt(
  rawPrompt: string,
  opts: TransparentPromptOptions = {},
): string {
  const base = rawPrompt.trim();
  if (!base) return "";
  if (opts.supportsNativeAlpha) {
    return `${base}\n\nRender the subject isolated on a true transparent alpha background with a clean exterior margin and crisp silhouette edges. Never draw a checkerboard pattern or external drop shadows reaching the edges. Preserve lettering explicitly requested as part of the subject and omit unrequested baked UI text.`;
  }
  const colorLabel = opts.chromaKeyLabel?.trim()
    ? `single solid uniform ${opts.chromaKeyLabel.trim()} background color`
    : "single solid uniform background color";
  return `${base}\n\nRender the subject cleanly isolated on a ${colorLabel} with crisp edges and a clean exterior margin so the background can be cleanly removed. Never draw a painted checkerboard pattern or backdrop gradients. Preserve lettering explicitly requested as part of the subject and omit unrequested baked UI text.`;
}
