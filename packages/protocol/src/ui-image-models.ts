import type { AiSettings, ImageAdapterProtocol, MediaModelRef } from "./agent.js";

/**
 * Single source of truth for PressMake's active & retired stock image model catalog,
 * capability flags, custom-protocol defaults, and non-destructive migration helpers.
 *
 * Shared by both `@pressmake/agent` (`provider-registry.ts`) and `@pressmake/workbench`
 * (`ai-config.ts`) so pre-connect fallback catalogs and connected provider catalogs
 * never drift or re-introduce retired stock image IDs.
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

/** Built-in stock base URLs used to detect when a built-in provider has been redirected to a custom endpoint. */
export const STOCK_BUILTIN_IMAGE_PROVIDER_BASE_URLS: Readonly<Record<string, string>> = Object.freeze({
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  openrouter: "https://openrouter.ai/api/v1",
});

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
 * Drop-in refreshed model lists per built-in provider shared by both `provider-registry.ts`
 * and workbench `ai-config.ts`.
 */
export const REFRESHED_PROVIDER_IMAGE_MODEL_LISTS = Object.freeze({
  openai: Object.freeze(["gpt-image-2.6", "gpt-image-1.5"] as const),
  google: Object.freeze(["nano-banana-2.1", "gemini-2.5-flash-image"] as const),
  openrouter: Object.freeze(["google/gemini-2.5-flash-image-preview", "openai/gpt-image-2.6"] as const),
});

/**
 * Non-retired default placeholder model lists used ONLY when a custom provider
 * declares image capability without specifying any user-supplied `imageModels`.
 */
export function getDefaultCustomImageModelsForProtocol(proto: ImageAdapterProtocol): string[] {
  if (proto === "gemini-image") return [RECOMMENDED_GOOGLE_UI_IMAGE_MODEL];
  if (proto === "openai-images") return [DEFAULT_OPENAI_UI_IMAGE_MODEL];
  if (proto === "openrouter-chat-image") return [DEFAULT_OPENROUTER_UI_IMAGE_MODEL];
  return ["default-image"];
}

const ALL_KNOWN_MODELS = [...REFRESHED_UI_IMAGE_MODELS, ...RETIRED_UI_IMAGE_MODELS];

export function isRetiredImageModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return RETIRED_UI_IMAGE_MODELS.some((m) => m.modelId.toLowerCase() === normalized);
}

export function getReplacementImageModel(modelId: string, providerId?: string): string | undefined {
  const normalized = modelId.trim().toLowerCase();
  const normProvider = providerId?.trim().toLowerCase();
  if (normProvider) {
    const exact = ALL_KNOWN_MODELS.find(
      (m) => m.modelId.toLowerCase() === normalized && m.providerId.toLowerCase() === normProvider,
    );
    if (exact?.replacementModelId) return exact.replacementModelId;
  }
  return ALL_KNOWN_MODELS.find((m) => m.modelId.toLowerCase() === normalized)?.replacementModelId;
}

export function getRefreshedImageModelsForProvider(providerId: string): readonly UiImageModelCapability[] {
  const normalized = providerId.trim().toLowerCase();
  return REFRESHED_UI_IMAGE_MODELS.filter((m) => m.providerId.toLowerCase() === normalized);
}

function normalizeEndpointUrl(raw?: string | null): string {
  const value = raw?.trim() ?? "";
  if (!value) return "";
  try {
    return new URL(value).href.replace(/\/+$/, "");
  } catch {
    return value;
  }
}

/**
 * Returns true when `providerId` is a stock built-in image provider using its default upstream endpoint
 * (i.e., NOT a custom provider and NOT redirected to a custom/self-hosted baseUrl).
 */
export function isStockBuiltinImageProvider(
  providerId: string,
  settings?: Pick<AiSettings, "providers" | "customProviders">,
): boolean {
  const normId = providerId.trim().toLowerCase();
  if (!Object.hasOwn(STOCK_BUILTIN_IMAGE_PROVIDER_BASE_URLS, normId)) return false;
  const stockUrl = STOCK_BUILTIN_IMAGE_PROVIDER_BASE_URLS[normId];
  if (settings?.customProviders?.some((c) => c.id.trim().toLowerCase() === normId)) {
    return false;
  }
  const overrideUrl = settings?.providers?.[normId]?.baseUrl?.trim();
  if (overrideUrl && normalizeEndpointUrl(overrideUrl) !== normalizeEndpointUrl(stockUrl)) {
    return false;
  }
  return true;
}

export function resolveBuiltinImageModelList(
  providerId: string,
  stock: readonly string[],
  settings: Pick<AiSettings, "providers" | "customProviders">,
): string[] {
  const overrides = (settings.providers?.[providerId]?.imageModels ?? []).map((id) => id.trim()).filter(Boolean);
  if (overrides.length && Object.hasOwn(STOCK_BUILTIN_IMAGE_PROVIDER_BASE_URLS, providerId) &&
      !isStockBuiltinImageProvider(providerId, settings)) return [...new Set(overrides)];
  return [...new Set([...stock, ...overrides])];
}

export function resolveConfiguredImageModel(settings: AiSettings): MediaModelRef | null | undefined {
  if (settings.mediaDefaults?.image !== undefined) return settings.mediaDefaults.image;
  if (settings.media?.imageProvider === "codex") return { providerId: "codex-cli", modelId: "codex-image" };
  if (settings.media?.imageProvider === "gemini") return { providerId: "google", modelId: settings.media.geminiImageModel };
  return undefined;
}

export function resolveLegacyAutoGeminiModel(settings: AiSettings): MediaModelRef | undefined {
  const media = settings.media;
  if (!media || media.imageProvider !== "auto" || settings.mediaDefaults?.image !== undefined) return undefined;
  if (media.geminiImageModel === LEGACY_COMPAT_GOOGLE_UI_IMAGE_MODEL && isStockBuiltinImageProvider("google", settings)) {
    return undefined;
  }
  return { providerId: "google", modelId: media.geminiImageModel };
}

export interface DeprecatedImageModelMigration {
  readonly scope: "mediaDefaults.image" | "media.geminiImageModel" | "providers.imageModels";
  readonly providerId: string;
  readonly fromModelId: string;
  readonly toModelId: string;
}

/**
 * Migrates a single built-in stock image `MediaModelRef` when it points to a retired model on a stock
 * built-in provider. Custom endpoints and built-in providers redirected to a custom baseUrl are NEVER modified.
 */
export function migrateBuiltinImageModelRef(
  ref: MediaModelRef,
  settings?: Pick<AiSettings, "providers" | "customProviders">,
): {
  readonly ref: MediaModelRef;
  readonly migrated: boolean;
  readonly fromModelId?: string;
  readonly toModelId?: string;
} {
  if (!isStockBuiltinImageProvider(ref.providerId, settings)) {
    return { ref, migrated: false };
  }
  const retired = RETIRED_UI_IMAGE_MODELS.find(
    (m) =>
      m.providerId.toLowerCase() === ref.providerId.trim().toLowerCase() &&
      m.modelId.toLowerCase() === ref.modelId.trim().toLowerCase(),
  );
  if (!retired?.replacementModelId) {
    return { ref, migrated: false };
  }
  return {
    ref: { providerId: ref.providerId, modelId: retired.replacementModelId },
    migrated: true,
    fromModelId: ref.modelId,
    toModelId: retired.replacementModelId,
  };
}

/**
 * Non-destructive migration helper for saved `AiSettings`:
 * - Migrates retired stock model IDs on stock built-in providers (`openai`, `google`, `openrouter`)
 *   in `mediaDefaults.image`, legacy `media.geminiImageModel`, and `providers[id].imageModels`.
 * - NEVER mutates the caller's object in place.
 * - NEVER overwrites or blocks custom provider endpoints (`customProviders`) or built-in providers
 *   redirected to a user-supplied custom `baseUrl`.
 */
export function migrateDeprecatedBuiltinImageSettings(settings: AiSettings): {
  readonly settings: AiSettings;
  readonly migrations: readonly DeprecatedImageModelMigration[];
  readonly changed: boolean;
} {
  const migrations: DeprecatedImageModelMigration[] = [];
  let nextMediaDefaults = settings.mediaDefaults;
  let nextMedia = settings.media;
  let nextProviders = settings.providers;

  if (settings.mediaDefaults?.image) {
    const res = migrateBuiltinImageModelRef(settings.mediaDefaults.image, settings);
    if (res.migrated && res.fromModelId && res.toModelId) {
      nextMediaDefaults = {
        ...settings.mediaDefaults,
        image: res.ref,
      };
      migrations.push({
        scope: "mediaDefaults.image",
        providerId: res.ref.providerId,
        fromModelId: res.fromModelId,
        toModelId: res.toModelId,
      });
    }
  }

  if (settings.media?.geminiImageModel && isStockBuiltinImageProvider("google", settings)) {
    const res = migrateBuiltinImageModelRef(
      { providerId: "google", modelId: settings.media.geminiImageModel },
      settings,
    );
    if (res.migrated && res.fromModelId && res.toModelId) {
      nextMedia = {
        ...settings.media,
        geminiImageModel: res.toModelId,
      };
      migrations.push({
        scope: "media.geminiImageModel",
        providerId: "google",
        fromModelId: res.fromModelId,
        toModelId: res.toModelId,
      });
    }
  }

  if (settings.providers) {
    let providersChanged = false;
    const clonedProviders: NonNullable<AiSettings["providers"]> = { ...settings.providers };
    for (const [providerId, override] of Object.entries(settings.providers)) {
      if (!override?.imageModels || override.imageModels.length === 0) continue;
      if (!isStockBuiltinImageProvider(providerId, settings)) continue;
      let listChanged = false;
      const migratedList: string[] = [];
      const seen = new Set<string>();
      for (const modelId of override.imageModels) {
        const res = migrateBuiltinImageModelRef({ providerId, modelId }, settings);
        const effectiveId = res.ref.modelId;
        if (res.migrated && res.fromModelId && res.toModelId) {
          listChanged = true;
          migrations.push({
            scope: "providers.imageModels",
            providerId,
            fromModelId: res.fromModelId,
            toModelId: res.toModelId,
          });
        }
        if (!seen.has(effectiveId)) {
          seen.add(effectiveId);
          migratedList.push(effectiveId);
        }
      }
      if (listChanged) {
        providersChanged = true;
        clonedProviders[providerId] = {
          ...override,
          imageModels: migratedList,
        };
      }
    }
    if (providersChanged) {
      nextProviders = clonedProviders;
    }
  }

  if (migrations.length === 0) {
    return { settings, migrations, changed: false };
  }

  return {
    settings: {
      ...settings,
      ...(nextMediaDefaults !== undefined ? { mediaDefaults: nextMediaDefaults } : {}),
      ...(nextMedia !== undefined ? { media: nextMedia } : {}),
      ...(nextProviders !== undefined ? { providers: nextProviders } : {}),
    },
    migrations,
    changed: true,
  };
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
