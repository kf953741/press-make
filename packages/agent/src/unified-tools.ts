import { KITBASH_RECIPES } from "@pressmake/core";
import {
  ACTOR_BUDGET_TIERS,
  GLB_RUNTIME_PROFILES,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  MediaOperationKindSchema,
  PROP_3D_PRESETS,
  SimulationStrategySchema,
} from "@pressmake/protocol";
import { AUDIO_PRESETS } from "./media-tools.js";
import type {
  CodexDynamicToolSpec,
  UnifiedHostToolCallbacks,
  UnifiedHostToolContext,
} from "./host-tools.js";
import {
  DEFAULT_TOOL_SURFACE,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  QUARANTINED_UNIFIED_TOOL_NAMES,
  resolveToolSurface,
  type HostToolSurface,
} from "./legacy-compat-quarantine.js";
import { DEFAULT_OPERATION_REGISTRY } from "./operation-registry.js";

export { DEFAULT_TOOL_SURFACE, LEGACY_TO_UNIFIED_TOOL_MAP, resolveToolSurface, type HostToolSurface };

export const UNIFIED_TOOL_NAMES = QUARANTINED_UNIFIED_TOOL_NAMES;

export type UnifiedToolName = (typeof UNIFIED_TOOL_NAMES)[number];

export type ContextToolAction = "stage_context" | "blender_status" | "art_kit_list";

export type AssetReadOnlyAction = "library_search" | "check_pixel_art" | "inspect_glb";
export type AssetWriteAction =
  | "library_use"
  | "library_import"
  | "generate_image"
  | "process_image"
  | "generate_3d_model"
  | "generate_3d_prop"
  | "generate_kitbash"
  | "materialize_art_kit"
  | "process_3d_actor"
  | "blend_to_glb"
  | "resume_media";
export type AssetToolAction = AssetReadOnlyAction | AssetWriteAction;

export type AudioToolAction = "procedural" | "sfx" | "music" | "tts";
export type VerifyToolAction = "playtest_candidate" | "play_session" | "simulate";
export type PlanToolAction = "ask_questionnaire" | "submit_plan";
export type GodotToolAction = "status" | "run_headless" | "export_web";

export const CONTEXT_TOOL_ACTIONS: readonly ContextToolAction[] = [
  "stage_context",
  "blender_status",
  "art_kit_list",
];

export const ASSET_READ_ONLY_ACTIONS: readonly AssetReadOnlyAction[] = [
  "library_search",
  "check_pixel_art",
  "inspect_glb",
];

export const ASSET_CORE_WRITE_ACTIONS: readonly AssetWriteAction[] = [
  "library_use",
  "library_import",
  "process_image",
  "generate_3d_prop",
  "generate_kitbash",
  "materialize_art_kit",
  "process_3d_actor",
  "blend_to_glb",
];

export const UNIFIED_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<UnifiedToolName>([
  "pressmake_context",
  "pressmake_asset",
  "pressmake_plan",
  "pressmake_godot",
]);

export const UNIFIED_WRITE_ONLY_TOOLS: ReadonlySet<string> = new Set<UnifiedToolName>([
  "pressmake_audio",
  "pressmake_tuning",
  "pressmake_verify",
]);

const UNIFIED_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(UNIFIED_TOOL_NAMES);

export type UnifiedToolAvailability = {
  mode: UnifiedHostToolContext["mode"];
  engineId?: string | undefined;
  toolSurface?: HostToolSurface | undefined;
  callbacks?:
    | (Partial<Record<keyof UnifiedHostToolCallbacks, unknown>> & {
        godot?: { probeStatus?: unknown; runHeadless?: unknown; exportWeb?: unknown } | undefined;
        toolSurface?: HostToolSurface | undefined;
      })
    | undefined;
};

export interface ResolvedHostToolDispatch {
  unifiedToolName: UnifiedToolName;
  action?: string;
  legacyToolName: string;
  legacyArgs: Record<string, unknown>;
  readOnly: boolean;
}

export function isUnifiedToolName(name: string): name is UnifiedToolName {
  return UNIFIED_TOOL_NAME_SET.has(name);
}

export function listUnifiedHostToolNames(): string[] {
  return [...UNIFIED_TOOL_NAMES];
}

/**
 * Godot 4 is an optional engine plugin. Expose Godot tools ONLY for godot-4 projects
 * (or when Godot callbacks are explicitly wired without a non-Godot web engineId).
 */
export function isGodotToolEnabled(ctx: Pick<UnifiedToolAvailability, "engineId" | "callbacks">): boolean {
  if (ctx.engineId !== undefined) {
    return ctx.engineId === "godot-4";
  }
  return Boolean(ctx.callbacks?.godot);
}

const mediaOperationProperty = {
  type: "string",
  description: "Stable operation ID from a previous response. Reuse it for the same request after a verified rejection.",
};

const assetProfileProperty = {
  type: "string",
  enum: [...GLB_RUNTIME_PROFILES],
  description: "Intended runtime capability: static visual, skinned humanoid, or vehicle with four independent wheels.",
};

function buildContextToolSpec(): CodexDynamicToolSpec {
  return {
    type: "function",
    name: "pressmake_context",
    description:
      "Inspect project state and local offline creative tooling. Actions: `stage_context` (default — reads src/config.json, src/assets.manifest.json, design-constraints.json), `blender_status` (check local Blender 4.0+ CLI), `art_kit_list` (list bundled offline HDRIs, PBR textures, and fallback GLBs).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...CONTEXT_TOOL_ACTIONS],
          description: "Inspection action to run (default: stage_context).",
        },
      },
    },
  };
}

function buildAssetToolSpec(ctx: UnifiedToolAvailability): CodexDynamicToolSpec {
  const isPlan = ctx.mode === "plan";
  const enabledActions: AssetToolAction[] = [...ASSET_READ_ONLY_ACTIONS];
  const actionDocs: string[] = [
    "`library_search` (search workspace & local libraries by query/kind)",
    "`check_pixel_art` (inspect PNG pixel-art grid/palette/alpha/outline)",
    "`inspect_glb` (inspect .glb meshes/triangles/bounds/runtime readiness)",
  ];

  const resumeEnabled = !isPlan && Boolean(ctx.callbacks?.resumeMediaOperation);
  const model3dEnabled = !isPlan && Boolean(ctx.callbacks?.generateModel3d);
  const triangleBudgetConsumers = [
    "inspect_glb",
    ...(model3dEnabled ? ["generate_3d_model"] : []),
    ...(resumeEnabled ? ["resume_media"] : []),
  ].join(" / ");

  const properties: Record<string, unknown> = {
    action: {
      type: "string",
      enum: enabledActions,
      description: "Asset pipeline action to execute.",
    },
    query: { type: "string", description: "library_search: optional substring filter." },
    kind: {
      type: "string",
      enum: resumeEnabled
        ? Array.from(new Set(["all", "image", "audio", "model3d", ...MediaOperationKindSchema.options]))
        : ["all", "image", "audio", "model3d"],
      description: resumeEnabled
        ? "library_search filter (all|image|audio|model3d) or resume_media kind (image|speech|sfx|music|model3d)."
        : "library_search: asset kind filter (all|image|audio|model3d).",
    },
    path: { type: "string", description: "check_pixel_art / inspect_glb: workspace-relative file path." },
    expectedWidth: { type: "number", description: "check_pixel_art: expected logical width." },
    expectedHeight: { type: "number", description: "check_pixel_art: expected logical height." },
    maxColors: { type: "number", description: "check_pixel_art: max allowed color count." },
    outlineHex: { type: "string", description: "check_pixel_art: expected 6-digit hex outline color." },
    baselineRow: { type: "number", description: "check_pixel_art: expected feet baseline row." },
    assetProfile: assetProfileProperty,
    maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000, description: `${triangleBudgetConsumers}: maximum realtime triangle budget.` },
  };

  if (!isPlan) {
    enabledActions.push(...ASSET_CORE_WRITE_ACTIONS);
    actionDocs.push(
      "`library_use` / `library_import` (copy verified library asset into workspace & CREDITS.md)",
      "`process_image` (bg_remove, trim, crop, resize, grid_split, fix_pixel_art, normalize_frames, make_tileable, derive_pbr)",
      "`generate_3d_prop` (zero-cost procedural low-poly .glb prop)",
      "`generate_kitbash` (parametric Blender 4.0+ multi-material kitbash .glb)",
      "`materialize_art_kit` (copy requested offline Art Kit IDs into workspace)",
      "`process_3d_actor` (normalize/decimate/auto-rig/WebP-optimize .glb + emit .actor.json)",
      "`blend_to_glb` (convert workspace .blend to .glb via Blender 4.0+)",
    );

    Object.assign(properties, {
      assetId: { type: "string", description: "library_use / library_import: verified asset ID from library_search." },
      targetPath: { type: "string", description: "library_use / library_import: destination workspace path." },
      writeCredits: { type: "boolean", description: "library_use / library_import: record attribution in CREDITS.md." },
      inputPath: { type: "string", description: "process_image / blend_to_glb / process_3d_actor: workspace-relative input path." },
      outputPath: { type: "string", description: "Workspace-relative output path (.png/.jpg/.webp/.glb or recovered media path)." },
      outputDir: { type: "string", description: "process_image (grid_split): output directory." },
      prefix: { type: "string", description: "process_image (grid_split): frame filename prefix." },
      op: {
        type: "string",
        enum: [
          "bg_remove", "trim", "crop", "resize", "grid_split", "fix_pixel_art",
          "normalize_frames", "make_tileable", "derive_pbr",
        ],
        description: "process_image: image processing operation.",
      },
      tolerance: { type: "number" },
      keyColorHex: { type: "string" },
      feather: { type: "number" },
      padding: { type: "number" },
      x: { type: "number" },
      y: { type: "number" },
      width: { type: "number" },
      height: { type: "number" },
      interpolation: { type: "string", enum: ["nearest", "bilinear"] },
      cols: { type: "number" },
      rows: { type: "number" },
      skipEmpty: { type: "boolean" },
      emitAtlasJson: { type: "boolean" },
      atlasPath: { type: "string" },
      targetWidth: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
      targetHeight: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
      mergeDistance: { type: "number" },
      preserveScale: { type: "boolean" },
      despill: { type: "boolean" },
      removeInteriorHoles: { type: "boolean" },
      anchor: { type: "string", enum: ["bottom-center", "center"] },
      alphaThreshold: { type: "number", minimum: 0, maximum: 254 },
      blendFraction: { type: "number", minimum: 0.02, maximum: 0.5 },
      normalOutputPath: { type: "string" },
      roughnessOutputPath: { type: "string" },
      normalStrength: { type: "number", minimum: 0, maximum: 32 },
      normalConvention: { type: "string", enum: ["opengl", "directx"] },
      preset: { type: "string", enum: [...PROP_3D_PRESETS], description: "generate_3d_prop: procedural prop preset." },
      primaryHex: { type: "string" },
      accentHex: { type: "string" },
      scale: { type: "number", minimum: 0.2, maximum: 10 },
      seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
      recipe: { type: "string", enum: [...KITBASH_RECIPES], description: "generate_kitbash: Blender kitbash recipe." },
      palette: { type: "string", description: "generate_kitbash: optional palette preset." },
      timeoutMs: { type: "number", description: "generate_kitbash / blend_to_glb: timeout in ms." },
      assetIds: {
        type: "array",
        minItems: 1,
        maxItems: 24,
        items: { type: "string" },
        description: "materialize_art_kit: exact asset IDs from pressmake_context(action='art_kit_list').",
      },
      targetSubdir: { type: "string", description: "materialize_art_kit: target directory (default assets/art-kit)." },
      actorId: { type: "string", description: "process_3d_actor: semantic actor identifier." },
      role: { type: "string", enum: ["humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"] },
      budgetTier: { type: "string", enum: [...ACTOR_BUDGET_TIERS] },
      stylePreset: { type: "string", enum: ["pbr", "cel-stylized"] },
      styleMode: { type: "string", enum: ["stylized-cel", "unbound-neon", "pbr"] },
      bakeSmoothNormals: { type: "boolean" },
      targetHeightMeters: { type: "number" },
      maxTriangles: { type: "integer", minimum: 100, maximum: 300000 },
      maxTextureDimension: { type: "integer", minimum: 256, maximum: 4096 },
      textureEncoding: { type: "string", enum: ["webp", "preserve"] },
      preserveOriginalGeometry: { type: "boolean" },
      autoRig: { type: "boolean" },
    });

    if (ctx.callbacks?.generateImage) {
      enabledActions.push("generate_image");
      actionDocs.push(
        "`generate_image` (generate 2D sprite/tile/background via configured image provider; supports waitSeconds 0..90, default 15s—pass 0 to batch in background)",
      );
      Object.assign(properties, {
        prompt: { type: "string", description: "Visual description for generate_image / generate_3d_model." },
        operationId: mediaOperationProperty,
        waitSeconds: {
          type: "number",
          minimum: 0,
          maximum: 90,
          description: "Optional wait window in seconds (0..90). 0 queues/peeks without blocking.",
        },
        slotId: { type: "string", description: "generate_image: existing manifest slot ID." },
        assetKind: { type: "string", enum: ["sprite", "spritesheet", "background", "poster"] },
        providerId: { type: "string" },
        modelId: { type: "string" },
        aspectRatio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"] },
        transparentBackground: { type: "boolean" },
        ignoreArtDirection: { type: "boolean" },
        referencePaths: { type: "array", maxItems: 6, items: { type: "string" } },
      });
    }

    if (ctx.callbacks?.generateModel3d) {
      enabledActions.push("generate_3d_model");
      actionDocs.push(
        "`generate_3d_model` (queue PBR .glb 3D model in host background; defaults to waitSeconds=0 so you can write code immediately and collect later via resume_media)",
      );
      Object.assign(properties, {
        prompt: { type: "string", description: "Visual description for generate_image / generate_3d_model." },
        operationId: mediaOperationProperty,
        waitSeconds: {
          type: "number",
          minimum: 0,
          maximum: 90,
          description: "Optional wait window in seconds (0..90). 0 queues/peeks without blocking.",
        },
        providerId: { type: "string" },
        modelId: { type: "string" },
        mode: { type: "string", enum: ["text-to-3d", "image-to-3d"] },
        referencePath: { type: "string", description: "generate_3d_model: workspace-relative reference image path." },
        targetPolycount: { type: "integer", minimum: 100, maximum: 300000 },
        assetUsage: { type: "string", enum: ["realtime", "source"] },
        texture: { type: "boolean" },
        pbr: { type: "boolean" },
        rig: { type: "boolean" },
      });
    }

    if (ctx.callbacks?.resumeMediaOperation) {
      enabledActions.push("resume_media");
      actionDocs.push(
        "`resume_media` (collect or check a background media operation by operationId/kind/outputPath; defaults to waitSeconds=0 for instant collect/peek, or up to 90s when waiting)",
      );
      Object.assign(properties, {
        operationId: mediaOperationProperty,
        waitSeconds: {
          type: "number",
          minimum: 0,
          maximum: 90,
          description: "Optional wait window in seconds (0..90). Default 0 on resume_media (instant collect/peek).",
        },
        assetUsage: { type: "string", enum: ["realtime", "source"] },
      });
    }
  }

  return {
    type: "function",
    name: "pressmake_asset",
    description: `${isPlan ? "Read-only 2D/3D asset & library inspection." : "Unified 2D/3D/library asset pipeline."} Enabled actions: ${actionDocs.join("; ")}.`,
    inputSchema: {
      type: "object",
      properties,
      required: ["action"],
    },
  };
}

function buildAudioToolSpec(ctx: UnifiedToolAvailability): CodexDynamicToolSpec {
  const enabledActions: AudioToolAction[] = ["procedural"];
  const actionDocs: string[] = [
    "`procedural` (deterministic 16-bit PCM WAV SFX/BGM using preset + outputPath)",
  ];
  const properties: Record<string, unknown> = {
    action: {
      type: "string",
      enum: enabledActions,
      description: "Audio generation mode to execute.",
    },
    outputPath: { type: "string", description: "Workspace-relative .wav or .mp3 output path." },
    preset: { type: "string", enum: [...AUDIO_PRESETS], description: "procedural / sfx: audio synthesis preset." },
    durationSec: { type: "number", description: "Target duration in seconds." },
    frequencyHz: { type: "number", description: "procedural: base frequency in Hz." },
    volume: { type: "number", description: "procedural: output gain." },
    seed: { type: "number", description: "procedural: deterministic synthesis seed." },
  };

  if (ctx.callbacks?.generateSfx) {
    enabledActions.push("sfx");
    actionDocs.push("`sfx` (AI sound effect generation; default waitSeconds=15, pass 0 for background)");
    Object.assign(properties, {
      prompt: { type: "string", description: "sfx / music: sound effect or music description." },
      operationId: mediaOperationProperty,
      waitSeconds: { type: "number", minimum: 0, maximum: 90, description: "Optional wait window in seconds (0..90)." },
      providerId: { type: "string" },
      modelId: { type: "string" },
      promptInfluence: { type: "number", minimum: 0, maximum: 1 },
      loop: { type: "boolean" },
    });
  }

  if (ctx.callbacks?.generateMusic) {
    enabledActions.push("music");
    actionDocs.push("`music` (AI background music track; default waitSeconds=5, runs in background if slower)");
    Object.assign(properties, {
      prompt: { type: "string", description: "sfx / music: sound effect or music description." },
      operationId: mediaOperationProperty,
      waitSeconds: { type: "number", minimum: 0, maximum: 90, description: "Optional wait window in seconds (0..90)." },
      providerId: { type: "string" },
      modelId: { type: "string" },
      instrumental: { type: "boolean" },
      loop: { type: "boolean" },
    });
  }

  if (ctx.callbacks?.generateTts) {
    enabledActions.push("tts");
    actionDocs.push("`tts` (voiceover/dialogue speech synthesis; default waitSeconds=15, pass 0 for background)");
    Object.assign(properties, {
      text: { type: "string", description: "tts: spoken script text (1-4000 chars)." },
      operationId: mediaOperationProperty,
      waitSeconds: { type: "number", minimum: 0, maximum: 90, description: "Optional wait window in seconds (0..90)." },
      providerId: { type: "string" },
      modelId: { type: "string" },
      model: { type: "string", description: "tts: alias for modelId." },
      voice: { type: "string", description: "tts: provider voice name." },
      stylePrompt: { type: "string", description: "tts: performance tone or delivery direction." },
      speakers: {
        type: "array",
        maxItems: 4,
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            voice: { type: "string" },
          },
          required: ["label", "voice"],
        },
      },
    });
  }

  return {
    type: "function",
    name: "pressmake_audio",
    description: `Unified game audio synthesis tool. Enabled actions: ${actionDocs.join("; ")}.`,
    inputSchema: {
      type: "object",
      properties,
      required: ["action", "outputPath"],
    },
  };
}

function buildTuningToolSpec(): CodexDynamicToolSpec {
  return {
    type: "function",
    name: "pressmake_tuning",
    description:
      "Atomically update numeric/boolean gameplay tuning values in src/config.json with schema range and step validation.",
    inputSchema: {
      type: "object",
      properties: {
        patch: { type: "object", additionalProperties: true, description: "Key-value patch for src/config.json values." },
      },
      required: ["patch"],
    },
  };
}

function buildVerifyToolSpec(ctx: UnifiedToolAvailability): CodexDynamicToolSpec | null {
  const enabledActions: VerifyToolAction[] = [];
  const actionDocs: string[] = [];
  const properties: Record<string, unknown> = {
    action: {
      type: "string",
      enum: enabledActions,
      description: "Verification workflow to execute.",
    },
  };

  if (ctx.callbacks?.playtestCandidate) {
    enabledActions.push("playtest_candidate");
    actionDocs.push(
      "`playtest_candidate` (authoritative build + Chromium playtest gate returning assertions, console/page errors, and compact screenshots; use viewports=['desktop'] while iterating and ['desktop','mobile'] for final check)",
    );
    Object.assign(properties, {
      seed: { type: "number", description: "Optional deterministic seed (omit for canonical defaultSeed)." },
      sceneId: { type: "string", description: "Optional target scene ID." },
      viewports: {
        type: "array",
        items: { type: "string", enum: ["desktop", "mobile"] },
        description: "playtest_candidate: viewports to evaluate.",
      },
    });
  }

  if (ctx.callbacks?.playSession) {
    enabledActions.push("play_session");
    actionDocs.push(
      "`play_session` (stateful multi-turn Chromium session: pass sessionAction='open'|'act'|'inspect'|'capture'|'close')",
    );
    Object.assign(properties, {
      sessionAction: {
        type: "string",
        enum: ["open", "act", "inspect", "capture", "close"],
        description: "play_session lifecycle action (required when action='play_session').",
      },
      sessionId: { type: "string", description: "play_session: session ID returned by open." },
      viewport: { type: "string", enum: ["desktop", "mobile"], description: "play_session (open): viewport preset." },
      seed: { type: "number" },
      sceneId: { type: "string" },
      actions: {
        type: "array",
        minItems: 1,
        maxItems: 25,
        description: "play_session (act): sequential input steps.",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["click", "key", "drag", "wait", "viewport", "debug"] },
            selector: { type: "string" },
            label: { type: "string" },
            x: { type: "number", minimum: 0, maximum: 1 },
            y: { type: "number", minimum: 0, maximum: 1 },
            button: { type: "string", enum: ["left", "right", "middle"] },
            doubleClick: { type: "boolean" },
            code: { type: "string" },
            holdMs: { type: "number", minimum: 0, maximum: 4000 },
            fromX: { type: "number", minimum: 0, maximum: 1 },
            fromY: { type: "number", minimum: 0, maximum: 1 },
            toX: { type: "number", minimum: 0, maximum: 1 },
            toY: { type: "number", minimum: 0, maximum: 1 },
            steps: { type: "integer", minimum: 1, maximum: 60 },
            ms: { type: "number", minimum: 0, maximum: 5000 },
            viewport: { type: "string", enum: ["desktop", "mobile"] },
            command: { type: "string", enum: ["reset", "setSeed", "step", "warp"] },
            seed: { type: "number" },
            ticks: { type: "integer", minimum: 1, maximum: 1000 },
            input: { type: "object", additionalProperties: true },
            target: { type: "string" },
            level: { type: "string" },
            phase: { type: "string" },
          },
          required: ["type"],
        },
      },
      burstCount: { type: "integer", minimum: 1, maximum: 4 },
      intervalMs: { type: "integer", minimum: 100, maximum: 1500 },
    });
  }

  if (ctx.callbacks?.simulateGame) {
    enabledActions.push("simulate");
    actionDocs.push("`simulate` (multi-seed idle vs active gameplay simulation report)");
    Object.assign(properties, {
      seeds: {
        type: "array",
        minItems: 1,
        maxItems: 10,
        uniqueItems: true,
        items: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
      },
      sceneId: { type: "string", minLength: 1, maxLength: 128 },
      durationMsPerSeed: { type: "integer", minimum: 200, maximum: 15_000 },
      strategies: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
        items: { type: "string", enum: [...SimulationStrategySchema.options] },
      },
    });
  }

  if (enabledActions.length === 0) {
    return null;
  }

  return {
    type: "function",
    name: "pressmake_verify",
    description: `Unified candidate verification and playtest tool. Enabled actions: ${actionDocs.join("; ")}.`,
    inputSchema: {
      type: "object",
      properties,
      required: ["action"],
    },
  };
}

function buildPlanToolSpec(): CodexDynamicToolSpec {
  return {
    type: "function",
    name: "pressmake_plan",
    description:
      "Planning-mode workflow tool (read-only). Actions: `ask_questionnaire` (ask 1-3 crisp multiple-choice questions before finalizing a plan) and `submit_plan` (submit a structured revision-bound execution plan; populate directorSpec thoroughly for new games or major redesigns).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["ask_questionnaire", "submit_plan"],
          description: "Planning workflow action to execute.",
        },
        title: { type: "string", description: "Questionnaire or execution plan title." },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          description: "ask_questionnaire: 1-3 multiple-choice questions.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              question: { type: "string" },
              options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6 },
              multiSelect: { type: "boolean" },
            },
            required: ["id", "question", "options"],
          },
        },
        summary: { type: "string", description: "submit_plan: concise execution plan summary." },
        directorSpec: {
          type: "object",
          description:
            "submit_plan: Game Director Production Specification (openingShot, paletteAndLighting, landmarksAndLife, distinctSilhouettes, feelAndSecondaryMotion, moduleContract, verificationChecklist).",
          properties: {
            openingShot: { type: "string" },
            paletteAndLighting: { type: "string" },
            landmarksAndLife: { type: "array", items: { type: "string" } },
            distinctSilhouettes: { type: "array", items: { type: "string" } },
            feelAndSecondaryMotion: { type: "string" },
            moduleContract: { type: "string" },
            verificationChecklist: { type: "array", items: { type: "string" } },
          },
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          description: "submit_plan: ordered implementation steps.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              detail: { type: "string" },
            },
            required: ["id", "title", "detail"],
          },
        },
      },
      required: ["action"],
    },
  };
}

function buildGodotToolSpec(ctx: UnifiedToolAvailability): CodexDynamicToolSpec {
  const isPlan = ctx.mode === "plan";
  const enabledActions: GodotToolAction[] = ["status"];
  const actionDocs: string[] = [
    "`status` (inspect installed Godot 4.3+ binary, version, and Web export template readiness)",
  ];
  const properties: Record<string, unknown> = {
    action: {
      type: "string",
      enum: enabledActions,
      description: "Godot 4 plugin action to execute.",
    },
  };

  if (!isPlan) {
    enabledActions.push("run_headless");
    actionDocs.push("`run_headless` (run candidate project headless to catch GDScript parse/runtime errors)");
    properties.quitAfterFrames = { type: "number", description: "run_headless: bounded frame count (1..180)." };
    properties.timeoutMs = { type: "number", description: "run_headless / export_web: timeout in ms." };

    if (ctx.callbacks?.godot?.exportWeb) {
      enabledActions.push("export_web");
      actionDocs.push("`export_web` (run isolated Godot 4 single-threaded Web export verification check)");
    }
  }

  return {
    type: "function",
    name: "pressmake_godot",
    description: `Optional Godot 4 engine plugin tool. Enabled actions: ${actionDocs.join("; ")}.`,
    inputSchema: {
      type: "object",
      properties,
      required: ["action"],
    },
  };
}

/**
 * Builds the high-cohesion unified intent-level tool catalog:
 * - Web 2D/3D (execute): up to 5 host tools (`pressmake_context`, `pressmake_asset`, `pressmake_audio`, `pressmake_tuning`, `pressmake_verify`) — zero Godot tools.
 * - Godot 4 (execute): up to 6 host tools (+ optional `pressmake_godot` plugin tool).
 * - Plan mode: read-only subset (`pressmake_context`, read-only `pressmake_asset`, `pressmake_plan`, and read-only `pressmake_godot` on godot-4).
 * - Text mode: empty list.
 */
export function buildUnifiedHostTools<T extends UnifiedToolAvailability>(ctx: T): CodexDynamicToolSpec[] {
  if (ctx.mode === "text") {
    return [];
  }

  const tools: CodexDynamicToolSpec[] = [
    buildContextToolSpec(),
    buildAssetToolSpec(ctx),
  ];

  if (ctx.mode === "plan") {
    tools.push(buildPlanToolSpec());
    if (isGodotToolEnabled(ctx)) {
      tools.push(buildGodotToolSpec(ctx));
    }
    return DEFAULT_OPERATION_REGISTRY.projectUnifiedSpecs(tools, ctx);
  }

  // Execute mode
  tools.push(buildAudioToolSpec(ctx), buildTuningToolSpec());
  const verifyTool = buildVerifyToolSpec(ctx);
  if (verifyTool) {
    tools.push(verifyTool);
  }
  if (isGodotToolEnabled(ctx)) {
    tools.push(buildGodotToolSpec(ctx));
  }

  return DEFAULT_OPERATION_REGISTRY.projectUnifiedSpecs(tools, ctx);
}

function extractRegisteredActionEnum(spec: CodexDynamicToolSpec): string[] {
  const props = spec.inputSchema.properties as Record<string, { enum?: unknown }> | undefined;
  const rawEnum = props?.action?.enum;
  if (!Array.isArray(rawEnum)) return [];
  return rawEnum.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/**
 * Formats concise, dynamic system prompt guidance listing ONLY the unified host tools
 * and `action` values actually registered for this turn's mode, engine, and wired callbacks.
 */
export function formatUnifiedToolGuidance<T extends UnifiedToolAvailability>(ctx: T): string {
  if (ctx.mode === "text" || resolveToolSurface(ctx.toolSurface ?? ctx.callbacks?.toolSurface) !== "unified") {
    return "";
  }
  const specs = buildUnifiedHostTools(ctx);
  if (specs.length === 0) {
    return "";
  }
  const lines: string[] = [
    `[Registered Press Make Unified Tools (${ctx.mode === "plan" ? "Plan Mode — Read-Only" : "Execute Mode"})]`,
    "Call ONLY these registered host tools with an exact listed `action` value (do not call undeclared legacy tool names):",
  ];
  for (const spec of specs) {
    const actions = extractRegisteredActionEnum(spec);
    if (spec.name === "pressmake_tuning") {
      lines.push("- `pressmake_tuning`: atomically update `src/config.json` via `{ patch }`.");
      continue;
    }
    const actionList = actions.map((action) => `"${action}"`).join(", ");
    if (spec.name === "pressmake_verify" && actions.includes("play_session")) {
      lines.push(
        `- \`pressmake_verify\`: actions = ${actionList} (for "play_session", also pass \`sessionAction: "open"|"act"|"inspect"|"capture"|"close"\`).`,
      );
      continue;
    }
    if (spec.name === "pressmake_audio") {
      lines.push(`- \`pressmake_audio\`: actions = ${actionList} (requires \`outputPath\`).`);
      continue;
    }
    if (spec.name === "pressmake_plan") {
      lines.push(`- \`pressmake_plan\`: actions = ${actionList} (read-only planning workflow).`);
      continue;
    }
    lines.push(`- \`${spec.name}\`: actions = ${actionList}.`);
  }
  return lines.join("\n");
}

/**
 * Resolves a unified intent tool invocation directly through the canonical `OperationRegistry`,
 * returning its underlying handler name, normalized arguments, and read-only boundary classification.
 * Returns `null` when `toolName` is not one of the unified intent tools (allowing quarantined legacy compat).
 */
export function resolveUnifiedToolDispatch(
  toolName: string,
  rawArgs: Record<string, unknown>,
): ResolvedHostToolDispatch | null {
  const resolved = DEFAULT_OPERATION_REGISTRY.resolveUnifiedInvocation(toolName, rawArgs);
  if (!resolved || !resolved.legacyToolName) {
    return null;
  }
  return {
    unifiedToolName: resolved.unifiedToolName,
    ...(resolved.action !== undefined ? { action: resolved.action } : {}),
    legacyToolName: resolved.legacyToolName,
    legacyArgs: resolved.normalizedArgs,
    readOnly: resolved.readOnly,
  };
}
