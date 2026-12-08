/**
 * Re-exported from `@pressmake/protocol` so `@pressmake/agent` (`provider-registry.ts`)
 * and `@pressmake/workbench` (`ai-config.ts`) share one authoritative stock image model catalog.
 */
export {
  DEFAULT_OPENAI_UI_IMAGE_MODEL,
  DEFAULT_OPENROUTER_UI_IMAGE_MODEL,
  LEGACY_COMPAT_GOOGLE_UI_IMAGE_MODEL,
  RECOMMENDED_GOOGLE_UI_IMAGE_MODEL,
  REFRESHED_PROVIDER_IMAGE_MODEL_LISTS,
  REFRESHED_UI_IMAGE_MODELS,
  RETIRED_UI_IMAGE_MODELS,
  STOCK_BUILTIN_IMAGE_PROVIDER_BASE_URLS,
  buildTransparentAssetPrompt,
  getDefaultCustomImageModelsForProtocol,
  getRefreshedImageModelsForProvider,
  getReplacementImageModel,
  isRetiredImageModel,
  isStockBuiltinImageProvider,
  migrateBuiltinImageModelRef,
  migrateDeprecatedBuiltinImageSettings,
  resolveImageModelCapability,
  type DeprecatedImageModelMigration,
  type TransparentPromptOptions,
  type UiImageModelCapability,
  type UiImageModelStatus,
} from "@pressmake/protocol";
