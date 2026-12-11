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
  /** References captured with the skill for this turn. An empty list means the skill has none. */
  references?: readonly { slug: string; body: string }[];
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
const replayMetricValue = z.union([z.string().max(120), z.boolean(), z.number().finite()]);
const replayCondition = z.discriminatedUnion("operator", [
  z.object({ operator: z.literal("eq"), metric: z.string().trim().min(1).max(80), value: replayMetricValue }).strict(),
  z.object({ operator: z.literal("gte"), metric: z.string().trim().min(1).max(80), value: z.number().finite() }).strict(),
  z.object({ operator: z.literal("lte"), metric: z.string().trim().min(1).max(80), value: z.number().finite() }).strict(),
  z.object({ operator: z.literal("phase"), value: z.enum(["menu", "playing", "upgrade", "cleared", "failed", "paused"]) }).strict(),
]);
const replayUntil = z.object({
  condition: replayCondition,
  timeoutMs: z.number().int().min(100).max(5000),
}).strict();
const replayInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tap"), at: replayPoint, holdMs: z.number().int().min(0).max(1500).optional() }).strict(),
  z.object({ type: z.literal("wait"), until: replayUntil }).strict(),
  z.object({
    type: z.literal("drag"), from: replayPoint, to: replayPoint,
    holdMs: z.number().int().min(0).max(1500).optional(),
    durationMs: z.number().int().min(32).max(800).optional(),
    steps: z.number().int().min(2).max(32).optional(),
    cancel: z.literal(true).optional(),
    until: replayUntil.optional(),
  }).strict(),
  z.object({
    type: z.literal("key"),
    code: replayKeyCode,
    holdMs: z.number().int().min(0).max(1500).optional(),
    until: replayUntil.optional(),
  }).strict(),
  z.object({
    type: z.literal("chord"),
    codes: z.array(replayKeyCode).min(1).max(4),
    holdMs: z.number().int().min(0).max(1500).optional(),
    until: replayUntil.optional(),
  }).strict(),
  z.object({
    type: z.literal("multiTap"),
    points: z.array(replayPoint).min(1).max(3),
    holdMs: z.number().int().min(0).max(1500).optional(),
    until: replayUntil.optional(),
  }).strict(),
]).superRefine((input, ctx) => {
  if ("holdMs" in input && input.holdMs !== undefined && "until" in input && input.until) {
    ctx.addIssue({ code: "custom", message: "Use either a fixed holdMs or a bounded until condition" });
  }
});
const replaySequence = z.array(replayInput).min(1).max(6).refine(
  inputs => inputs.some(input => input.type !== "wait") &&
    inputs.reduce((ms, input) => ms + ("until" in input ? input.until?.timeoutMs ?? 0 : 0), 0) <= 12_000,
  "Replay requires a real input and allows at most 12000 ms of conditional waits",
);
const mobileReplaySequence = replaySequence.refine(
  inputs => inputs.every(input => input.type !== "key" && input.type !== "chord"),
  "Mobile replay requires touch inputs",
);
export const ExperienceProbeSchema = z.object({
  action: z.string().trim().min(1).max(320),
  expected: z.string().trim().min(1).max(500),
  metric: z.object({ name: z.string().trim().min(1).max(80), equals: replayMetricValue }).strict().optional(),
  settleMs: z.number().int().min(0).max(1500).optional(),
  desktop: replaySequence.refine(inputs => inputs.every(input => input.type !== "drag" || !input.cancel), "Touch cancellation requires a mobile viewport"),
  mobile: mobileReplaySequence,
  "mobile-landscape": mobileReplaySequence.optional(),
}).strict();
export type ExperienceProbe = z.infer<typeof ExperienceProbeSchema>;

export const TerminalOutcomeKindSchema = z.enum(["cleared", "failed"]);
export type TerminalOutcomeKind = z.infer<typeof TerminalOutcomeKindSchema>;

export const TerminalNearFinishSetupSchema = z.object({
  hookId: z.string().trim().min(1).max(80).default("near_finish"),
  params: z.record(z.union([z.string().max(120), z.boolean(), z.number().finite()])).optional(),
}).strict();
export type TerminalNearFinishSetup = z.infer<typeof TerminalNearFinishSetupSchema>;

export const TerminalOutcomeProbeSpecSchema = z.object({
  outcome: TerminalOutcomeKindSchema,
  action: z.string().trim().min(1).max(320),
  expected: z.string().trim().min(1).max(500),
  setup: TerminalNearFinishSetupSchema.optional(),
  metric: z.object({ name: z.string().trim().min(1).max(80), equals: replayMetricValue }).strict().optional(),
  settleMs: z.number().int().min(0).max(1500).optional(),
  desktop: replaySequence.refine(inputs => inputs.every(input => input.type !== "drag" || !input.cancel), "Touch cancellation requires a mobile viewport"),
  mobile: mobileReplaySequence,
  "mobile-landscape": mobileReplaySequence.optional(),
}).strict();
export type TerminalOutcomeProbeSpec = z.infer<typeof TerminalOutcomeProbeSpecSchema>;

export const TerminalPlaytestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("endless"),
    reason: z.string().trim().min(1).max(240).optional(),
  }).strict(),
  z.object({
    kind: z.literal("finite"),
    outcomes: z.array(TerminalOutcomeProbeSpecSchema).min(1).max(2).refine(
      (list) => new Set(list.map((item) => item.outcome)).size === list.length,
      "Terminal playtest outcomes must have unique outcome kinds",
    ),
    requireRestartAfterOutcome: z.boolean().default(true),
  }).strict(),
]);
export type TerminalPlaytest = z.infer<typeof TerminalPlaytestSchema>;

const optionalProse = z.string().trim().min(1).optional();
const proseList = (max: number) => z.array(z.string().trim().min(1)).max(max);

/**
 * Genre anchor locked before implementation so an original game stays recognizable, delivers the
 * genre's native fun, and avoids defaulting to a stock loop. Every field is optional (backward compatible).
 */
export const GenreAnchorSchema = z.object({
  /** What a viewer recognizes within one second of seeing a frame. */
  firstGlance: optionalProse,
  /** The verb loop players of this genre come for. */
  nativeFun: optionalProse,
  /** The concrete win / finish / payoff state. */
  outcome: optionalProse,
  /** The stock or cliché version deliberately NOT being built. */
  rejectedCliche: optionalProse,
  /** One mechanic or presentation twist unique to this game. */
  signatureTwist: optionalProse,
  /** The peak, screenshot-worthy moment of a session. */
  peakMoment: optionalProse,
});
export type GenreAnchor = z.infer<typeof GenreAnchorSchema>;

/** Multi-genre progression arc (beats, difficulty, content inventory, win/lose loop). */
export const ProgressionArcSchema = z.object({
  /** Ordered beats such as onboarding → escalation → twist → climax → resolution. */
  beats: proseList(24).optional(),
  /** What scales over the session and by how much. */
  difficultyCurve: optionalProse,
  /** Real content counts (levels, rooms, enemies, cards, recipes...). */
  contentInventory: proseList(48).optional(),
  /** Fail state, retry cost, and what persists between attempts. */
  winLoseLoop: optionalProse,
});
export type ProgressionArc = z.infer<typeof ProgressionArcSchema>;

function isSafeAssetPlanPath(value: string): boolean {
  try {
    assertSafeRelativePosixPath(value);
    return true;
  } catch {
    return false;
  }
}

/** One planned visible asset that must be produced, reused, or explicitly replaced by its fallback. */
export const AssetPlanItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(400),
  kind: z.string().trim().min(1).max(40),
  targetPath: z.string().trim().min(1).max(260).refine(isSafeAssetPlanPath, "targetPath must be a safe workspace-relative POSIX path"),
  fallback: z.string().trim().min(1).max(600).optional(),
});
export type AssetPlanItem = z.infer<typeof AssetPlanItemSchema>;

export const MAX_ASSET_PLAN_ITEMS = 64;
export const MAX_REGRESSION_PROBES = 12;

export interface GameplayDepthFields {
  genreAnchor?: GenreAnchor | undefined;
  progressionArc?: ProgressionArc | undefined;
  assetPlan?: readonly AssetPlanItem[] | undefined;
}

/** Formats genre anchor, progression arc and asset plan as prompt lines (empty string when nothing is set). */
export function formatGameplayDepthPromptLines(fields: GameplayDepthFields): string[] {
  const lines: string[] = [];
  const anchor = fields.genreAnchor;
  if (anchor) {
    const parts = [
      anchor.firstGlance ? `  - First glance: ${anchor.firstGlance}` : "",
      anchor.nativeFun ? `  - Native fun: ${anchor.nativeFun}` : "",
      anchor.outcome ? `  - Outcome: ${anchor.outcome}` : "",
      anchor.rejectedCliche ? `  - Rejected cliché (do NOT build): ${anchor.rejectedCliche}` : "",
      anchor.signatureTwist ? `  - Signature twist: ${anchor.signatureTwist}` : "",
      anchor.peakMoment ? `  - Peak moment: ${anchor.peakMoment}` : "",
    ].filter(Boolean);
    if (parts.length > 0) lines.push(`- Genre Anchor:\n${parts.join("\n")}`);
  }
  const arc = fields.progressionArc;
  if (arc) {
    const parts = [
      arc.beats?.length ? `  - Beats: ${arc.beats.join(" → ")}` : "",
      arc.difficultyCurve ? `  - Difficulty curve: ${arc.difficultyCurve}` : "",
      arc.contentInventory?.length ? `  - Content inventory: ${arc.contentInventory.join("; ")}` : "",
      arc.winLoseLoop ? `  - Win/lose loop: ${arc.winLoseLoop}` : "",
    ].filter(Boolean);
    if (parts.length > 0) lines.push(`- Progression Arc:\n${parts.join("\n")}`);
  }
  if (fields.assetPlan?.length) {
    lines.push(`- Asset Plan (close every item: produced, reused, or explicit fallback):\n${fields.assetPlan
      .map((item) => `  - [${item.id}] ${item.kind} → ${item.targetPath}: ${item.role}${item.fallback ? ` (fallback: ${item.fallback})` : ""}`)
      .join("\n")}`);
  }
  return lines;
}

/**
 * Tolerantly extracts the optional gameplay-depth extensions (genreAnchor, progressionArc, assetPlan)
 * from untrusted tool input. Invalid items are dropped instead of failing the whole plan.
 */
export function normalizeDirectorSpecExtensions(raw: unknown): GameplayDepthFields {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: { genreAnchor?: GenreAnchor; progressionArc?: ProgressionArc; assetPlan?: AssetPlanItem[] } = {};
  const cleanRecord = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const cleaned: Record<string, string | string[]> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (typeof val === "string") {
        if (val.trim()) cleaned[key] = val.trim();
      } else if (Array.isArray(val)) {
        const list = val.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
        if (list.length) cleaned[key] = list;
      }
    }
    return Object.keys(cleaned).length ? cleaned : undefined;
  };
  const anchor = GenreAnchorSchema.safeParse(cleanRecord(rec.genreAnchor));
  if (anchor.success && Object.values(anchor.data).some((v) => v !== undefined)) out.genreAnchor = anchor.data;
  const arc = ProgressionArcSchema.safeParse(cleanRecord(rec.progressionArc));
  if (arc.success && Object.values(arc.data).some((v) => v !== undefined)) out.progressionArc = arc.data;
  if (Array.isArray(rec.assetPlan)) {
    const items = rec.assetPlan.flatMap((item) => {
      const parsed = AssetPlanItemSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }).slice(0, MAX_ASSET_PLAN_ITEMS);
    if (items.length) out.assetPlan = items;
  }
  return out;
}

/**
 * Structured Game Director Specification inspired by high-craft indie game specs.
 * Deliberately places NO artificial low character-count cap on prose fields so creators and
 * planning agents can describe opening shots, lighting, silhouettes, physics tables, and
 * game-specific verification checks in full detail.
 */
export const DirectorSpecSchema = z
  .object({
    /** Opening 2-second sightline & framing (camera angle, foreground hero, moving landmark, mobile portrait crop). */
    openingShot: z.string().trim().min(1).optional(),
    /** Sky/key-light/shadow palette triad, surface colors, dynamic lights, and shading/post-pass recipe. */
    paletteAndLighting: z.string().trim().min(1).optional(),
    /** Recognizable landmarks and living ambient motion (trains, crowds, waterfalls, windmills, birds, beacons). */
    landmarksAndLife: z.array(z.string().trim().min(1)).default([]),
    /** Distinct silhouettes for player hero, rivals/enemies, and hero back/shoulder third-person details. */
    distinctSilhouettes: z.array(z.string().trim().min(1)).default([]),
    /** Concrete feel numbers, single-table physics/visual/audio coupling, secondary inertia motion, and feedback cues. */
    feelAndSecondaryMotion: z.string().trim().min(1).optional(),
    /** Module contract (coordinate conventions, shared state/physics table, single-source event bus). */
    moduleContract: z.string().trim().min(1).optional(),
    /** Game-specific failure-mode QA checks to verify during candidate playtest. */
    verificationChecklist: z.array(z.string().trim().min(1)).default([]),
    /** Optional genre anchor (first glance, native fun, outcome, rejected cliché, twist, peak moment). */
    genreAnchor: GenreAnchorSchema.optional(),
    /** Optional multi-genre progression arc. */
    progressionArc: ProgressionArcSchema.optional(),
    /** Optional closed-loop list of visible assets to produce or reuse. */
    assetPlan: z.array(AssetPlanItemSchema).max(MAX_ASSET_PLAN_ITEMS).optional(),
  })
  .strict();
export type DirectorSpec = z.infer<typeof DirectorSpecSchema>;

export const OriginalIdeaDirectionSchema = z.object({
  dimension: z.enum(["2d", "3d"]),
  gameplay: z.enum(["kart-racing", "road-racing", "water-racing", "other"]),
  playerAction: z.string().trim().min(1),
  outcome: z.string().trim().min(1),
  requirements: z.array(z.string().trim().min(1)),
  references: z.array(z.string().trim().min(1)),
  title: z.string().trim().min(1).max(80),
  directorSpec: DirectorSpecSchema,
}).strict();
export type OriginalIdeaDirection = z.infer<typeof OriginalIdeaDirectionSchema>;

export function formatDirectorSpecPromptBlock(spec?: DirectorSpec | null): string {
  if (!spec) return "";
  const lines: string[] = [];
  if (spec.openingShot) lines.push(`- Opening Shot (First 2 Seconds): ${spec.openingShot}`);
  if (spec.paletteAndLighting) lines.push(`- Palette & Lighting: ${spec.paletteAndLighting}`);
  if (spec.landmarksAndLife.length > 0) {
    lines.push(`- Landmarks & Living World:\n${spec.landmarksAndLife.map((item) => `  - ${item}`).join("\n")}`);
  }
  if (spec.distinctSilhouettes.length > 0) {
    lines.push(`- Distinct Silhouettes & Hero Back Details:\n${spec.distinctSilhouettes.map((item) => `  - ${item}`).join("\n")}`);
  }
  if (spec.feelAndSecondaryMotion) lines.push(`- Feel, Physics & Secondary Motion: ${spec.feelAndSecondaryMotion}`);
  if (spec.moduleContract) lines.push(`- Module Contract: ${spec.moduleContract}`);
  if (spec.verificationChecklist.length > 0) {
    lines.push(`- Game-Specific Verification Checklist:\n${spec.verificationChecklist.map((item) => `  - ${item}`).join("\n")}`);
  }
  lines.push(...formatGameplayDepthPromptLines(spec));
  if (lines.length === 0) return "";
  return ["[Director Production Specification — MUST HONOR]", ...lines].join("\n");
}

export interface DirectorPromptEnhancerParams {
  rawPrompt: string;
  scope?: "first-playable";
  preparingOriginal?: boolean;
  engineId?: string;
  projectName?: string;
  lookPreset?: string;
  worldTheme?: string;
  artDirection?: ArtDirection | null;
  existingSummary?: string;
}

/**
 * Heuristic deciding whether a creator's first-turn prompt on a blank project is a brief,
 * unstructured idea that benefits from automatic Director-Prompt expansion.
 * Skips prompts that are already detailed (>260 chars) or structured with headings/checklists.
 */
export function shouldAutoEnhancePrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (/^\s*#{1,3}\s+/m.test(trimmed)) return false;
  if (/(?:OPENING SHOT|ART DIRECTION|GAME-SPECIFIC VERIFICATION|首帧镜头|美术方向与光影|交付前专项自检)/i.test(trimmed)) {
    return false;
  }
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const bulletLines = nonEmptyLines.filter((line) => /^\s*(?:[-*•]|\d+[.)、])\s+/.test(line));
  if (bulletLines.length >= 3 && nonEmptyLines.length >= 4) return false;
  return true;
}

/**
 * Builds the system + user prompt pair used by PressMake's "Enhance Prompt (AI 扩写导演级 Prompt)"
 * action. Intentionally imposes NO arbitrary word/character limit so the expanded specification can
 * be as rich, concrete, and playable-game-complete as the creator's idea warrants.
 */
export function buildDirectorPromptEnhancerMessages(params: DirectorPromptEnhancerParams): {
  systemPrompt: string;
  userPrompt: string;
} {
  const raw = params.rawPrompt.trim();
  const hasCjk = /[\u4e00-\u9fff]/.test(raw);
  const engineId = params.engineId || "three-3d";
  const firstPlayable = params.scope === "first-playable";
  const kartBrief = firstPlayable && !params.preparingOriginal && /卡丁车|\bkarts?\b|\bkarting\b/i.test(raw);
  const engineHint = params.preparingOriginal
    ? "PressMake supports 2D Phaser, 3D Three.js, and Godot when explicitly requested. Describe production requirements and controls from the primary gameplay before a runtime is selected."
    : engineId === "three-3d"
      ? "PressMake Three.js 3D TypeScript/Vite project with `@pressmake/three-runtime` (world-presentation, pixel-diorama, mirror-water, cel-material with optional halftone shadows, path-surface, terrain-surface, scene-dressing, hero-presentation, kart-drift-physics, rig-ik, stylized-vfx comic popups, vfx-audio) and real 3D `.glb` asset generation via Voxa3D/Tripo + Blender actor normalization."
      : engineId === "godot-4"
        ? "PressMake Godot 4.x GDScript project with Forward+ / Web gl_compatibility rendering, structured scenes, and real 2D/3D assets."
        : "PressMake Phaser 2D TypeScript/Vite project with crisp sprite/tile pipelines, procedural audio, and responsive desktop + 9:16 mobile controls.";

  const systemPrompt = [
    "You are PressMake's Principal Game Director & Art Director Prompt Architect.",
    "Your job is to expand a creator's brief idea into a rich, concrete, studio-grade Game Production Prompt that can be edited by the creator and directly executed inside PressMake to produce an unforgettable indie-quality playable game.",
    "",
    "CORE RULES:",
    "1. NO ARTIFICIAL LENGTH LIMIT, HIGH SIGNAL DENSITY: Write as richly, concretely, and completely as the game warrants (do NOT artificially cap length or omit concrete visual/physics/gameplay details). Prefer crisp, scannable bullet specs with concrete colors/numbers/names over repetitive essay prose — zero filler or buzzwords.",
    "2. MATCH CREATOR LANGUAGE: Write in the same primary language as the creator's prompt (" +
      (hasCjk
        ? "Simplified Chinese with clear English technical/UI terms where helpful"
        : "English") +
      "). Preserve every specific character, art style, genre, negative constraint (e.g. 'no coastal', 'not dark night'), and gameplay fantasy the creator asked for — NEVER override or drift their theme.",
    "3. TARGET PRESSMAKE'S REAL STUDIO ARCHITECTURE: " + engineHint,
    "   - NEVER ask for 'one single self-contained HTML file', 'Three.js r128 from cdnjs', 'no external assets', or 'zero UI text / 18-second video only'. PressMake builds modular TypeScript/GDScript studio projects with real GLB/image assets, `src/config.json` live tuning sliders, desktop + mobile touch controls, and playable start/restart loops.",
    ...(firstPlayable ? [
      "FIRST PLAYABLE SCOPE: State the creator's explicit requirements and the director's proposed first playable scope separately. Honor explicit scope, art and gameplay requirements. For unspecified scope, make one complete, polished, replayable scenario with a clear action, feedback and outcome. Keep detailed direction for what the player sees, controls and hears in this scenario. Put inferred extra stages, characters, modes or secondary assets into an optional follow-up section outside the current build and its acceptance checks.",
    ] : []),
    ...(params.preparingOriginal ? [
      "Classify the player's primary action. Background art, posters, analogies, and excluded features do not define the genre or dimension. Select kart-racing only for racing karts, road-racing only for road racing, water-racing only for racing on water, and other for everything else.",
      "For actual kart racing, specify one original readable circuit, reachable drift, charge and boost, keyboard and touch controls, chase camera, a valid finish and restart, and chaseDistance and handling tuning. Preserve any explicitly requested scope.",
    ] : []),
    ...(kartBrief ? [
      "KART FIRST PLAYABLE: Apply this when kart racing is the requested gameplay. Unless the creator explicitly requested more content, design one short original circuit, one readable driver and kart, and one practice/time-trial event. Design a reachable bend that demonstrates drift → charge → exit boost with real keyboard and touch input from a normal start. Specify chase camera, steering response, grip/slip transition, speed feedback, legible racing line and distinct boost feedback. Expose chaseDistance and a handling parameter for live tuning. Make the drift/boost action, a valid finish and restart the verification targets. Additional rivals, cups and decorative landmarks beyond what communicates the circuit are optional follow-up ideas.",
    ] : []),
    "4. MANDATORY CONCRETE SECTIONS (adapt headings naturally to the game's genre):",
    firstPlayable
      ? "   - **首帧镜头与活世界开场 / OPENING SHOT & LIVE ATTRACT SCENE**: Specify camera, focal subject, readable start cue and desktop/9:16 framing. Use moving landmarks and horizon layers for an open world, or a legible close view and responsive details for a fixed-camera or tabletop game."
      : "   - **首帧镜头与活世界开场 / OPENING SHOT & LIVE ATTRACT SCENE**: Specify exact frame-1 composition (camera placement, foreground hero, mid-ground moving landmark, far silhouette, lightweight title over live moving scene, and 9:16 mobile portrait legibility).",
    "   - **美术方向与光影配色 / ART DIRECTION, PALETTE & LIGHTING**: Concrete sky/key-light/shadow color triad, surface colors, shader/post-pass recipe (e.g. cel-shaded with ink outlines & subtle shadow halftone, 3D pixel diorama with OKLab 90-color Bayer dither & doll's-house cutaway, mirror-water planar reflections, or wet-night neon), and lighting mood.",
    firstPlayable
      ? "   - **世界地标与动态生机 / WORLD, TRACK / ARENA & LIVING DETAILS**: Design the spatial layout and recognizable visual landmarks needed for this scenario. Give these details a purpose such as teaching the route, conveying speed or identifying an interactable. Specify selected details concretely, with no minimum landmark count."
      : "   - **世界地标与动态生机 / WORLD, TRACK / ARENA & LIVING DETAILS**: 3–6 unmistakable landmarks, spatial layout, and continuous background life (trains, crowds, flags, birds, windmills, waterfalls, drifting clouds) so the world feels inhabited and gives real speed/scale cues.",
    firstPlayable
      ? "   - **角色/载具轮廓与背面细节 / HERO & DISTINCT SILHOUETTES**: Describe the main subject and any characters or vehicles in the current scope. Prioritize their camera-facing details, such as the hero's back and shoulders in third person. If rivals are in scope, make their silhouettes distinct."
      : "   - **角色/载具轮廓与背面细节 / HERO, RIVALS & DISTINCT SILHOUETTES**: Concrete silhouette & livery descriptions for the player hero (prioritizing back/shoulder/tail details for 3rd-person camera!) and distinct rival/enemy classes — never generic blobs.",
    "   - **题材锚点 / GENRE ANCHOR**: What a viewer recognizes at first glance, the genre's native fun, the win/finish outcome, the stock cliché you reject, one signature twist, and the peak moment. Respect the creator's genre (puzzle, rhythm, deduction, sim, sports, builder, narrative...) — never default to racing or a generic 30-second arcade loop.",
    "   - **核心玩法、物理手感与二级动态 / CORE LOOP, HANDLING, PHYSICS & SECONDARY MOTION**: Real concrete tuning numbers fitting THIS genre (speeds, durations, input windows, charges, hit-stop, gravity/friction, puzzle step counts, timing tolerances), unified physics/VFX/audio coupling, secondary inertia (body roll, scarf/cloak lag, FOV kick, recoil, comic onomatopoeia pop-ups), and " + (firstPlayable ? "AI behaviors for any AI actors in the current scope." : "AI behaviors."),
    "   - **玩法推进与内容清单 / PROGRESSION ARC & CONTENT INVENTORY**: Ordered beats (onboarding → escalation → twist → climax → resolution), difficulty curve, real content counts, and the win/lose/retry loop.",
    "   - **资产清单 / ASSET PLAN**: Each visible asset with id, role, kind, target path under assets/, and a fallback.",
    "   - **镜头、操作与双端适配 / CAMERA, CONTROLS & DESKTOP/MOBILE UX**: Exact keyboard/mouse bindings, responsive touch controls, camera modes/transitions, minimal high-contrast HUD, and `src/config.json` live tuning knobs.",
    "   - **合成/分层音效 / AUDIO DIRECTION**: Layered continuous ambience/engine/wind + event-driven gameplay transients (Web Audio / SFX) gated on first user interaction.",
    firstPlayable
      ? "   - **交付前专项自检清单 / GAME-SPECIFIC VERIFICATION CHECKLIST**: Specify real inputs and an observable gameplay result in each viewport. Cover the signature interaction, a meaningful failure or recovery case, and a clean restart. Include visual/audio checks where they support the current scenario and creator requirements."
      : "   - **交付前专项自检清单 / GAME-SPECIFIC VERIFICATION CHECKLIST**: 5–8 concrete failure modes specific to THIS game to inspect on both desktop and mobile screenshots (e.g., helmet inside canopy, arch/tunnel clearance, lap counting after loop, foot grounding, rival silhouette readability, mobile portrait opening frame).",
    params.preparingOriginal
      ? '5. Return one JSON object with "expandedPrompt" (the complete rich production prompt as a string) and "direction". direction contains dimension ("2d" or "3d"), gameplay ("kart-racing", "road-racing", "water-racing", or "other"), playerAction, outcome, requirements (explicit requests including exclusions), references (illustrative details), title (up to 80 chars), and directorSpec. directorSpec can contain openingShot, paletteAndLighting, landmarksAndLife, distinctSilhouettes, feelAndSecondaryMotion, verificationChecklist, genreAnchor and assetPlan. For one useful raster asset, use kind "image" and name a stable .png path under assets/ with a fallback. Other assets may use native formats. Preserve the full prose in expandedPrompt. Output valid JSON with no preamble.'
      : "5. OUTPUT ONLY THE EXPANDED PROMPT TEXT ITSELF — no meta preamble ('Here is your enhanced prompt:'), no outer markdown code fence wrapping the whole reply.",
    ...(params.preparingOriginal ? [
      'Keep structural field names exact. Example assetPlan item: {"id":"scene-backdrop","role":"painted backdrop for the opening scene","kind":"image","targetPath":"assets/director/scene-backdrop.png","fallback":"build the skyline with procedural geometry"}. landmarksAndLife and distinctSilhouettes are arrays of strings. genreAnchor is an object such as {"nativeFun":"the main player action","outcome":"the observable result"}.',
    ] : []),
  ].join("\n");

  const contextLines: string[] = [];
  if (params.projectName) contextLines.push(`Project Name: ${params.projectName}`);
  if (!params.preparingOriginal) contextLines.push(`Engine: ${engineId}`);
  if (params.lookPreset) contextLines.push(`Bound Look Preset: ${params.lookPreset}`);
  if (params.worldTheme) contextLines.push(`Detected World Theme: ${params.worldTheme}`);
  if (params.artDirection) {
    const ad = enrichImagePrompt("", params.artDirection).prompt;
    if (ad) contextLines.push(`Project Art Style Bible: ${ad}`);
  }
  if (params.existingSummary?.trim()) {
    contextLines.push(`Current Project Context:\n${params.existingSummary.trim()}`);
  }

  const userPrompt = [
    contextLines.length > 0 ? `[Studio Context]\n${contextLines.join("\n")}` : "",
    `[Creator's Original Idea]\n${raw}`,
    firstPlayable
      ? "Expand this into a concrete PressMake Game Director Prompt for the first playable build, keeping the creator's explicit requirements."
      : "Expand this into a complete, concrete, ready-to-build PressMake Game Director Prompt.",
  ]
    .filter(Boolean)
    .join("\n\n");

  return { systemPrompt, userPrompt };
}

export const DesignConstraintsSchema = z
  .object({
    schemaVersion: z.literal(1),
    gameTitle: z.string().min(1),
    engineId: z.string().min(1),
    creatorRequest: z.string().trim().min(1).optional(),
    firstPlayablePrompt: z.string().trim().min(1).optional(),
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
    signatureMoment: z.string().optional(),
    /** Optional full Game Director Specification locked from Plan Mode or first-turn bootstrap. */
    directorSpec: DirectorSpecSchema.optional(),
    experienceProbe: ExperienceProbeSchema.optional(),
    /** Optional terminal reachability contract (`finite` requires real outcome + single dialog + clean restart; `endless` skips terminal probe). */
    terminalPlaytest: TerminalPlaytestSchema.optional(),
    /** Optional top-level genre anchor (mirrors directorSpec.genreAnchor for non-plan bootstraps). */
    genreAnchor: GenreAnchorSchema.optional(),
    /** Optional top-level progression arc. */
    progressionArc: ProgressionArcSchema.optional(),
    /** Optional top-level closed-loop asset plan. */
    assetPlan: z.array(AssetPlanItemSchema).max(MAX_ASSET_PLAN_ITEMS).optional(),
    /** Verified experience probes locked for regression replay. Later turns may append but never silently drop them. */
    regressionProbes: z.array(ExperienceProbeSchema).max(MAX_REGRESSION_PROBES).optional(),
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
const TUNING_CATEGORY_ALIASES = new Map([
  ["movement", "feel"],
  ["combat", "difficulty"],
  ["weapon", "feel"],
  ["camera", "presentation"],
  ["audio", "presentation"],
]);
const TuningCategorySchema = z.preprocess(
  (value) => typeof value === "string" ? (TUNING_CATEGORY_ALIASES.get(value) ?? value) : value,
  z.enum(["feel", "difficulty", "presentation", "accessibility"]),
);

export const NumberTuningParamSpecBaseSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.literal("number"),
  unit: z.string().optional(),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().finite().positive(),
  defaultValue: z.number().finite(),
  category: TuningCategorySchema,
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
  category: TuningCategorySchema,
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
  sourceUrl: z
    .string()
    .url()
    .max(500)
    .refine((u) => /^https?:\/\//i.test(u), "sourceUrl must use http(s) protocol")
    .optional(),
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
