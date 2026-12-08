import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPENAI_UI_IMAGE_MODEL,
  DEFAULT_OPENROUTER_UI_IMAGE_MODEL,
  RECOMMENDED_GOOGLE_UI_IMAGE_MODEL,
  REFRESHED_PROVIDER_IMAGE_MODEL_LISTS,
  type AiSettings,
} from "@pressmake/protocol";
import {
  DEFAULT_AI_SETTINGS,
  buildFallbackMediaCapabilities,
  getDefaultCustomImageModels,
  isRetiredImageModel,
  migrateDeprecatedBuiltinImageSettings,
  resolveEffectiveImageModel,
} from "./ai-config.js";

describe("ai-config — Single-Source Refreshed Image Models, Retired Migration & Custom Endpoint Preservation", () => {
  it("aligns pre-connect fallback catalog and custom protocol defaults 1:1 with single-source protocol catalog with zero retired stock IDs", () => {
    const fallback = buildFallbackMediaCapabilities(DEFAULT_AI_SETTINGS, ["openai", "google", "openrouter"]);

    for (const providerId of ["openai", "google", "openrouter"] as const) {
      const fbProvider = fallback.providers.find((p) => p.id === providerId);
      expect(fbProvider?.imageModels).toEqual([...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS[providerId]]);
    }

    for (const provider of fallback.providers) {
      for (const modelId of provider.imageModels) {
        expect(isRetiredImageModel(modelId), `${provider.id} fallback catalog still contains retired ${modelId}`).toBe(false);
      }
    }

    // Custom protocol defaults contain zero retired stock model IDs
    expect(getDefaultCustomImageModels("openai-images")).toEqual([DEFAULT_OPENAI_UI_IMAGE_MODEL]);
    expect(getDefaultCustomImageModels("gemini-image")).toEqual([RECOMMENDED_GOOGLE_UI_IMAGE_MODEL]);
    expect(getDefaultCustomImageModels("openrouter-chat-image")).toEqual([DEFAULT_OPENROUTER_UI_IMAGE_MODEL]);
    for (const proto of ["openai-images", "gemini-image", "openrouter-chat-image"] as const) {
      for (const m of getDefaultCustomImageModels(proto)) {
        expect(isRetiredImageModel(m)).toBe(false);
      }
    }
  });

  it("non-destructively migrates deprecated built-in image model selections across mediaDefaults, legacy media, and stock provider overrides", () => {
    const retiredOpenAiSettings: AiSettings = {
      ...DEFAULT_AI_SETTINGS,
      providers: {
        openai: { enabled: true, imageModels: ["gpt-image-1", "gpt-image-1-mini", "dall-e-3", "gpt-image-1.5"] },
        google: { enabled: true, imageModels: ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"] },
      },
      media: {
        imageProvider: "gemini",
        geminiImageModel: "gemini-3.1-flash-image-preview",
        geminiTtsModel: "gemini-3.1-flash-tts-preview",
        geminiTtsVoice: "Sadaltager",
      },
      mediaDefaults: {
        image: { providerId: "openai", modelId: "dall-e-3" },
      },
    };
    const originalSnapshot = structuredClone(retiredOpenAiSettings);

    const { settings: migrated, migrations, changed } = migrateDeprecatedBuiltinImageSettings(retiredOpenAiSettings);
    expect(changed).toBe(true);
    // Input object MUST NOT be mutated in place
    expect(retiredOpenAiSettings).toEqual(originalSnapshot);

    expect(migrated.mediaDefaults?.image).toEqual({
      providerId: "openai",
      modelId: DEFAULT_OPENAI_UI_IMAGE_MODEL,
    });
    expect(migrated.media?.geminiImageModel).toBe(RECOMMENDED_GOOGLE_UI_IMAGE_MODEL);
    expect(migrated.providers?.openai?.imageModels).toEqual([DEFAULT_OPENAI_UI_IMAGE_MODEL, "gpt-image-1.5"]);
    expect(migrated.providers?.google?.imageModels).toEqual([
      RECOMMENDED_GOOGLE_UI_IMAGE_MODEL,
      "gemini-2.5-flash-image",
    ]);
    expect(migrations.length).toBeGreaterThanOrEqual(5);

    // Fallback catalog and resolveEffectiveImageModel both resolve retired built-in selections cleanly
    const fallbackCaps = buildFallbackMediaCapabilities(retiredOpenAiSettings, ["openai", "google", "openrouter"]);
    expect(fallbackCaps.resolvedDefaults.image).toMatchObject({
      providerId: "openai",
      modelId: DEFAULT_OPENAI_UI_IMAGE_MODEL,
    });
    expect(resolveEffectiveImageModel(fallbackCaps, "openrouter::openai/gpt-5-image-mini")).toMatchObject({
      providerId: "openrouter",
      modelId: "openai/gpt-image-2.6",
    });
    expect(resolveEffectiveImageModel(fallbackCaps, "google::gemini-3.1-flash-image-preview")).toMatchObject({
      providerId: "google",
      modelId: RECOMMENDED_GOOGLE_UI_IMAGE_MODEL,
    });
  });

  it("NEVER silently overwrites or blocks user custom endpoints or built-in providers redirected to a custom baseUrl", () => {
    const customSettings: AiSettings = {
      ...DEFAULT_AI_SETTINGS,
      providers: {
        // User pointed OpenAI provider to a custom self-hosted proxy serving legacy model IDs
        openai: {
          enabled: true,
          baseUrl: "https://my-gateway.internal/v1",
          imageModels: ["gpt-image-1", "my-custom-sdxl"],
        },
      },
      customProviders: [
        {
          id: "my-local-flux",
          displayName: "My Local Flux Gateway",
          enabled: true,
          baseUrl: "http://127.0.0.1:8899/v1",
          capabilities: ["image"],
          llmProtocol: "openai-completions",
          imageProtocol: "openai-images",
          llmModels: [],
          // Even if the user's custom endpoint explicitly uses an old stock ID or custom ID, preserve verbatim!
          imageModels: ["gpt-image-1", "flux-custom-v9"],
          speechModels: [],
          sfxModels: [],
          musicModels: [],
          model3dModels: [],
        },
      ],
      mediaDefaults: {
        image: { providerId: "my-local-flux", modelId: "gpt-image-1" },
      },
    };

    const migration = migrateDeprecatedBuiltinImageSettings(customSettings);
    expect(migration.changed).toBe(false);
    expect(migration.migrations).toEqual([]);
    expect(migration.settings).toEqual(customSettings);

    const fallbackCaps = buildFallbackMediaCapabilities(customSettings, ["openai"]);

    // Fallback catalog preserves custom endpoint model IDs verbatim
    expect(fallbackCaps.resolvedDefaults.image).toMatchObject({
      providerId: "my-local-flux",
      modelId: "gpt-image-1",
    });
    expect(fallbackCaps.providers.find((p) => p.id === "openai")?.imageModels).toEqual([
      "gpt-image-1",
      "my-custom-sdxl",
    ]);
    expect(resolveEffectiveImageModel(fallbackCaps, "openai::gpt-image-1")).toMatchObject({
      providerId: "openai",
      modelId: "gpt-image-1",
    });
    expect(resolveEffectiveImageModel(fallbackCaps, "my-local-flux::flux-custom-v9")).toMatchObject({
      providerId: "my-local-flux",
      modelId: "flux-custom-v9",
    });
  });

  it("compares endpoint paths case-sensitively and keeps a configured custom model outside the listed models", () => {
    const settings: AiSettings = {
      ...DEFAULT_AI_SETTINGS,
      providers: { openai: { baseUrl: "https://api.openai.com/V1", imageModels: ["custom-image"] } },
      mediaDefaults: { image: { providerId: "openai", modelId: "dall-e-3" } },
    };
    expect(migrateDeprecatedBuiltinImageSettings(settings).changed).toBe(false);
    const caps = buildFallbackMediaCapabilities(settings, ["openai"]);
    expect(caps.resolvedDefaults.image?.modelId).toBe("dall-e-3");
    expect(resolveEffectiveImageModel(caps, "openai::gpt-image-1")?.modelId).toBe("gpt-image-1");
    const stock = buildFallbackMediaCapabilities({
      ...settings, providers: { openai: { baseUrl: "https://API.OPENAI.COM/v1/", imageModels: ["custom-image"] } },
    }, ["openai"]);
    expect(stock.resolvedDefaults.image?.modelId).toBe(DEFAULT_OPENAI_UI_IMAGE_MODEL);
    expect(stock.providers.find((provider) => provider.id === "openai")?.imageModels).toEqual([
      ...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openai, "custom-image",
    ]);
  });
});
