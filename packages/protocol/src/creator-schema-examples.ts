import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";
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
  AUDIO_PRESETS,
  GLB_RUNTIME_PROFILES,
  MediaOperationKindSchema,
  type AudioPresetId,
  type GlbRuntimeProfile,
  type MediaOperationKind,
} from "./media.js";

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
 * Strict Zod schema for the inner arguments of `generate_3d_model`
 * (`pressmake_asset` action `"generate_3d_model"` or legacy `pressmake_generate_3d_model`).
 * Intentionally excludes `stylePreset`, which belongs strictly to `process_3d_actor`.
 */
export const Generate3dModelToolArgsSchema = z
  .object({
    prompt: z.string().trim().min(1),
    outputPath: z
      .string()
      .trim()
      .min(1)
      .refine((value) => {
        try {
          assertSafeRelativePosixPath(value);
          return true;
        } catch {
          return false;
        }
      }, "outputPath must be a safe workspace-relative POSIX path"),
    operationId: z.string().min(1).optional(),
    waitSeconds: z.number().finite().min(0).max(90).optional(),
    providerId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    mode: z.enum(["text-to-3d", "image-to-3d"]).optional(),
    referencePath: z.string().min(1).optional(),
    targetPolycount: z.number().int().min(100).max(300_000).optional(),
    assetProfile: z.enum(GLB_RUNTIME_PROFILES).optional(),
    posePreset: z.enum(["a-pose", "t-pose"]).optional(),
    maxGameTriangles: z.number().int().min(100).max(300_000).optional(),
    assetUsage: z.enum(["realtime", "source"]).optional(),
    texture: z.boolean().optional(),
    pbr: z.boolean().optional(),
    rig: z.boolean().optional(),
  })
  .strict();
export type Generate3dModelToolArgs = z.infer<typeof Generate3dModelToolArgsSchema>;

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
export const CREATOR_GENERATE_3D_MODEL_MINIMAL_ARGS: Readonly<Generate3dModelToolArgs> =
  Object.freeze(
    Generate3dModelToolArgsSchema.parse({
      prompt: "写实赛车底盘",
      outputPath: "art-source/player-car.glb",
      waitSeconds: 0,
    }),
  );

export const CREATOR_GENERATE_3D_MODEL_VEHICLE_ARGS: Readonly<Generate3dModelToolArgs> =
  Object.freeze(
    Generate3dModelToolArgsSchema.parse({
      prompt: "写实赛车底盘",
      outputPath: "art-source/player-car.glb",
      waitSeconds: 0,
      assetProfile: "articulated-vehicle",
    }),
  );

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

function capSchemaHint(hint: string): string {
  if (hint.length <= MAX_CREATOR_SCHEMA_HINT_CHARS) return hint;
  return `${hint.slice(0, MAX_CREATOR_SCHEMA_HINT_CHARS - 1)}…`;
}

function normalizeIssuePath(issuePath?: readonly (string | number)[] | string): string {
  if (!issuePath) return "";
  if (typeof issuePath === "string") return issuePath.trim();
  return issuePath.map(String).join(".");
}

/**
 * Field-scoped hint for `design-constraints.json.experienceProbe` / `regressionProbes` errors.
 * Keeps existing project fields untouched and never echoes user data.
 */
export function formatExperienceProbeSchemaHint(
  issuePath?: readonly (string | number)[] | string,
): string {
  const pathStr = normalizeIssuePath(issuePath);
  const pathNote = pathStr ? ` (${pathStr})` : "";
  const hint =
    `experienceProbe${pathNote}: keep all other design-constraints.json fields; ` +
    `use metric.equals (not metric.value) and until.condition.value (not equals); ` +
    `never combine holdMs and until on the same step. Minimal valid experienceProbe: ` +
    JSON.stringify(CREATOR_EXPERIENCE_PROBE_EXAMPLE);
  return capSchemaHint(hint);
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
  const pathNote = options?.fieldPath ? ` (path: ${options.fieldPath})` : "";
  const toolLabel = surface === "unified" ? 'pressmake_asset (action: "generate_3d_model")' : "pressmake_generate_3d_model";
  return capSchemaHint(
    `${toolLabel}${pathNote}: ${notes.join("; ")}. Minimal valid call: ${JSON.stringify(payload)}`,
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
  const pathNote = options.fieldPath ? ` (path: ${options.fieldPath})` : "";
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
