import { isValidSha256Hex } from "./codec.js";
import {
  AssetKindSchema,
  AssetSlotEntrySchema,
  AssetsManifestSchema,
  ExperienceProbeSchema,
  type AssetKind,
  type AssetProvenance,
  type AssetSlotEntry,
  type AssetsManifest,
  type ExperienceProbe,
} from "./creative.js";
import {
  AMBIENTCG_ASSET_TYPES,
  AMBIENTCG_FORMATS,
  AMBIENTCG_RESOLUTIONS,
  AMBIENTCG_SORT_MODES,
  FetchPbrMaterialInputSchema,
  SearchPbrMaterialsInputSchema,
} from "./ambientcg.js";
import {
  AUDIO_PRESETS,
  GLB_RUNTIME_PROFILES,
  MediaOperationKindSchema,
  type AudioPresetId,
  type GlbRuntimeProfile,
  type MediaOperationKind,
} from "./media.js";
import {
  INFLATE_3D_BACKGROUND_MODES,
  INFLATE_3D_BACK_MODES,
  INFLATE_3D_ORIENTATIONS,
  INFLATE_3D_PRESETS,
  INFLATE_3D_PROFILES,
} from "./glb-inflate.js";

/**
 * Budget-capped, schema-verified minimal examples attached ONLY at actual validation boundaries
 * (OperationRegistry, HostMcpBridge, and engine JSON schema validators).
 *
 * Rules:
 * - Never inject these into every turn's system prompt.
 * - Never echo raw user input values into formatted hints.
 * - Never emit placeholder hashes (such as 64 zeros) as adoptable manifest hashes.
 */
export const MAX_CREATOR_SCHEMA_HINT_CHARS = 720;

export const CREATOR_MANIFEST_ASSET_KINDS: readonly AssetKind[] = Object.freeze([
  ...AssetKindSchema.options,
]);

export const CREATOR_AUDIO_PRESETS: readonly AudioPresetId[] = Object.freeze([
  ...AUDIO_PRESETS,
]);

export const CREATOR_MEDIA_OPERATION_KINDS: readonly MediaOperationKind[] = Object.freeze([
  ...MediaOperationKindSchema.options,
]);

export const CREATOR_GLB_RUNTIME_PROFILES: readonly GlbRuntimeProfile[] = Object.freeze([
  ...GLB_RUNTIME_PROFILES,
]);

export type CreatorToolSurface = "unified" | "legacy";

/**
 * 1. Minimal valid `design-constraints.json.experienceProbe` snippet.
 * Explicitly distinguishes `metric.equals` from `until.condition.value`,
 * and keeps `until` mutually exclusive with `holdMs` on each step.
 */
export const CREATOR_EXPERIENCE_PROBE_EXAMPLE: Readonly<ExperienceProbe> = Object.freeze(
  ExperienceProbeSchema.parse({
    action: "打开氮气",
    expected: "检测到氮气启用",
    metric: { name: "boostActive", equals: true },
    desktop: [
      {
        type: "key",
        code: "Space",
        until: {
          condition: { operator: "eq", metric: "boostActive", value: true },
          timeoutMs: 800,
        },
      },
    ],
    mobile: [
      { type: "tap", at: { target: "boost" }, holdMs: 120 },
      {
        type: "wait",
        until: {
          condition: { operator: "eq", metric: "boostActive", value: true },
          timeoutMs: 800,
        },
      },
    ],
  }),
);

/**
 * 2. Minimal valid inner arguments for `generate_3d_model`.
 * Wrap with `{ action: "generate_3d_model", ... }` on the unified `pressmake_asset` tool.
 */
export const CREATOR_GENERATE_3D_MODEL_MINIMAL_ARGS = Object.freeze({
  prompt: "写实赛车底盘",
  outputPath: "art-source/player-car.glb",
  waitSeconds: 0,
});

export const CREATOR_GENERATE_3D_MODEL_VEHICLE_ARGS = Object.freeze({
  ...CREATOR_GENERATE_3D_MODEL_MINIMAL_ARGS,
  assetProfile: "articulated-vehicle",
});

export const CREATOR_SEARCH_PBR_MATERIALS_MINIMAL_ARGS = Object.freeze(
  SearchPbrMaterialsInputSchema.parse({
    query: "asphalt",
    type: "material",
    limit: 5,
  }),
);

export const CREATOR_FETCH_PBR_MATERIAL_MINIMAL_ARGS = Object.freeze(
  FetchPbrMaterialInputSchema.parse({
    assetId: "Asphalt033",
    resolution: "1K",
    format: "JPG",
  }),
);

/**
 * 2b. Minimal valid inner arguments for `inflate_image_to_3d`.
 * Wrap with `{ action: "inflate_image_to_3d", ... }` on the unified `pressmake_asset` tool.
 */
export const CREATOR_INFLATE_IMAGE_TO_3D_MINIMAL_ARGS = Object.freeze({
  inputPath: "assets/props/neon-sign.png",
  outputPath: "assets/models/neon-sign.glb",
  preset: "sign",
});

/**
 * 3. Minimal valid body for a new `src/assets.manifest.json`.
 */
export const CREATOR_ASSETS_MANIFEST_MINIMAL_EXAMPLE: Readonly<AssetsManifest> = Object.freeze(
  AssetsManifestSchema.parse({
    schemaVersion: 1,
    slots: [],
  }),
);

const REPEATED_HEX_1_RE = /^([0-9a-f])\1{63}$/;
const REPEATED_HEX_2_RE = /^([0-9a-f]{2})\1{31}$/;
const REPEATED_HEX_4_RE = /^([0-9a-f]{4})\1{15}$/;
const SEQUENTIAL_DUMMY_HASH_RE = /^(?:0123456789abcdef){4}$|^(?:abcdef0123456789){4}$|^(?:deadbeef){8}$|^(?:cafebabe){8}$/;

/**
 * Detects invalid or obvious placeholder SHA-256 hashes (e.g., 64 zeros or repeated nibbles)
 * so manifest guidance and builders never bless fabricated hashes as adopted assets.
 */
export function isPlaceholderAssetHash(hash: string): boolean {
  const normalized = hash.trim().toLowerCase();
  if (!isValidSha256Hex(normalized)) return true;
  return (
    REPEATED_HEX_1_RE.test(normalized) ||
    REPEATED_HEX_2_RE.test(normalized) ||
    REPEATED_HEX_4_RE.test(normalized) ||
    SEQUENTIAL_DUMMY_HASH_RE.test(normalized)
  );
}

export interface CreateManifestSlotExampleInput {
  readonly adoptedHash: string;
  readonly license: string;
  readonly slotId?: string;
  readonly label?: string;
  readonly adoptedPath?: string;
  readonly source?: AssetProvenance["source"];
}

/**
 * Builds and schema-validates a `model3d` manifest slot entry requiring a real non-placeholder SHA-256.
 */
export function createModel3dManifestSlotExample(
  input: CreateManifestSlotExampleInput,
): AssetSlotEntry {
  if (isPlaceholderAssetHash(input.adoptedHash)) {
    throw new Error("adoptedHash must be a real 64-char lowercase SHA-256 digest, never a placeholder hash");
  }
  return AssetSlotEntrySchema.parse({
    slotId: input.slotId ?? "player-car",
    kind: "model3d",
    label: input.label ?? "Player Car",
    adoptedHash: input.adoptedHash,
    adoptedPath: input.adoptedPath ?? "assets/models/player-car.glb",
    provenance: {
      source: input.source ?? "generated",
      license: input.license,
    },
  });
}

/**
 * Builds and schema-validates an audio/SFX manifest slot entry (`kind: "audio"`, never `"sfx"`).
 */
export function createAudioSfxManifestSlotExample(
  input: CreateManifestSlotExampleInput,
): AssetSlotEntry {
  if (isPlaceholderAssetHash(input.adoptedHash)) {
    throw new Error("adoptedHash must be a real 64-char lowercase SHA-256 digest, never a placeholder hash");
  }
  return AssetSlotEntrySchema.parse({
    slotId: input.slotId ?? "boost-sfx",
    kind: "audio",
    label: input.label ?? "Boost SFX",
    adoptedHash: input.adoptedHash,
    adoptedPath: input.adoptedPath ?? "assets/audio/boost-sfx.wav",
    provenance: {
      source: input.source ?? "generated",
      license: input.license,
    },
  });
}

export function buildGenerate3dModelToolCallPayload(
  surface: CreatorToolSurface,
  options?: { readonly articulatedVehicle?: boolean },
): Record<string, unknown> {
  const inner = options?.articulatedVehicle
    ? CREATOR_GENERATE_3D_MODEL_VEHICLE_ARGS
    : CREATOR_GENERATE_3D_MODEL_MINIMAL_ARGS;
  return surface === "unified"
    ? { action: "generate_3d_model", ...inner }
    : { ...inner };
}

export function buildInflateImageTo3dToolCallPayload(
  surface: CreatorToolSurface = "unified",
): Record<string, unknown> {
  return surface === "unified"
    ? { action: "inflate_image_to_3d", ...CREATOR_INFLATE_IMAGE_TO_3D_MINIMAL_ARGS }
    : { ...CREATOR_INFLATE_IMAGE_TO_3D_MINIMAL_ARGS };
}

function capSchemaHint(hint: string): string {
  if (hint.length <= MAX_CREATOR_SCHEMA_HINT_CHARS) return hint;
  return `${hint.slice(0, MAX_CREATOR_SCHEMA_HINT_CHARS - 1)}…`;
}

// Only schema-defined fields and array indices can occur in hint paths.
const HINT_FIELDS = new Set([
  "experienceProbe", "regressionProbes", "action", "expected", "metric", "name", "equals", "settleMs",
  "desktop", "mobile", "mobile-landscape", "type", "at", "from", "to", "points", "target", "x", "y",
  "holdMs", "durationMs", "steps", "cancel", "code", "codes", "until", "condition", "operator", "value",
  "timeoutMs", "schemaVersion", "slots", "slotId", "kind", "label", "adoptedHash", "adoptedPath",
  "provenance", "source", "license", "prompt", "text", "outputPath", "operationId", "waitSeconds",
  "providerId", "modelId", "mode", "referencePath", "targetPolycount", "assetProfile", "posePreset",
  "maxGameTriangles", "assetUsage", "texture", "pbr", "rig", "animationPreset", "animationPresets",
  "animationActions", "animationPrompts", "animationInPlace", "stylePreset", "preset", "durationSec",
  "query", "limit", "inputPath", "role", "budgetTier",
  "assetId", "ids", "sort", "offset", "resolution", "format", "outputDir", "updateManifest", "writeCredits", "slotPrefix",
  "widthMeters", "heightMeters", "maxTriangles", "profile", "thicknessMeters", "relativeThickness",
  "back", "backColorHex", "backScale", "orient", "backgroundMode", "textureSize",
]);

function normalizeIssuePath(issuePath?: readonly (string | number)[] | string): string {
  const parts = typeof issuePath === "string" ? issuePath.split(/[/.]/).filter(Boolean) : issuePath ?? [];
  const safe = parts.slice(0, 8).map((part) => {
    if (typeof part === "number" || /^(?:0|[1-9][0-9]{0,5})$/.test(part)) return String(part);
    return HINT_FIELDS.has(part) ? part : "?";
  });
  if (safe.length === 0) return "";
  return typeof issuePath === "string" && issuePath.startsWith("/") ? `/${safe.join("/")}` : safe.join(".");
}

/**
 * Field-scoped hint for `design-constraints.json.experienceProbe` / `regressionProbes` errors.
 * Keeps existing project fields untouched and never echoes user data.
 */
export function formatExperienceProbeSchemaHint(
  issuePath?: readonly (string | number)[] | string,
): string {
  const pathStr = normalizeIssuePath(issuePath);
  const example = JSON.stringify(CREATOR_EXPERIENCE_PROBE_EXAMPLE);
  const hint = "Keep the other design-constraints.json fields. Use metric.equals and until.condition.value. " +
    "Choose either holdMs or until for each step. Minimal experienceProbe: " + example;
  return capSchemaHint(pathStr ? `${hint} (path: ${pathStr})` : hint);
}

/**
 * Field-scoped hint for `generate_3d_model` argument validation failures.
 * Preserves exact unified vs legacy call topology and never echoes user input values.
 */
export function formatGenerate3dModelSchemaHint(options?: {
  readonly surface?: CreatorToolSurface;
  readonly fieldPath?: string;
  readonly mentionsStylePreset?: boolean;
  readonly mentionsAssetProfile?: boolean;
}): string {
  const surface: CreatorToolSurface = options?.surface ?? "unified";
  const payload = buildGenerate3dModelToolCallPayload(surface, {
    articulatedVehicle: Boolean(options?.mentionsAssetProfile),
  });
  const notes: string[] = [];
  if (options?.mentionsStylePreset) {
    notes.push("stylePreset belongs to process_3d_actor, not generate_3d_model");
  } else {
    notes.push("stylePreset is only for process_3d_actor");
  }
  notes.push(`optional assetProfile: ${CREATOR_GLB_RUNTIME_PROFILES.join("|")} (e.g. "articulated-vehicle")`);
  const issuePath = normalizeIssuePath(options?.fieldPath);
  const pathNote = issuePath ? ` (path: ${issuePath})` : "";
  const toolLabel = surface === "unified" ? 'pressmake_asset (action: "generate_3d_model")' : "pressmake_generate_3d_model";
  return capSchemaHint(
    `${toolLabel}${pathNote}: ${notes.join("; ")}. Minimal valid call: ${JSON.stringify(payload)}`,
  );
}

/**
 * Field-scoped hint for `inflate_image_to_3d` argument validation failures.
 * Never echoes raw caller values and emits a schema-locked minimal valid call.
 */
export function formatInflateImageTo3dSchemaHint(options?: {
  readonly surface?: CreatorToolSurface;
  readonly fieldPath?: string;
}): string {
  const surface: CreatorToolSurface = options?.surface ?? "unified";
  const payload = buildInflateImageTo3dToolCallPayload(surface);
  const issuePath = normalizeIssuePath(options?.fieldPath);
  const pathNote = issuePath ? ` (path: ${issuePath})` : "";
  const notes = [
    `preset: ${INFLATE_3D_PRESETS.join("|")}`,
    `profile: ${INFLATE_3D_PROFILES.join("|")}`,
    `orient: ${INFLATE_3D_ORIENTATIONS.join("|")}`,
    `back: ${INFLATE_3D_BACK_MODES.join("|")}`,
    `backgroundMode: ${INFLATE_3D_BACKGROUND_MODES.join("|")}`,
    "outputPath must be under assets/models/*.glb; pass at most one of widthMeters/heightMeters",
  ];
  return capSchemaHint(
    `pressmake_asset (action: "inflate_image_to_3d")${pathNote}: ${notes.join("; ")}. Minimal valid call: ${JSON.stringify(payload)}`,
  );
}

/**
 * Field-scoped hint for `src/assets.manifest.json` schema errors.
 * Explicitly separates minimal empty manifest, model3d slot registration, and SFX/audio `kind` enum.
 */
export function formatAssetsManifestSchemaHint(
  issuePath?: readonly (string | number)[] | string,
): string {
  const pathStr = normalizeIssuePath(issuePath);
  const pathNote = pathStr ? ` (${pathStr})` : "";
  const minimalBody = JSON.stringify(CREATOR_ASSETS_MANIFEST_MINIMAL_EXAMPLE);
  const modelSlotShape =
    '{"slotId":"player-car","kind":"model3d","label":"Player Car","adoptedPath":"assets/models/player-car.glb","adoptedHash":"<real-file-sha256>","provenance":{"source":"generated","license":"<actual-license>"}}';
  const kindList = CREATOR_MANIFEST_ASSET_KINDS.join("|");
  const hint =
    `assets.manifest.json${pathNote}: empty minimal manifest is ${minimalBody}; ` +
    `allowed slot kind: ${kindList} (SFX/BGM must use kind:"audio"). ` +
    `Generated model3d slot shape: ${modelSlotShape} — copy real file SHA-256 (never placeholder zeros).`;
  return capSchemaHint(hint);
}

/**
 * Field-scoped hint for `pressmake_audio` / `pressmake_generate_*` and `resume_media` kind/preset errors.
 */
export function formatAudioOrMediaEnumHint(options: {
  readonly operation: "audio.procedural" | "audio.sfx" | "audio.music" | "audio.tts" | "asset.resume_media" | "asset.library_search";
  readonly surface?: CreatorToolSurface;
  readonly fieldPath?: string;
}): string {
  const surface: CreatorToolSurface = options.surface ?? "unified";
  const issuePath = normalizeIssuePath(options.fieldPath);
  const pathNote = issuePath ? ` (path: ${issuePath})` : "";
  if (options.operation === "audio.procedural") {
    const payload =
      surface === "unified"
        ? { action: "procedural", preset: "powerup", outputPath: "assets/audio/boost.wav" }
        : { preset: "powerup", outputPath: "assets/audio/boost.wav" };
    return capSchemaHint(
      `audio.procedural${pathNote}: preset must be one of ${CREATOR_AUDIO_PRESETS.join("|")}. Minimal valid call: ${JSON.stringify(payload)}`,
    );
  }
  if (options.operation === "audio.sfx") {
    const payload =
      surface === "unified"
        ? { action: "sfx", prompt: "F1 turbo boost whoosh", outputPath: "assets/audio/boost.mp3", waitSeconds: 0 }
        : { prompt: "F1 turbo boost whoosh", outputPath: "assets/audio/boost.mp3", waitSeconds: 0 };
    return capSchemaHint(
      `audio.sfx${pathNote}: optional preset must be one of ${CREATOR_AUDIO_PRESETS.join("|")}; manifest slot uses kind:"audio". Minimal valid call: ${JSON.stringify(payload)}`,
    );
  }
  if (options.operation === "audio.music") {
    const payload =
      surface === "unified"
        ? { action: "music", prompt: "High-energy F1 synth race loop", outputPath: "assets/audio/race-bgm.mp3", waitSeconds: 0 }
        : { prompt: "High-energy F1 synth race loop", outputPath: "assets/audio/race-bgm.mp3", waitSeconds: 0 };
    return capSchemaHint(
      `audio.music${pathNote}: requires prompt + outputPath (durationSec 3..180); manifest slot uses kind:"audio". Minimal valid call: ${JSON.stringify(payload)}`,
    );
  }
  if (options.operation === "audio.tts") {
    const payload =
      surface === "unified"
        ? { action: "tts", text: "Lights out and away we go!", outputPath: "assets/audio/start-call.wav", waitSeconds: 0 }
        : { text: "Lights out and away we go!", outputPath: "assets/audio/start-call.wav", waitSeconds: 0 };
    return capSchemaHint(
      `audio.tts${pathNote}: requires text + outputPath (.wav/.mp3). Minimal valid call: ${JSON.stringify(payload)}`,
    );
  }
  if (options.operation === "asset.resume_media") {
    const payload =
      surface === "unified"
        ? { action: "resume_media", operationId: "op_id", kind: "model3d", outputPath: "art-source/player-car.glb", waitSeconds: 0 }
        : { operationId: "op_id", kind: "model3d", outputPath: "art-source/player-car.glb", waitSeconds: 0 };
    return capSchemaHint(
      `asset.resume_media${pathNote}: kind must be one of ${CREATOR_MEDIA_OPERATION_KINDS.join("|")}. Minimal valid call: ${JSON.stringify(payload)}`,
    );
  }
  const payload =
    surface === "unified"
      ? { action: "library_search", kind: "audio" }
      : { kind: "audio" };
  return capSchemaHint(
    `asset.library_search${pathNote}: kind must be one of all|image|audio|model3d (use "audio" for SFX/BGM). Minimal valid call: ${JSON.stringify(payload)}`,
  );
}

/**
 * Field-scoped hint for CC0 ambientCG PBR & HDRI operations (`search_pbr_materials`, `fetch_pbr_material`).
 * Never echoes caller data; always emits a schema-locked minimal valid call.
 */
export function formatPbrMaterialSchemaHint(options: {
  readonly operation: "asset.search_pbr_materials" | "asset.fetch_pbr_material";
  readonly fieldPath?: string;
}): string {
  const issuePath = normalizeIssuePath(options.fieldPath);
  const pathNote = issuePath ? ` (path: ${issuePath})` : "";
  if (options.operation === "asset.search_pbr_materials") {
    const payload = {
      action: "search_pbr_materials",
      ...CREATOR_SEARCH_PBR_MATERIALS_MINIMAL_ARGS,
    };
    return capSchemaHint(
      `pressmake_asset (action: "search_pbr_materials")${pathNote}: type=${AMBIENTCG_ASSET_TYPES.join("|")}, ` +
        `sort=${AMBIENTCG_SORT_MODES.join("|")}, limit 1..20. Minimal valid call: ${JSON.stringify(payload)}`,
    );
  }
  const payload = {
    action: "fetch_pbr_material",
    ...CREATOR_FETCH_PBR_MATERIAL_MINIMAL_ARGS,
  };
  return capSchemaHint(
    `pressmake_asset (action: "fetch_pbr_material")${pathNote}: requires assetId; resolution=${AMBIENTCG_RESOLUTIONS.join("|")} ` +
      `(default 1K), format=${AMBIENTCG_FORMATS.join("|")}, optional outputDir under assets/. ` +
      `Minimal valid call: ${JSON.stringify(payload)}`,
  );
}

/**
 * Unified JSON-file schema hint selector intended for engine `validateJsonSchema` callers
 * (e.g., Three.js adapter validating `design-constraints.json` and `src/assets.manifest.json`).
 * Returns `null` for unrelated paths so examples are attached only when relevant fields fail.
 */
export function formatCreatorJsonFileSchemaHint(
  relPath: string,
  issuePath: readonly (string | number)[],
): string | null {
  const normalizedFile = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalizedFile === "design-constraints.json") {
    const top = String(issuePath[0] ?? "");
    if (top === "experienceProbe" || top === "regressionProbes") {
      return formatExperienceProbeSchemaHint(issuePath);
    }
    return null;
  }
  if (normalizedFile === "src/assets.manifest.json" || normalizedFile === "assets.manifest.json") {
    return formatAssetsManifestSchemaHint(issuePath);
  }
  return null;
}
