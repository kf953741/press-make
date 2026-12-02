import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";

/**
 * Versioned creative intent stored inside `source_rev` (`design-constraints.json`).
 * Prevents turn 10-30 edits from silently drifting core feel, rules, readability, or art direction.
 */
export const LockedRuleSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  lockedAtRevision: z.number().int().nonnegative().refine(Number.isSafeInteger),
  category: z.enum(["feel", "rule", "visual", "audio", "camera", "accessibility"]),
});
export type LockedRule = z.infer<typeof LockedRuleSchema>;

export const ART_DIRECTION_PRESET_IDS = [
  "pixel-retro",
  "cozy-watercolor",
  "neon-cyber",
  "cel-anime",
  "lowpoly-3d",
  "ink-handdrawn",
  "custom",
] as const;
export type ArtDirectionPresetId = (typeof ART_DIRECTION_PRESET_IDS)[number];

export const ArtDirectionSchema = z
  .object({
    presetId: z.enum(ART_DIRECTION_PRESET_IDS).default("custom"),
    stylePrompt: z.string().trim().max(800).default(""),
    paletteHex: z
      .array(
        z
          .string()
          .trim()
          .regex(/^#[0-9a-fA-F]{6}$/, "Palette color must be a #RRGGBB hex string")
          .transform((hex) => hex.toUpperCase()),
      )
      .max(8)
      .default([]),
    lighting: z.string().trim().max(240).default(""),
    cameraStyle: z.string().trim().max(240).default(""),
    avoidList: z.array(z.string().trim().min(1).max(80)).max(12).default([]),
    updatedAt: z.string().datetime().optional(),
  })
  .strict();
export type ArtDirection = z.infer<typeof ArtDirectionSchema>;

export interface ArtDirectionPresetDefinition {
  id: Exclude<ArtDirectionPresetId, "custom">;
  labelZh: string;
  taglineZh: string;
  stylePrompt: string;
  paletteHex: readonly string[];
  lighting: string;
  cameraStyle: string;
  avoidList: readonly string[];
}

export const ART_DIRECTION_PRESETS: readonly ArtDirectionPresetDefinition[] = [
  {
    id: "pixel-retro",
    labelZh: "像素复古",
    taglineZh: "16-bit 清晰像素轮廓、高对比色块与复古街机氛围",
    stylePrompt: "crisp 16-bit pixel art, clean dark pixel outlines, limited cohesive color palette, readable game silhouette, zero anti-aliased blur",
    paletteHex: ["#1A1C2C", "#38B764", "#FFCD75", "#EF7D57", "#F4F4F4"],
    lighting: "flat stepped pixel shading with crisp top-left highlights",
    cameraStyle: "orthographic crisp integer-scaled 2D game view",
    avoidList: ["photorealistic", "blurry gradients", "watermark", "text"],
  },
  {
    id: "cozy-watercolor",
    labelZh: "暖调手绘",
    taglineZh: "温暖绘本水彩笔触、柔和阳光与清新治愈配色",
    stylePrompt: "cozy illustrated indie game art, soft gouache and watercolor brushwork, warm sunlit storybook charm, clean readable silhouettes",
    paletteHex: ["#264653", "#2A9D8F", "#E9C46A", "#F4A261", "#FAF3E0"],
    lighting: "warm golden-hour sunlight with gentle pastel bounce shadows",
    cameraStyle: "inviting stylized storybook 2D/isometric framing",
    avoidList: ["harsh neon", "gritty realism", "cluttered noise", "text"],
  },
  {
    id: "neon-cyber",
    labelZh: "霓虹赛博",
    taglineZh: "深空暗底 + 青粉高能霓虹发光与电音街机质感",
    stylePrompt: "sleek cyberpunk neon arcade game art, deep midnight navy backdrop, glowing cyan and magenta energy accents, bold geometric silhouettes",
    paletteHex: ["#0B1026", "#22D3EE", "#F43F5E", "#A855F7", "#F8FAFC"],
    lighting: "high-contrast rim glow and emissive neon highlights on dark matte surfaces",
    cameraStyle: "crisp high-contrast arcade viewport with dark negative space",
    avoidList: ["muddy brown", "washed-out daytime", "photorealistic", "text"],
  },
  {
    id: "cel-anime",
    labelZh: "赛璐璐动漫",
    taglineZh: "日系动画清透赛璐璐平涂、明快线条与活力高光",
    stylePrompt: "clean anime cel-shaded game illustration, crisp ink linework, vibrant two-tone cel shadows, expressive stylized forms",
    paletteHex: ["#1E293B", "#38BDF8", "#FBBF24", "#FB7185", "#FFF7ED"],
    lighting: "bright crisp key light with sharp cel shadow cutoffs",
    cameraStyle: "dynamic vibrant stylized game framing",
    avoidList: ["muddy painterly noise", "3d uncanny realism", "text", "watermark"],
  },
  {
    id: "lowpoly-3d",
    labelZh: "低多边形 3D",
    taglineZh: "明朗几何切面、清爽低模玩具质感与柔和天光",
    stylePrompt: "stylized low-poly 3D game asset art, clean faceted geometric planes, vibrant matte toy-like PBR materials, crisp readability",
    paletteHex: ["#1D4E89", "#38BDF8", "#FFD166", "#FF6B6B", "#F1F5F9"],
    lighting: "bright hemisphere sky light with soft warm directional sun",
    cameraStyle: "clean 3D isometric or chase-camera game readability",
    avoidList: ["photorealistic grime", "high-frequency micro noise", "text"],
  },
  {
    id: "ink-handdrawn",
    labelZh: "水墨国风",
    taglineZh: "宣纸留白、浓淡墨韵与朱砂鎏金点缀的东方美感",
    stylePrompt: "stylized East Asian ink wash and mineral-pigment game art, expressive brush silhouettes, clean rice-paper contrast, vermilion and gold accents",
    paletteHex: ["#1C1917", "#44403C", "#DC2626", "#D97706", "#F5F0E6"],
    lighting: "atmospheric diffused mist lighting with bold ink contrast",
    cameraStyle: "clean layered scroll composition with uncluttered negative space",
    avoidList: ["neon plastic", "3d glossy chrome", "modern UI clutter", "text"],
  },
] as const;

export function enrichImagePrompt(basePrompt: string, artDirection?: ArtDirection | null): {
  prompt: string;
  appliedArtDirection: boolean;
} {
  const cleanBase = basePrompt.trim();
  const unchanged = { prompt: cleanBase, appliedArtDirection: false };
  if (!artDirection) return unchanged;
  const segments: string[] = [];
  if (artDirection.stylePrompt.trim()) {
    segments.push(`Art style: ${artDirection.stylePrompt.trim()}`);
  }
  if (artDirection.paletteHex.length > 0) {
    segments.push(`Color palette: ${artDirection.paletteHex.join(", ")}`);
  }
  if (artDirection.lighting.trim()) {
    segments.push(`Lighting: ${artDirection.lighting.trim()}`);
  }
  if (artDirection.cameraStyle.trim()) {
    segments.push(`Framing: ${artDirection.cameraStyle.trim()}`);
  }
  if (artDirection.avoidList.length > 0) {
    segments.push(`Avoid: ${artDirection.avoidList.join(", ")}`);
  }
  if (segments.length === 0) return unchanged;
  const suffix = `[Project Art Style Bible] ${segments.join(". ")}.`;
  return { prompt: cleanBase ? `${cleanBase}\n\n${suffix}` : suffix, appliedArtDirection: true };
}

export function formatArtDirectionImagePrompt(basePrompt: string, artDirection?: ArtDirection | null): string {
  return enrichImagePrompt(basePrompt, artDirection).prompt;
}

export function inferSlotAspectRatio(slot?: {
  kind?: string | undefined;
  expectedWidth?: number | undefined;
  expectedHeight?: number | undefined;
} | null): "1:1" | "16:9" | "9:16" | "4:3" | "3:4" {
  const w = slot?.expectedWidth;
  const h = slot?.expectedHeight;
  if (w && h && w > 0 && h > 0) {
    const ratio = w / h;
    if (ratio >= 1.55) return "16:9";
    if (ratio >= 1.15) return "4:3";
    if (ratio <= 0.65) return "9:16";
    if (ratio <= 0.87) return "3:4";
    return "1:1";
  }
  if (slot?.kind === "poster" || slot?.kind === "background") return "16:9";
  return "1:1";
}

export function buildSlotImagePrompt(params: {
  basePrompt: string;
  slot?: {
    slotId: string;
    kind: string;
    label?: string | undefined;
    expectedWidth?: number | undefined;
    expectedHeight?: number | undefined;
  } | null;
  constraints?: DesignConstraints | null | undefined;
  projectName?: string | null | undefined;
}): string {
  const cleanBase = params.basePrompt.trim();
  const blocks: string[] = [];
  if (cleanBase) blocks.push(cleanBase);

  const c = params.constraints;
  const gameTitle = c?.gameTitle?.trim() || params.projectName?.trim() || "";
  const isPoster = params.slot?.kind === "poster";

  const contextParts: string[] = [];
  if (gameTitle) contextParts.push(`Game title: ${gameTitle}`);
  if (c?.engineId?.trim()) contextParts.push(`Engine: ${c.engineId.trim()}`);
  if (c?.coreFantasy?.trim()) contextParts.push(`Theme & core fantasy: ${c.coreFantasy.trim()}`);
  if (c?.coreLoop?.trim()) contextParts.push(`Gameplay: ${c.coreLoop.trim()}`);
  if (c?.visualDirection) {
    if (c.visualDirection.palette.length > 0) {
      contextParts.push(`Game color palette: ${c.visualDirection.palette.join(", ")}`);
    }
    if (c.visualDirection.readabilityHierarchy.length > 0) {
      contextParts.push(`Key visual elements: ${c.visualDirection.readabilityHierarchy.join("; ")}`);
    }
    if (c.visualDirection.camera.trim()) {
      contextParts.push(`Visual perspective: ${c.visualDirection.camera.trim()}`);
    }
    if (isPoster && c.visualDirection.uiSafeZones.trim()) {
      contextParts.push(`Title/UI safe zones: ${c.visualDirection.uiSafeZones.trim()}`);
    }
  }
  if (contextParts.length > 0) {
    blocks.push(`[Game Context] ${contextParts.join(". ")}.`);
  }

  if (params.slot) {
    const slotParts: string[] = [];
    const label = params.slot.label?.trim() || params.slot.slotId;
    slotParts.push(`Slot: ${label} (${params.slot.kind})`);
    if (params.slot.expectedWidth && params.slot.expectedHeight) {
      slotParts.push("Asset dimensions: " + params.slot.expectedWidth + " × " + params.slot.expectedHeight);
    }
    if (isPoster) {
      slotParts.push(
        "Full-bleed title artwork filling the requested aspect ratio to the edges; match the game's theme, vehicles/characters, and atmosphere faithfully; do NOT render any text, title letters, logos, UI buttons, or watermarks",
      );
    } else if (params.slot.kind === "background") {
      slotParts.push("In-game scenery at the player camera angle. Keep interactive objects separate and leave clear space behind them; match the playfield proportions and layer depth.");
    } else if (params.slot.kind === "spritesheet") {
      slotParts.push("Keep a consistent camera, scale, anchor and lighting across animation frames and match the specified grid.");
    } else if (params.slot.kind === "sprite") {
      slotParts.push("Single centered game sprite matching the game's theme and art style, clean silhouette, no text");
    }
    blocks.push(`[Target Asset] ${slotParts.join(". ")}.`);
  }

  return formatArtDirectionImagePrompt(blocks.join("\n\n"), c?.artDirection);
}

export const MAX_SKILL_FILE_BYTES = 32 * 1024;
export const SKILL_SLUG_PATTERN = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{1,47}$/;

export const PROP_3D_PRESETS = ["crate", "crystal", "tree", "spaceship", "tower", "coin"] as const;
export type Prop3DPresetId = (typeof PROP_3D_PRESETS)[number];
export const Prop3DPresetIdSchema = z.enum(PROP_3D_PRESETS);

export const PLAYABLE_AD_MODES = ["standard", "mraid"] as const;
export type PlayableAdMode = (typeof PLAYABLE_AD_MODES)[number];
export const PlayableAdModeSchema = z.enum(PLAYABLE_AD_MODES);

export const PLAYABLE_AD_BUDGET_TIERS = ["ad_ready_2mb", "ad_ready_5mb", "web_only"] as const;
export type PlayableAdBudgetTier = (typeof PLAYABLE_AD_BUDGET_TIERS)[number];
export const PlayableAdBudgetTierSchema = z.enum(PLAYABLE_AD_BUDGET_TIERS);

export const ProjectSkillScopeSchema = z.enum(["studio", "engine", "project"]);
export type ProjectSkillScope = z.infer<typeof ProjectSkillScopeSchema>;

export const ProjectSkillSummarySchema = z
  .object({
    slug: z.string().regex(SKILL_SLUG_PATTERN),
    name: z.string().min(1).max(80),
    description: z.string().max(400),
    scope: ProjectSkillScopeSchema,
    editable: z.boolean(),
    engineId: z.string().min(1).max(64).optional(),
    bodyPreview: z.string().max(280).optional(),
    content: z.string().max(MAX_SKILL_FILE_BYTES).optional(),
    body: z.string().max(MAX_SKILL_FILE_BYTES).optional(),
    sha256Hex: z.string().refine(isValidSha256Hex).optional(),
  })
  .strict();
export type ProjectSkillSummary = z.infer<typeof ProjectSkillSummarySchema>;

/** Validated skill instructions captured for one coding turn. The slug is the agent-facing name. */
export interface CodingSkill {
  slug: string;
  description: string;
  body: string;
  disableModelInvocation: boolean;
}

const SKILL_MENTION_REGEX =
  /(?:^|[\s(（【「『,，、;；:：])\$([a-z0-9][a-z0-9-]{1,47})(?=$|[\s)）】」』,.，。!！?？;；:：])/gi;

/**
 * Extracts explicit `$skill-slug` mentions matched against the project's available skills.
 * Ignores numeric currency (`$5`, `$100`), template tokens (`$&`), and unknown `$words`.
 */
export function parseSkillMentions(
  prompt: string,
  availableSlugs: readonly string[],
  maxSkills = 6,
): string[] {
  if (!prompt || availableSlugs.length === 0) return [];
  const canonicalByLower = new Map<string, string>();
  for (const raw of availableSlugs) {
    const clean = raw.trim().toLowerCase();
    if (SKILL_SLUG_PATTERN.test(clean)) {
      canonicalByLower.set(clean, clean);
    }
  }
  if (canonicalByLower.size === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  SKILL_MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SKILL_MENTION_REGEX.exec(prompt)) !== null) {
    const candidate = match[1]!.toLowerCase();
    const resolved = canonicalByLower.get(candidate);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    found.push(resolved);
    if (found.length >= maxSkills) break;
  }
  return found;
}

const replayRatio = z.number().finite().min(0).max(1);
const replayPoint = z.union([
  z.object({ x: replayRatio, y: replayRatio }).strict(),
  z.object({ target: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict(),
]);
const replayKeyCode = z.string().regex(
  /^(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Shift(Left|Right)|Control(Left|Right)|Alt(Left|Right)|Space|Enter)$/,
);
const replayInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tap"), at: replayPoint }).strict(),
  z.object({
    type: z.literal("drag"), from: replayPoint, to: replayPoint,
    holdMs: z.number().int().min(0).max(1500).optional(),
  }).strict(),
  z.object({
    type: z.literal("key"),
    code: replayKeyCode,
    holdMs: z.number().int().min(0).max(1500).optional(),
  }).strict(),
  z.object({
    type: z.literal("chord"),
    codes: z.array(replayKeyCode).min(1).max(4),
    holdMs: z.number().int().min(0).max(1500).optional(),
  }).strict(),
  z.object({
    type: z.literal("multiTap"),
    points: z.array(replayPoint).min(1).max(3),
    holdMs: z.number().int().min(0).max(1500).optional(),
  }).strict(),
]);
export const ExperienceProbeSchema = z.object({
  action: z.string().trim().min(1).max(320),
  expected: z.string().trim().min(1).max(500),
  metric: z.object({ name: z.string().trim().min(1).max(80), equals: z.union([z.string().max(120), z.boolean(), z.number().finite()]) }).strict().optional(),
  settleMs: z.number().int().min(0).max(1500).optional(),
  desktop: z.array(replayInput).min(1).max(6),
  mobile: z.array(replayInput).min(1).max(6).refine(
    inputs => inputs.every(input => input.type !== "key" && input.type !== "chord"),
    "Mobile replay requires touch inputs",
  ),
}).strict();
export type ExperienceProbe = z.infer<typeof ExperienceProbeSchema>;

export const DesignConstraintsSchema = z
  .object({
    schemaVersion: z.literal(1),
    gameTitle: z.string().min(1),
    engineId: z.string().min(1),
    creatorRequest: z.string().trim().min(1).max(12_000).optional(),
    coreFantasy: z.string().min(1),
    coreLoop: z.string().min(1),
    keyChoices: z.array(z.string().min(1)).min(1),
    lockedRules: z.array(LockedRuleSchema),
    visualDirection: z.object({
      palette: z.array(z.string().min(1)).min(2),
      camera: z.string().min(1),
      readabilityHierarchy: z.array(z.string().min(1)).min(1),
      uiSafeZones: z.string().min(1),
      referenceAssetHashes: z.array(z.string().refine(isValidSha256Hex)).default([]),
    }),
    audioDirection: z.object({
      mood: z.string().min(1),
      eventCues: z.array(z.string().min(1)).default([]),
    }),
    accessibility: z
      .object({
        reducedMotionDefault: z.boolean().default(false),
        reducedFlashDefault: z.boolean().default(false),
      })
      .default({ reducedMotionDefault: false, reducedFlashDefault: false }),
    /** Optional project-level creator instructions persistently injected into AI turns. */
    customInstructions: z.string().max(4000).optional(),
    /** Optional structured Art Style Bible persistently injected into Coding Agent & Image Generation. */
    artDirection: ArtDirectionSchema.optional(),
    /** Optional gameplay archetype ID routed by PressMake's one-sentence router. */
    archetypeId: z.string().min(1).max(64).optional(),
    /** Optional signature player moment locked during Director Specification stage. */
    signatureMoment: z.string().max(400).optional(),
    experienceProbe: ExperienceProbeSchema.optional(),
    /** A source file records progress. Verification belongs to digest-bound playtest evidence. */
    productionStage: z.enum(["director", "art-bible", "assets", "runtime", "vertical-slice", "critic-verified"])
      .transform(stage => stage === "critic-verified" ? "vertical-slice" : stage).optional(),
  })
  .superRefine((doc, ctx) => {
    const seenIds = new Set<string>();
    for (const rule of doc.lockedRules) {
      if (seenIds.has(rule.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate lockedRule id: ${rule.id}`,
        });
      }
      seenIds.add(rule.id);
    }
  });
export type DesignConstraints = z.infer<typeof DesignConstraintsSchema>;

/**
 * Structured gameplay events bridging fixed-timestep simulation and presentation/juice layers.
 */
export const CoreGameplayEventSchema = z.enum([
  "game_start",
  "boost",
  "near_miss",
  "objective_hit",
  "checkpoint_clear",
  "upgrade_offered",
  "upgrade_selected",
  "hazard_hit",
  "run_clear",
  "run_fail",
  "game_restart",
]);
export type CoreGameplayEvent = z.infer<typeof CoreGameplayEventSchema>;

export const GameplayEventPayloadSchema = z.object({
  event: z.union([CoreGameplayEventSchema, z.string().min(1)]),
  tick: z.number().int().nonnegative().refine(Number.isSafeInteger),
  sceneId: z.string().min(1),
  objectId: z.string().min(1).optional(),
  intensity: z.number().finite().min(0).max(2).optional(),
  data: z.record(z.unknown()).optional(),
});
export type GameplayEventPayload = z.infer<typeof GameplayEventPayloadSchema>;

/**
 * Typed runtime tuning specification backed by `src/config.json`.
 * Enforces unique keys, valid min<=default<=max, exact spec<->values alignment, and finite values.
 */
export const NumberTuningParamSpecBaseSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.literal("number"),
  unit: z.string().optional(),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().finite().positive(),
  defaultValue: z.number().finite(),
  category: z.enum(["feel", "difficulty", "presentation", "accessibility"]),
});

/**
 * Floating-point tolerance for tuning grid validation (`min + k * step` or `max`).
 * `step` defines the legal quantized value grid (not just a UI hint), enforced on both
 * `defaultValue` and runtime `values[key]`.
 */
export const TUNING_STEP_EPSILON = 1e-6;

export function isOnTuningStepGrid(val: number, min: number, max: number, step: number): boolean {
  if (val < min - TUNING_STEP_EPSILON || val > max + TUNING_STEP_EPSILON) return false;
  if (Math.abs(val - max) <= TUNING_STEP_EPSILON) return true;
  const steps = (val - min) / step;
  return Math.abs(steps - Math.round(steps)) <= TUNING_STEP_EPSILON;
}

function validateNumberTuningSpec(
  spec: z.infer<typeof NumberTuningParamSpecBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  if (spec.min > spec.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": min (${spec.min}) > max (${spec.max})`,
    });
    return;
  }
  if (spec.defaultValue < spec.min || spec.defaultValue > spec.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": defaultValue (${spec.defaultValue}) outside [${spec.min}, ${spec.max}]`,
    });
  } else if (!isOnTuningStepGrid(spec.defaultValue, spec.min, spec.max, spec.step)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": defaultValue (${spec.defaultValue}) is not aligned to step grid (min=${spec.min}, step=${spec.step})`,
    });
  }
}

export const NumberTuningParamSpecSchema = NumberTuningParamSpecBaseSchema.superRefine(
  validateNumberTuningSpec,
);

export const BooleanTuningParamSpecSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.literal("boolean"),
  defaultValue: z.boolean(),
  category: z.enum(["feel", "difficulty", "presentation", "accessibility"]),
});

export const TuningParamSpecSchema = z
  .discriminatedUnion("type", [
    NumberTuningParamSpecBaseSchema,
    BooleanTuningParamSpecSchema,
  ])
  .superRefine((spec, ctx) => {
    if (spec.type === "number") {
      validateNumberTuningSpec(spec, ctx);
    }
  });
export type TuningParamSpec = z.infer<typeof TuningParamSpecSchema>;

export const GameConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    specs: z.array(TuningParamSpecSchema),
    values: z.record(z.union([z.number().finite(), z.boolean()])),
    touchControls: z.enum(["auto", "dpad", "none"]).optional(),
    playtestMode: z.enum(["action", "sandbox-pointer", "generic-interactive"]).optional(),
  })
  .superRefine((cfg, ctx) => {
    const specMap = new Map<string, TuningParamSpec>();
    for (const spec of cfg.specs) {
      if (specMap.has(spec.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate tuning spec key: ${spec.key}`,
        });
      }
      specMap.set(spec.key, spec);
    }

    const valueKeys = new Set(Object.keys(cfg.values));
    for (const [key, spec] of specMap) {
      if (!valueKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing tuning value for declared spec "${key}"`,
        });
        continue;
      }
      const val = cfg.values[key];
      if (spec.type === "number") {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" must be a finite number`,
          });
        } else if (val < spec.min || val > spec.max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" (${val}) outside [${spec.min}, ${spec.max}]`,
          });
        } else if (!isOnTuningStepGrid(val, spec.min, spec.max, spec.step)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" (${val}) is not aligned to step grid (min=${spec.min}, step=${spec.step})`,
          });
        }
      } else if (typeof val !== "boolean") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Tuning value "${key}" must be a boolean`,
        });
      }
    }

    for (const key of valueKeys) {
      if (!specMap.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Undeclared tuning value key "${key}" not present in specs[]`,
        });
      }
    }
  });
export type GameConfig = z.infer<typeof GameConfigSchema>;

/**
 * Stable scene & gameplay object identity for "click object -> edit -> same-scene A/B playtest".
 */
export const NormalizedRectSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    w: z.number().finite().positive().max(1),
    h: z.number().finite().positive().max(1),
  })
  .strict()
  .superRefine((rect, ctx) => {
    if (rect.x + rect.w > 1.0001 || rect.y + rect.h > 1.0001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "NormalizedRect extends outside [0, 1] bounds",
      });
    }
  });
export type NormalizedRect = z.infer<typeof NormalizedRectSchema>;

export const StableObjectRefSchema = z
  .object({
    sceneId: z.string().min(1),
    objectId: z.string().min(1),
    kind: z.string().min(1),
    label: z.string().min(1),
    screenBounds: NormalizedRectSchema.optional(),
  })
  .strict();
export type StableObjectRef = z.infer<typeof StableObjectRefSchema>;

/**
 * Structured asset slot manifest enforcing Generation != Adoption and hitbox/anchor locks.
 */
export const AssetKindSchema = z.enum([
  "sprite",
  "spritesheet",
  "background",
  "poster",
  "audio",
  "model3d",
  "font",
]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const HitboxSpecSchema = z.object({
  unit: z.enum(["px", "world"]).default("px"),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  offsetX: z.number().finite().default(0),
  offsetY: z.number().finite().default(0),
});
export type HitboxSpec = z.infer<typeof HitboxSpecSchema>;

export const AnchorSpecSchema = z.object({
  origin: z.enum(["top-left", "center", "bottom-center"]).default("top-left"),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});
export type AnchorSpec = z.infer<typeof AnchorSpecSchema>;

export const AssetProvenanceSchema = z.object({
  source: z.enum(["procedural", "generated", "library-cc0", "user-upload"]),
  license: z.string().min(1),
  provider: z.string().optional(),
  model: z.string().optional(),
  prompt: z.string().optional(),
  referenceHash: z.string().refine(isValidSha256Hex).optional(),
});
export type AssetProvenance = z.infer<typeof AssetProvenanceSchema>;

export const AssetSlotEntrySchema = z
  .object({
    slotId: z.string().min(1),
    kind: AssetKindSchema,
    label: z.string().min(1),
    adoptedHash: z.string().refine(isValidSha256Hex),
    adoptedPath: z.string().min(1).superRefine((val, ctx) => {
      try {
        assertSafeRelativePosixPath(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err instanceof Error ? err.message : "Invalid relative POSIX path",
        });
      }
    }),
    expectedWidth: z.number().int().positive().optional(),
    expectedHeight: z.number().int().positive().optional(),
    maxAspectDelta: z.number().finite().min(0).max(1).default(0.15),
    hitbox: HitboxSpecSchema.optional(),
    anchor: AnchorSpecSchema.optional(),
    provenance: AssetProvenanceSchema,
  })
  .superRefine((slot, ctx) => {
    const hasW = slot.expectedWidth !== undefined;
    const hasH = slot.expectedHeight !== undefined;
    if (hasW !== hasH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Slot "${slot.slotId}": expectedWidth and expectedHeight must be provided as a pair`,
      });
    }
  });
export type AssetSlotEntry = z.infer<typeof AssetSlotEntrySchema>;

export const AssetsManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    slots: z.array(AssetSlotEntrySchema),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    for (const slot of manifest.slots) {
      if (seen.has(slot.slotId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate slotId in AssetsManifest: ${slot.slotId}`,
        });
      }
      seen.add(slot.slotId);
    }
  });
export type AssetsManifest = z.infer<typeof AssetsManifestSchema>;

export const AssetCandidateStatusSchema = z.enum([
  "pending",
  "ready",
  "failed",
  "unknown_outcome",
]);
export type AssetCandidateStatus = z.infer<typeof AssetCandidateStatusSchema>;

export const AssetCandidateRemoteStatusSchema = z.enum([
  "not_submitted",
  "pending",
  "completed",
  "failed",
  "unknown_outcome",
]);
export type AssetCandidateRemoteStatus = z.infer<typeof AssetCandidateRemoteStatusSchema>;

export const AssetCandidateLocalStateSchema = z.enum([
  "none",
  "fetching",
  "persisted",
  "write_failed",
]);
export type AssetCandidateLocalState = z.infer<typeof AssetCandidateLocalStateSchema>;

export const AssetCandidateSchema = z
  .object({
    candidateId: z.string().min(1),
    projectId: z.string().min(1),
    slotId: z.string().min(1),
    providerAccountId: z.string().min(1).default("default"),
    idempotencyKey: z.string().min(1),
    requestFingerprint: z.string().refine(isValidSha256Hex, "Must be SHA-256 request fingerprint"),
    status: AssetCandidateStatusSchema,
    remoteStatus: AssetCandidateRemoteStatusSchema.default("not_submitted"),
    localState: AssetCandidateLocalStateSchema.default("none"),
    version: z.number().int().positive().refine(Number.isSafeInteger).default(1),
    contentHash: z.string().refine(isValidSha256Hex).optional(),
    localPath: z.string().min(1).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    provider: z.string().min(1),
    model: z.string().min(1),
    providerJobId: z.string().min(1).optional(),
    errorMessage: z.string().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((cand, ctx) => {
    if (cand.status === "ready") {
      if (!cand.contentHash || !cand.localPath) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "AssetCandidate with status='ready' requires both contentHash and localPath",
        });
      }
      if (cand.remoteStatus !== "completed" || cand.localState !== "persisted") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "AssetCandidate with status='ready' requires remoteStatus='completed' and localState='persisted'",
        });
      }
    }
    if (cand.localState === "persisted" && (!cand.contentHash || !cand.localPath)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AssetCandidate with localState='persisted' requires contentHash and localPath",
      });
    }
    const hasW = cand.width !== undefined;
    const hasH = cand.height !== undefined;
    if (hasW !== hasH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AssetCandidate width and height must be provided as a pair",
      });
    }
  });
export type AssetCandidate = z.infer<typeof AssetCandidateSchema>;
