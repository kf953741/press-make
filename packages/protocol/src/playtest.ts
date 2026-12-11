import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { assertSafeRelativePosixPath, canonicalJson, isValidSha256Hex } from "./codec.js";
import {
  ExperienceProbeSchema,
  MAX_REGRESSION_PROBES,
  StableObjectRefSchema,
  TerminalOutcomeKindSchema,
  TerminalPlaytestSchema,
  type ExperienceProbe,
  type TerminalPlaytest,
} from "./creative.js";
import { findStudioTemplate } from "./catalog.js";
import type { PlaytestProfile, ViewportPreset } from "./engine.js";

declare module "./engine.js" {
  interface PlaytestProfile {
    /** Optional locked regression probes from design-constraints.json replayed on every required viewport. */
    regressionProbes?: readonly ExperienceProbe[];
    /** Optional terminal reachability contract (`finite` requires real outcome + single dialog + clean restart; `endless` skips). */
    terminalPlaytest?: TerminalPlaytest;
    /** Enforce zero visible virtual touch controls on non-touch desktop viewports (defaults to true for Three.js delivery profiles). */
    enforceDesktopNoTouchControls?: boolean;
    /** Opt-in 4-wheel scene-graph spin/steer/caliper evidence gate for drivable 4-wheel racing vehicles. */
    requiresFourWheelRotation?: boolean;
    /** Optional explicit viewport to verify during fast_tweak smoke runs (defaults to mobile for 9:16 templates, else viewports[0]). */
    smokeViewportId?: ViewportId;
    /** Optional host-trusted UI craft redline profile (`"fighting-ui-v1"` enforces strict redlines; `"advisory"` reports without blocking). */
    uiCraftProfile?: UiCraftProfile;
    /** Host-selected fighters and damage metric for the real combat replay. */
    fighterUiEvidence?: {
      readonly fighterIds: readonly [string, string];
      readonly defenderHudId: string;
      readonly defenderHpMetric: string;
    };
    /** Optional mobile control architecture profile used by layout ergonomics & gesture probes. */
    mobileControlProfile?: MobileControlProfile;
  }
}
import {
  SCENE_AUDIT_THRESHOLDS,
  SceneAuditSummarySchema,
  SceneAuditViewportReportSchema,
  evaluateSceneAuditFindings,
  sceneAuditCameraContextForProfile,
  sceneAuditMatchesFrame,
  type SceneAuditViewportReport,
} from "./scene-audit.js";
import { FailedCandidateBaselineSchema, ResolvedVerificationTrackSchema } from "./turn.js";

export * from "./scene-audit.js";

/** Authoritative Playtest evidence suite version shared by Playwright, Electron, and the Studio worker proxy. */
export const PLAYTEST_SUITE_VERSION = "1.1.0" as const;

export const VerificationLevelSchema = z.enum([
  "gameplay_verified",
  "boot_smoke_only",
  "failed",
]);
export type VerificationLevel = z.infer<typeof VerificationLevelSchema>;

export const QualityTierSchema = z.enum([
  "deliverable",
  "playable_needs_polish",
  "graybox_rejected",
  "unverified",
]);
export type QualityTier = z.infer<typeof QualityTierSchema>;

export const ViewportIdSchema = z.enum(["desktop", "mobile", "mobile-landscape"]);
export type ViewportId = z.infer<typeof ViewportIdSchema>;

export const UiAuditIssueCodeSchema = z.enum([
  "HUD_OFFSCREEN_CLIPPED",
  "TEXT_OVERFLOW_CLIPPED",
  "TOUCH_CONTROL_OCCLUDED",
  "CONTROL_OVERLAP_BLOCKED",
  "TOUCH_TARGET_TOO_SMALL",
  "SAFE_AREA_VIOLATION",
  "CANVAS_BLACK_OR_FROZEN",
  "CANVAS_OVEREXPOSED",
  "MOBILE_DUAL_PADS_IN_PORTRAIT",
  "MOBILE_BUTTON_CAP_EXCEEDED",
  "MOBILE_CHROME_BUDGET_EXCEEDED",
  "TOUCH_TARGET_SPACING_TOO_TIGHT",
  "TOUCH_REACH_ZONE_VIOLATION",
  "DESKTOP_TOUCH_CONTROLS_LEAKED",
]);
export type UiAuditIssueCode = z.infer<typeof UiAuditIssueCodeSchema>;

export const MobileControlParadigmSchema = z.enum([
  "direct-manipulation",
  "one-thumb-gesture",
  "split-gesture-fighter",
  "one-thumb-drag-steer",
  "floating-stick-minimal-arc",
  "steer-zones",
]);
export type MobileControlParadigmId = z.infer<typeof MobileControlParadigmSchema>;

export const MobileGestureProbeEvidenceSchema = z.object({
  viewportId: ViewportIdSchema,
  gestureType: z.enum(["tap", "hold", "swipe", "drag", "cancel"]),
  zoneId: z.string().min(1).max(64).optional(),
  actionId: z.string().min(1).max(64).optional(),
  dispatched: z.boolean(),
  stateChanged: z.boolean(),
  committedOnBlockedOrCancelled: z.boolean().optional(),
  durationMs: SafeNonNegativeIntSchema.optional(),
}).strict();
export type MobileGestureProbeEvidence = z.infer<typeof MobileGestureProbeEvidenceSchema>;

export const MobileControlProfileSchema = z.object({
  paradigm: MobileControlParadigmSchema,
  orientation: z.enum(["portrait", "landscape"]).optional(),
  isFighting: z.boolean().optional(),
  maxConcurrentButtonsPortrait: z.number().int().min(0).max(2).optional(),
  maxConcurrentButtonsLandscape: z.number().int().min(0).max(3).optional(),
  maxChromeAreaRatio: z.number().finite().min(0.01).max(0.5).optional(),
  enforceStrictErgonomics: z.boolean().optional(),
}).strict();
export type MobileControlProfile = z.infer<typeof MobileControlProfileSchema>;

export const UI_CRAFT_REPORT_VERSION = "ui-craft-v2" as const;
export const MIN_PORTRAIT_FIGHTER_HEIGHT_RATIO = 0.2;

export function desktopRoundTimerToleranceCss(contentWidthCss: number): number {
  return Math.max(2, contentWidthCss * 0.015);
}

export const UiCraftProfileSchema = z.enum(["fighting-ui-v1", "advisory"]);
export type UiCraftProfile = z.infer<typeof UiCraftProfileSchema>;

export const UiCraftFindingCodeSchema = z.enum([
  "GAME_CONTROL_EMOJI",
  "GENERIC_PRIMARY_CHROME",
  "IN_GAME_SAAS_CARD_SLOP",
  "TITLE_FIGHTER_OCCLUSION",
  "FIGHTER_HUD_RESPONSE_MISSING",
  "HUMANOID_ACTION_UNRIGGED",
  "ROUND_TIMER_OFF_CENTER",
  "PORTRAIT_FIGHTER_TOO_SMALL",
  "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
]);
export type UiCraftFindingCode = z.infer<typeof UiCraftFindingCodeSchema>;

export const UiCraftMeasurementIdSchema = z.enum([
  "desktop_round_timer_center",
  "mobile_portrait_fighter_height",
  "first_action_hint_non_overlap",
]);
export type UiCraftMeasurementId = z.infer<typeof UiCraftMeasurementIdSchema>;

export const UiCraftMeasurementStatusSchema = z.enum(["pass", "fail", "missing"]);
export type UiCraftMeasurementStatus = z.infer<typeof UiCraftMeasurementStatusSchema>;

export const UiCraftMeasurementSchema = z.object({
  id: UiCraftMeasurementIdSchema,
  status: UiCraftMeasurementStatusSchema,
  measuredValue: z.number().finite().optional(),
  threshold: z.number().finite().optional(),
  contentWidthCss: z.number().finite().positive().optional(),
  actorId: z.string().min(1).max(120).optional(),
  tick: SafeNonNegativeIntSchema.optional(),
  screenshotRef: z.string().min(1).max(200).optional(),
  screenshotSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
  detail: z.string().min(1).max(320).optional(),
}).strict();
export type UiCraftMeasurement = z.infer<typeof UiCraftMeasurementSchema>;

export function requiredFightingUiCraftMeasurementsForViewport(
  viewportId: ViewportId,
): readonly UiCraftMeasurementId[] {
  if (viewportId === "desktop") return ["desktop_round_timer_center"];
  if (viewportId === "mobile") return ["mobile_portrait_fighter_height", "first_action_hint_non_overlap"];
  return ["first_action_hint_non_overlap"];
}

export const UiCraftViewportStatusSchema = z.enum(["measured", "missing", "unsupported"]);
export type UiCraftViewportStatus = z.infer<typeof UiCraftViewportStatusSchema>;

export const UiCraftFindingSchema = z.object({
  code: UiCraftFindingCodeSchema,
  severity: z.enum(["blocking", "advisory"]),
  confidence: z.enum(["confirmed", "probable"]),
  viewportId: ViewportIdSchema,
  phase: z.string().min(1).max(40),
  target: z.string().min(1).max(80),
  message: z.string().min(1).max(320),
  measuredValue: z.number().finite().optional(),
  threshold: z.number().finite().optional(),
  tick: SafeNonNegativeIntSchema.optional(),
  screenshotRef: z.string().min(1).max(200).optional(),
  screenshotSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
}).strict();
export type UiCraftFinding = z.infer<typeof UiCraftFindingSchema>;

export const UiCraftFrameSchema = z.object({
  role: z.enum(["title", "title-world", "before-hit", "before-hit-no-timer", "before-hit-no-hint", "hold", "settled"]),
  path: z.string().min(1).max(200),
  sha256Hex: z.string().refine(isValidSha256Hex),
  tick: SafeNonNegativeIntSchema,
  seed: z.number().int().safe(),
  sceneId: z.string().min(1).max(120),
}).strict();
export type UiCraftFrame = z.infer<typeof UiCraftFrameSchema>;

export const UiCraftViewportReportSchema = z.object({
  viewportId: ViewportIdSchema,
  phase: z.string().min(1).max(40),
  status: UiCraftViewportStatusSchema,
  findings: z.array(UiCraftFindingSchema).max(16),
  frames: z.array(UiCraftFrameSchema).max(6).optional(),
  measurements: z.array(UiCraftMeasurementSchema).max(8).optional(),
}).strict();
export type UiCraftViewportReport = z.infer<typeof UiCraftViewportReportSchema>;

export const UiCraftReportSchema = z.object({
  policyVersion: z.enum(["ui-craft-v1", "ui-craft-v2"]),
  profile: UiCraftProfileSchema,
  status: UiCraftViewportStatusSchema,
  verdict: z.enum(["pass", "fix_first", "advisory"]),
  artifactDigestHex: z.string().refine(isValidSha256Hex).optional(),
  noticeZh: z.enum(["游戏界面待调整", "游戏界面未核验"]).optional(),
  viewports: z.array(UiCraftViewportReportSchema).max(6),
  findings: z.array(UiCraftFindingSchema).max(24),
}).strict();
export type UiCraftReport = z.infer<typeof UiCraftReportSchema>;

export interface ResolveCanonicalUiCraftOptions {
  expectedArtifactDigestHex?: string | undefined;
  /** When true, ignore reports that omit an explicit matching artifactDigestHex. */
  requireExplicitDigest?: boolean | undefined;
}

/**
 * Reads UI Craft from either persisted slot. Returns null for conflicting copies
 * and undefined when there is no report for the expected artifact.
 */
export function resolveCanonicalUiCraftReport(
  evidence:
    | {
        artifactDigestHex?: string | undefined;
        uiCraft?: UiCraftReport | undefined;
        visualAssessment?:
          | {
              artifactDigestHex?: string | undefined;
              uiCraft?: UiCraftReport | undefined;
            }
          | undefined;
      }
    | undefined,
  options?: ResolveCanonicalUiCraftOptions,
): UiCraftReport | null | undefined {
  if (!evidence) return undefined;
  const expectedDigest = options?.expectedArtifactDigestHex ?? evidence.artifactDigestHex;
  if (evidence.artifactDigestHex && evidence.artifactDigestHex !== expectedDigest) return undefined;
  const va = evidence.visualAssessment;
  const nested = va?.uiCraft;
  const topLevel = evidence.uiCraft;
  if (nested && topLevel && nested !== topLevel) {
    // Schema key order and JSON serialization normalize optional undefined fields in memory.
    const nestedResult = UiCraftReportSchema.safeParse(nested);
    const topLevelResult = UiCraftReportSchema.safeParse(topLevel);
    if (
      !nestedResult.success || !topLevelResult.success ||
      JSON.stringify(nestedResult.data) !== JSON.stringify(topLevelResult.data)
    ) {
      return null;
    }
  }
  const requireExplicit = options?.requireExplicitDigest === true;
  const reportMatchesDigest = (report: UiCraftReport | undefined): report is UiCraftReport => {
    if (!report) return false;
    if (report.artifactDigestHex === undefined) return !requireExplicit;
    return !expectedDigest || report.artifactDigestHex === expectedDigest;
  };
  const vaDigestOk = !expectedDigest || !va?.artifactDigestHex || va.artifactDigestHex === expectedDigest;
  if (vaDigestOk && reportMatchesDigest(nested)) {
    return nested;
  }
  if (reportMatchesDigest(topLevel)) {
    return topLevel;
  }
  return undefined;
}

/** Collects deduplicated findings from both top-level `uiCraft.findings` and per-viewport `findings`. */
export function collectUiCraftFindings(report: UiCraftReport | undefined): UiCraftFinding[] {
  if (!report) return [];
  const out: UiCraftFinding[] = [];
  const seen = new Set<string>();
  const pushUnique = (finding: UiCraftFinding) => {
    const key = [
      finding.viewportId,
      finding.phase,
      finding.code,
      finding.severity,
      finding.confidence,
      finding.target,
      finding.tick ?? "",
      finding.screenshotRef ?? "",
      finding.screenshotSha256Hex ?? "",
      finding.message,
    ].join("\u0000");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(finding);
  };
  for (const finding of report.findings) pushUnique(finding);
  for (const vp of report.viewports) {
    for (const finding of vp.findings) pushUnique(finding);
  }
  return out;
}

/** Verifies distinct measured menu and playing frames (and ui-craft-v2 measurements when required) for each viewport, bound to the expected seed and scene. */
export function hasCompleteFightingUiCraftFrames(
  uiCraft: UiCraftReport | undefined,
  requiredViewportIds: readonly ViewportId[],
  expected: {
    seed: number;
    startSceneId: string;
    requireV2Measurements?: boolean;
    profile?: Partial<Pick<PlaytestProfile, "viewports" | "fighterUiEvidence">>;
  },
): boolean {
  if (!uiCraft || requiredViewportIds.length === 0) return false;
  const requireV2 = expected.requireV2Measurements === true;
  if (requireV2 && uiCraft.policyVersion !== UI_CRAFT_REPORT_VERSION) return false;
  const checkMeasurements = requireV2 || uiCraft.policyVersion === UI_CRAFT_REPORT_VERSION;
  const framePaths = new Set<string>();
  const frameMatchesRun = (frame: UiCraftFrame) =>
    frame.seed === expected.seed && frame.sceneId === expected.startSceneId;
  return requiredViewportIds.every((id) => {
    const menus = uiCraft.viewports.filter(
      (report) => report.viewportId === id && report.phase === "menu",
    );
    const playingReports = uiCraft.viewports.filter(
      (report) => report.viewportId === id && report.phase === "playing",
    );
    const title = menus[0];
    const playing = playingReports[0];
    if (menus.length !== 1 || playingReports.length !== 1 ||
        title?.status !== "measured" || playing?.status !== "measured") return false;

    const menuFrames = title.frames ?? [];
    const playingFrames = playing.frames ?? [];
    const menu = menuFrames.find((frame) => frame.role === "title");
    const world = menuFrames.find((frame) => frame.role === "title-world");
    const before = playingFrames.find((frame) => frame.role === "before-hit");
    const noTimer = playingFrames.find((frame) => frame.role === "before-hit-no-timer");
    const noHint = playingFrames.find((frame) => frame.role === "before-hit-no-hint");
    const hold = playingFrames.find((frame) => frame.role === "hold");
    const settled = playingFrames.find((frame) => frame.role === "settled");
    if (
      !menu || !world || !before || !hold || !settled ||
      menu.tick !== world.tick || before.tick >= hold.tick || hold.tick >= settled.tick
    ) return false;
    if (menuFrames.length !== 2 || playingFrames.length !== 3 + Number(!!noTimer) + Number(!!noHint)) return false;
    if (noHint && (id === "desktop" || noHint.tick !== before.tick)) return false;
    if (noTimer && (id !== "desktop" || noTimer.tick !== before.tick || noTimer.sha256Hex === before.sha256Hex)) return false;
    if (checkMeasurements && (before.tick !== menu.tick || (id === "desktop" && !noTimer))) return false;
    const allFrames = [...menuFrames, ...playingFrames];
    const uniqueFramesOk = allFrames.every((frame) => {
      if (!frameMatchesRun(frame) || framePaths.has(frame.path)) return false;
      framePaths.add(frame.path);
      return true;
    });
    if (!uniqueFramesOk) return false;
    if (!checkMeasurements) return true;
    const measurements = playing.measurements ?? [];
    const requiredIds = requiredFightingUiCraftMeasurementsForViewport(id);
    return requiredIds.every((reqId) => {
      const matches = measurements.filter((m) => m.id === reqId);
      if (matches.length !== 1) return false;
      const m = matches[0]!;
      if (m.status !== "pass") return false;
      if (m.tick !== before.tick || m.screenshotRef !== before.path || m.screenshotSha256Hex !== before.sha256Hex) {
        return false;
      }
      if (reqId === "desktop_round_timer_center") {
        const viewportWidth = expected.profile?.viewports?.find((viewport) => viewport.id === id)?.width;
        const contentWidth = m.contentWidthCss;
        if (contentWidth === undefined || contentWidth < 32 ||
            (viewportWidth !== undefined && contentWidth > viewportWidth)) return false;
        const tolerance = Number(desktopRoundTimerToleranceCss(contentWidth).toFixed(2));
        return m.threshold === tolerance && m.measuredValue !== undefined &&
          m.measuredValue >= 0 && m.measuredValue <= tolerance;
      }
      if (reqId === "mobile_portrait_fighter_height") {
        const fighters = expected.profile?.fighterUiEvidence?.fighterIds;
        return Boolean(m.actorId && (!fighters || fighters.includes(m.actorId))) &&
          m.threshold === MIN_PORTRAIT_FIGHTER_HEIGHT_RATIO && m.measuredValue !== undefined &&
          m.measuredValue >= MIN_PORTRAIT_FIGHTER_HEIGHT_RATIO && m.measuredValue <= 1;
      }
      return m.measuredValue === 0 && m.threshold === 0;
    });
  });
}

export const UiAuditDimensionStatusSchema = z.enum(["passed", "failed", "unverified"]);
export type UiAuditDimensionStatus = z.infer<typeof UiAuditDimensionStatusSchema>;

export const UiLayoutAuditDimensionsSchema = z.object({
  geometryAndClipping: UiAuditDimensionStatusSchema,
  hitOcclusion: UiAuditDimensionStatusSchema,
  touchErgonomics: UiAuditDimensionStatusSchema,
  safeArea: UiAuditDimensionStatusSchema,
  canvasCredibility: UiAuditDimensionStatusSchema,
  contractDeclaration: UiAuditDimensionStatusSchema,
});
export type UiLayoutAuditDimensions = z.infer<typeof UiLayoutAuditDimensionsSchema>;

const CssRectTupleSchema = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite().nonnegative(),
  z.number().finite().nonnegative(),
]);

export const UiLayoutAuditIssueSchema = z.object({
  code: UiAuditIssueCodeSchema,
  severity: z.enum(["blocking", "warning"]),
  confidence: z.enum(["confirmed", "probable"]),
  viewport: ViewportIdSchema,
  phase: z.string().min(1).max(40),
  tick: SafeNonNegativeIntSchema.optional(),
  artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
  target: z.string().min(1).max(64),
  rectCss: CssRectTupleSchema,
  blocker: z.string().min(1).max(64).optional(),
  safeRectCss: CssRectTupleSchema,
  screenshotRef: z.string().min(1).max(200).optional(),
  hint: z.string().min(1).max(260),
  recurrence: z.number().int().min(1).max(1000).optional(),
});
export type UiLayoutAuditIssue = z.infer<typeof UiLayoutAuditIssueSchema>;

const UiLayoutViewportEvidenceSchema = z.object({
  viewportId: ViewportIdSchema,
  tick: SafeNonNegativeIntSchema.optional(),
  phase: z.string().min(1).max(40).optional(),
  safeRectCss: CssRectTupleSchema.optional(),
  safeAreaSource: z.enum(["env", "injected", "zero-emulated"]).optional(),
  screenshotRef: z.string().min(1).max(200).optional(),
  dimensions: UiLayoutAuditDimensionsSchema,
});

export const QualityCheckResultSchema = z.object({
  id: z.enum([
    "visual_non_graybox_variance",
    "visual_craft_pipeline",
    "visual_scene_craft_audit",
    "runtime_backend_verified",
    "actor_animation_and_contact",
    "surface_feedback_and_trails",
    "audio_responsiveness",
    "tuning_slider_sensitivity",
  ]),
  name: z.string().min(1),
  passed: z.boolean(),
  required: z.boolean(),
  score: z.number().min(0).max(1),
  detail: z.string().min(1),
});
export type QualityCheckResult = z.infer<typeof QualityCheckResultSchema>;

export const QualityAssessmentSchema = z.object({
  schemaVersion: z.literal(1),
  artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
  suiteVersion: z.string().min(1),
  archetypeId: z.string().min(1),
  renderBackend: z.string().min(1),
  tier: QualityTierSchema,
  score0to10: z.number().min(0).max(10),
  checks: z.array(QualityCheckResultSchema).min(1),
  rejectionReasons: z.array(z.string()),
  uiLayoutFixHints: z.array(UiLayoutAuditIssueSchema).max(5).optional(),
  uiLayoutRepairGuidance: z.string().max(400).optional(),
  createdAt: z.string().datetime(),
}).superRefine((a, ctx) => {
  if (a.tier === "deliverable" && (a.score0to10 < 8 || a.rejectionReasons.length || !a.checks.some(c => c.required) ||
      a.checks.some(c => c.required && !c.passed))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Deliverable requires all applicable quality checks to pass" });
  }
});
export type QualityAssessment = z.infer<typeof QualityAssessmentSchema>;

export const VISUAL_CRAFT_POLICY = Object.freeze({
  rubricVersion: "visual-craft-v1",
  sceneAuditRubricVersion: "visual-craft-v2",
  acceptedRubricVersions: Object.freeze(["visual-craft-v1", "visual-craft-v2"] as const),
  minimumScore: 75,
  maxForegroundBoxRatio: SCENE_AUDIT_THRESHOLDS.maxForegroundBoxRatio,
});

export function requiresVisualCraft(profile: Pick<PlaytestProfile, "lookPreset">): boolean {
  return (
    profile.lookPreset === "stylized-cel" ||
    profile.lookPreset === "pixel-diorama-3d" ||
    profile.lookPreset === "unbound-neon" ||
    profile.lookPreset === "standard-pbr"
  );
}

const VisualCraftTelemetrySchema = z.object({
  lookPreset: z.string().optional(),
  postProcessActive: z.boolean().optional(),
  iblLoaded: z.boolean().optional(),
  heroAssetKind: z.string().optional(),
  foregroundBoxCityRatio: z.number().finite().optional(),
  renderCapabilityTier: z.string().optional(),
  degraded: z.boolean().optional(),
}).strict();
export type VisualCraftTelemetry = z.infer<typeof VisualCraftTelemetrySchema>;

// Mobile and balanced tiers still run the authored post-processing pipeline.
const CRAFT_RENDER_TIERS = new Set(["high-desktop", "balanced-laptop", "mobile-portrait", "mobile-landscape"]);
const CRAFT_HERO_KINDS = new Set(["glb", "kitbash", "procedural-hero"]);

export function checkVisualCraftTelemetry(
  expectedPreset: string, telemetry: VisualCraftTelemetry,
  geometry?: Pick<SceneAuditViewportReport, "focalGeometry" | "foregroundBoxScreenCoverage">,
) {
  const missing: string[] = [];
  const violations: string[] = [];
  function check(key: keyof VisualCraftTelemetry, passes: boolean, value = telemetry[key]) {
    if (value === undefined || value === "") missing.push(key);
    else if (!passes) violations.push(key + "=" + value);
  }
  check("lookPreset", telemetry.lookPreset === expectedPreset);
  check("postProcessActive", telemetry.postProcessActive === true);
  check("iblLoaded", telemetry.iblLoaded === true);
  if (geometry?.focalGeometry === "plain-box") violations.push("heroAssetKind=primitive-box (rendered focal geometry)");
  else if (geometry?.focalGeometry === "missing") violations.push("Missing rendered focal object");
  else if (geometry?.focalGeometry !== "detailed" || telemetry.heroAssetKind !== undefined) {
    check("heroAssetKind", CRAFT_HERO_KINDS.has(telemetry.heroAssetKind ?? ""));
  }
  const claimedRatio = telemetry.foregroundBoxCityRatio;
  const measuredRatio = geometry?.foregroundBoxScreenCoverage;
  const ratio = measuredRatio === undefined || (claimedRatio !== undefined && claimedRatio < 0)
    ? claimedRatio
    : Math.max(claimedRatio ?? 0, measuredRatio);
  check("foregroundBoxCityRatio", ratio !== undefined && ratio >= 0 && ratio <= VISUAL_CRAFT_POLICY.maxForegroundBoxRatio, ratio);
  check("renderCapabilityTier", CRAFT_RENDER_TIERS.has(telemetry.renderCapabilityTier ?? ""));
  if (telemetry.degraded) violations.push("degraded=true");
  return { missing, violations, foregroundBoxRatio: ratio };
}

export const VisualAssessmentVerdictSchema = z.enum(["ship", "fix_first", "needs_polish", "rejected"]);
export type VisualAssessmentVerdict = z.infer<typeof VisualAssessmentVerdictSchema>;

export const VisualAssessmentSubscoresSchema = z
  .object({
    heroSilhouette: z.number().min(0).max(100),
    worldComposition: z.number().min(0).max(100),
    lightingMaterials: z.number().min(0).max(100),
    artCohesion: z.number().min(0).max(100),
    motionEffects: z.number().min(0).max(100),
    gameplayReadability: z.number().min(0).max(100),
  })
  .strict();
export type VisualAssessmentSubscores = z.infer<typeof VisualAssessmentSubscoresSchema>;

const VisualFrameEvidenceSchema = z.object({
  path: z.string().refine(value => {
    try { return assertSafeRelativePosixPath(value) === value && /\.png$/i.test(value); }
    catch { return false; }
  }, "Expected a relative PNG evidence path"),
  sha256Hex: z.string().refine(isValidSha256Hex),
  tick: SafeNonNegativeIntSchema,
}).strict();

export const VisualViewportEvidenceSchema = z.object({
  viewportId: ViewportIdSchema,
  telemetry: VisualCraftTelemetrySchema,
  playing: VisualFrameEvidenceSchema.optional(),
  action: VisualFrameEvidenceSchema.optional(),
  sceneAudit: SceneAuditViewportReportSchema.optional(),
}).strict();
export type VisualViewportEvidence = z.infer<typeof VisualViewportEvidenceSchema>;

export const VisualAssessmentSchema = z
  .object({
    schemaVersion: z.literal(1),
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    rubricVersion: z.string().min(1),
    score0to100: z.number().min(0).max(100),
    threshold0to100: z.number().min(0).max(100).default(VISUAL_CRAFT_POLICY.minimumScore),
    verdict: VisualAssessmentVerdictSchema,
    subscores: VisualAssessmentSubscoresSchema,
    blockingIssues: z.array(z.string()),
    viewportEvidence: z.array(VisualViewportEvidenceSchema).max(3).optional(),
    sceneAudit: SceneAuditSummarySchema.optional(),
    uiCraft: UiCraftReportSchema.optional(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type VisualAssessment = z.infer<typeof VisualAssessmentSchema>;

export const RenderModeSchema = z.enum(["hardware", "software", "unknown"]);
export type RenderMode = z.infer<typeof RenderModeSchema>;

export const GameplayModeSchema = z.enum([
  "action",
  "sandbox-pointer",
  "generic-interactive",
]);
export type GameplayMode = z.infer<typeof GameplayModeSchema>;

export const SimulationSeedsSchema = z.array(z.number().int().refine(Number.isSafeInteger, "Seed must be a safe integer"))
  .min(1)
  .max(10)
  .refine(seeds => new Set(seeds).size === seeds.length, "Simulation seeds must be unique");

export const SimulationStrategySchema = z.enum(["reference", "weak", "idle"]);
export type SimulationStrategy = z.infer<typeof SimulationStrategySchema>;

export const SimulationScenarioSchema = z.object({
  seeds: SimulationSeedsSchema.optional(),
  sceneId: z.string().trim().min(1).max(128).optional(),
  durationMsPerSeed: z.number().int().min(200).max(15_000).optional(),
  strategies: z
    .array(SimulationStrategySchema)
    .min(1)
    .max(3)
    .refine((list) => new Set(list).size === list.length, "Simulation strategies must be unique")
    .optional(),
}).strict();
export type SimulationScenario = z.infer<typeof SimulationScenarioSchema>;

export interface StrategySimulationResult {
  strategy: SimulationStrategy;
  finalTick: number;
  finalPhase: string;
  score: number | null;
  numericMetrics: Record<string, number>;
  firstFeedbackTick: number | null;
  inputDiverged: boolean;
  scenarioErrors: string[];
  durationMs: number;
}

export interface SimulationBalanceDiagnostics {
  firstFeedbackTick: number | null;
  idleDegradedOrFailed: boolean;
  referenceOutperformsIdle: boolean;
  weakBelowReference?: boolean | undefined;
  weakOutperformsIdle?: boolean | undefined;
  strategiesEvaluated: SimulationStrategy[];
}

export interface SeedSimulationResult {
  seed: number;
  sceneId: string;
  bootOk: boolean;
  startOk: boolean;
  hookDetected: boolean;
  scenarioErrors: string[];
  inputDiverged: boolean;
  divergenceReason?: string;
  finalTick: number;
  finalPhase: string;
  idleFinalTick: number;
  idleFinalPhase: string;
  numericMetrics: Record<string, number>;
  score: number | null;
  pageErrors: string[];
  consoleErrors: string[];
  durationMs: number;
  firstFeedbackTick?: number | null | undefined;
  idleDegradedOrFailed?: boolean | undefined;
  referenceOutperformsIdle?: boolean | undefined;
  strategies?: Partial<Record<SimulationStrategy, StrategySimulationResult>> | undefined;
}

export interface MultiSeedSimulationReport {
  ok: boolean;
  seedsRun: number;
  bootPassRate: number;
  startPassRate: number;
  inputDivergenceRate: number;
  meanScore: number | null;
  minScore: number | null;
  maxScore: number | null;
  meanTicks: number;
  perSeed: SeedSimulationResult[];
  summary: string;
  durationMs: number;
  firstFeedbackTick?: number | null | undefined;
  idleDegradedOrFailed?: boolean | undefined;
  referenceOutperformsIdle?: boolean | undefined;
  balance?: SimulationBalanceDiagnostics | undefined;
}

const FrameCadenceStatsSchema = z.object({
  intervals: z.number().int().min(10),
  measuredMs: z.number().finite().positive(),
  medianFrameIntervalMs: z.number().finite().positive(),
  p95FrameIntervalMs: z.number().finite().positive(),
  worstFrameIntervalMs: z.number().finite().positive().optional(),
  over33ms: z.number().int().nonnegative(),
  over50ms: z.number().int().nonnegative().optional(),
});

export const RuntimeEnvironmentInfoSchema = z.object({
  browserName: z.string().min(1),
  browserVersion: z.string().min(1),
  gpuBackend: z.string().min(1),
  gpuVendor: z.string().optional(),
  gpuRenderer: z.string().optional(),
  renderMode: RenderModeSchema,
  gameplayCanvasBackend: z.enum(["webgl2", "webgpu", "webgl", "canvas2d"]).optional(),
  gameplayCanvasSize: z.object({
    widthPx: z.number().int().positive(),
    heightPx: z.number().int().positive(),
    cssWidth: z.number().finite().positive(),
    cssHeight: z.number().finite().positive(),
  }).optional(),
  webgl2Available: z.boolean(),
  viewportId: ViewportIdSchema,
  viewportWidth: z.number().int().positive(),
  viewportHeight: z.number().int().positive(),
  frameCadence: FrameCadenceStatsSchema.extend({ mode: z.literal("idle-playing-raf") }).optional(),
  actionFrameCadence: FrameCadenceStatsSchema.extend({ mode: z.literal("representative-action-raf") }).optional(),
});
export type RuntimeEnvironmentInfo = z.infer<typeof RuntimeEnvironmentInfoSchema>;

export const InputTraceStepSchema = z.discriminatedUnion("action", [
  z.object({
    tick: SafeNonNegativeIntSchema, action: z.literal("pointer_drag"),
    xRatio: z.number().min(0).max(1), yRatio: z.number().min(0).max(1),
    toXRatio: z.number().min(0).max(1), toYRatio: z.number().min(0).max(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("key_down"),
    key: z.string().min(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("key_up"),
    key: z.string().min(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("click_selector"),
    selector: z.string().min(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("pointer_tap"),
    xRatio: z.number().finite().min(0).max(1),
    yRatio: z.number().finite().min(0).max(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("wait_ms"),
    durationMs: SafeNonNegativeIntSchema,
  }),
]);
export type InputTraceStep = z.infer<typeof InputTraceStepSchema>;

export const AssertionResultSchema = z.object({
  id: z.string().min(1),
  viewportId: ViewportIdSchema,
  name: z.string().min(1),
  mandatory: z.boolean(),
  passed: z.boolean(),
  message: z.string().optional(),
  screenshotPath: z.string().optional(),
  screenshotSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
  tick: SafeNonNegativeIntSchema.optional(),
});
export type AssertionResult = z.infer<typeof AssertionResultSchema>;

export const TerminalOutcomeRunEvidenceSchema = z.object({
  viewportId: ViewportIdSchema,
  outcome: TerminalOutcomeKindSchema,
  seed: z.number().int().refine(Number.isSafeInteger),
  sceneId: z.string().min(1),
  setupHookUsed: z.string().min(1).max(80).optional(),
  baselineTick: SafeNonNegativeIntSchema,
  idleComparedTicks: SafeNonNegativeIntSchema.optional(),
  transitionTick: SafeNonNegativeIntSchema,
  reachedPhase: TerminalOutcomeKindSchema,
  visibleOutcomeDialogCount: SafeNonNegativeIntSchema,
  outcomeOwner: z.enum(["shell", "custom", "unknown"]).optional(),
  outcomeRestartClickable: z.boolean(),
  restartedCleanly: z.boolean(),
  postRestartSeed: z.number().int().refine(Number.isSafeInteger).optional(),
  postRestartTickAfterReset: SafeNonNegativeIntSchema.optional(),
  postRestartAdvancedTick: SafeNonNegativeIntSchema.optional(),
  beforeScreenshotPath: z.string().min(1).max(200).optional(),
  beforeScreenshotSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
  outcomeScreenshotPath: z.string().min(1).max(200).optional(),
  outcomeScreenshotSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
  postRestartScreenshotPath: z.string().min(1).max(200).optional(),
  postRestartScreenshotSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
  consoleErrorCount: SafeNonNegativeIntSchema,
  pageErrorCount: SafeNonNegativeIntSchema,
  observableDetail: z.string().max(320).optional(),
  passed: z.boolean(),
  failureReason: z.string().max(400).optional(),
}).strict();
export type TerminalOutcomeRunEvidence = z.infer<typeof TerminalOutcomeRunEvidenceSchema>;

export const WheelRotationEvidenceSchema = z.object({
  viewportId: ViewportIdSchema,
  wheelCount: SafeNonNegativeIntSchema,
  detectedRoles: z.array(z.enum(["fl", "fr", "rl", "rr"])).max(4),
  usedFallbackOrAccentOnly: z.boolean(),
  straightDisplacementMeters: z.number().finite().nonnegative(),
  spinAngleDeltasRad: z.object({
    fl: z.number().finite().nonnegative(),
    fr: z.number().finite().nonnegative(),
    rl: z.number().finite().nonnegative(),
    rr: z.number().finite().nonnegative(),
  }).strict().optional(),
  frontSteerDeflectionRad: z.number().finite().nonnegative().optional(),
  rearSteerDeflectionRad: z.number().finite().nonnegative().optional(),
  caliperMaxSpinDeltaRad: z.number().finite().nonnegative().optional(),
  caliperSteerFollowsFront: z.boolean().optional(),
  passed: z.boolean(),
  failureReason: z.string().max(400).optional(),
}).strict();
export type WheelRotationEvidence = z.infer<typeof WheelRotationEvidenceSchema>;

export const PlaytestEvidenceSchema = z
  .object({
    evidenceId: z.string().min(1),
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    testSuiteVersion: z.string().min(1),
    seed: z.number().int().refine(Number.isSafeInteger),
    startSceneId: z.string().min(1),
    gameplayMode: GameplayModeSchema.optional(),
    hookDetected: z.boolean(),
    smokePromotionAuthorized: z.boolean().default(false),
    verificationLevel: VerificationLevelSchema,
    verificationTrack: ResolvedVerificationTrackSchema.optional(),
    needsFullShipCheck: z.boolean().optional(),
    promotable: z.boolean(),
    environments: z.array(RuntimeEnvironmentInfoSchema).min(1),
    assertions: z.array(AssertionResultSchema),
    contactSheetPaths: z.array(z.string()),
    tracePath: z.string().optional(),
    consoleErrors: z.array(z.string()),
    waivedConsoleErrors: z.array(z.string()).default([]),
    pageErrors: z.array(z.string()),
    durationMs: SafeNonNegativeIntSchema,
    qualityAssessment: QualityAssessmentSchema.optional(),
    visualAssessment: VisualAssessmentSchema.optional(),
    sceneAudit: SceneAuditSummarySchema.optional(),
    uiLayoutAudit: z.array(UiLayoutViewportEvidenceSchema).min(1).max(3).optional(),
    uiCraft: UiCraftReportSchema.optional(),
    mobileControlProfile: MobileControlProfileSchema.optional(),
    gestureProbeEvidence: z.array(MobileGestureProbeEvidenceSchema).max(24).optional(),
    /** The authored intent and replay instructions. Actual outcomes are recorded per viewport in assertions. */
    experienceProbe: ExperienceProbeSchema.optional(),
    /** Locked regression probes replayed per viewport to catch regressions across turns. */
    regressionProbes: z.array(ExperienceProbeSchema).max(MAX_REGRESSION_PROBES).optional(),
    /** Terminal playtest contract executed for this evidence bundle. */
    terminalPlaytest: TerminalPlaytestSchema.optional(),
    /** Real-runtime terminal reachability, single-dialog, and restart evidence per viewport x outcome. */
    terminalEvidence: z.array(TerminalOutcomeRunEvidenceSchema).max(12).optional(),
    /** Real scene-graph 4-wheel spin, front steer, and stationary caliper evidence. */
    wheelRotationEvidence: z.array(WheelRotationEvidenceSchema).max(6).optional(),
    createdAt: z.string().datetime(),
  })
  .superRefine((ev, ctx) => {
    if (ev.qualityAssessment && (ev.qualityAssessment.artifactDigestHex !== ev.artifactDigestHex ||
        ev.qualityAssessment.suiteVersion !== ev.testSuiteVersion)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Quality assessment does not match the artifact and suite" });
    }
    if (ev.visualAssessment && ev.visualAssessment.artifactDigestHex !== ev.artifactDigestHex) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Visual assessment artifactDigestHex does not match evidence" });
    }
    const seenAssertions = new Set<string>();
    const seenViewports = new Set<string>();

    for (const env of ev.environments) {
      if (seenViewports.has(env.viewportId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate viewport in environments[]: ${env.viewportId}`,
        });
      }
      seenViewports.add(env.viewportId);
    }

    const uiViewports = new Set<ViewportId>();
    for (const audit of ev.uiLayoutAudit ?? []) {
      if (!seenViewports.has(audit.viewportId) || uiViewports.has(audit.viewportId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid UI audit viewport: ${audit.viewportId}` });
      }
      uiViewports.add(audit.viewportId);
      if (ev.promotable && Object.values(audit.dimensions).includes("failed")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Promotable evidence has a failed UI audit in ${audit.viewportId}` });
      }
    }
    for (const hint of ev.qualityAssessment?.uiLayoutFixHints ?? []) {
      if (!seenViewports.has(hint.viewport) || (hint.artifactDigestHex && hint.artifactDigestHex !== ev.artifactDigestHex.toLowerCase())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "UI layout hint does not match the evidence viewport and artifact" });
      }
    }

    for (const a of ev.assertions) {
      const key = `${a.viewportId}:${a.id}`;
      if (seenAssertions.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate assertion key in evidence: ${key}`,
        });
      }
      seenAssertions.add(key);
    }

    if (ev.promotable) {
      if (ev.verificationLevel === "failed") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true when verificationLevel is 'failed'",
        });
      }
      if (ev.verificationLevel === "boot_smoke_only" && !ev.smokePromotionAuthorized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "boot_smoke_only cannot be promotable without explicit smokePromotionAuthorized",
        });
      }
      if (ev.verificationLevel === "gameplay_verified" && !ev.hookDetected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "gameplay_verified requires hookDetected=true",
        });
      }
      if (ev.assertions.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true with empty assertions[]",
        });
      }
      if (ev.assertions.some((a) => a.mandatory && !a.passed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true when any mandatory assertion failed",
        });
      }
      if (ev.pageErrors.length > 0 || ev.consoleErrors.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true with pageErrors or unwaived consoleErrors",
        });
      }
      if (ev.terminalEvidence?.some((t) => !t.passed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true when any terminalEvidence run failed",
        });
      }
      if (ev.wheelRotationEvidence?.some((w) => !w.passed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true when any wheelRotationEvidence run failed",
        });
      }
    }
  });
export type PlaytestEvidence = z.infer<typeof PlaytestEvidenceSchema>;

export interface PromotionGateDecision {
  promotable: boolean;
  reasons: string[];
}

export function playtestProfileRequiresFullGate(profile: PlaytestProfile): boolean {
  return profile.uiCraftProfile === "fighting-ui-v1" ||
    profile.terminalPlaytest?.kind === "finite" || profile.requiresFourWheelRotation === true;
}

/**
 * Resolves the authoritative viewport used for fast-track (`fast_tweak`) smoke verification:
 * 1. Explicit `profile.smokeViewportId` if present in `profile.viewports`
 * 2. The `"mobile"` viewport when `findStudioTemplate(profile.skeletonId)?.aspect === "9:16"`
 * 3. Fallback to `profile.viewports[0]`
 */
export function resolveFastSmokeViewport(profile: PlaytestProfile): ViewportPreset {
  if (!profile.viewports.length) {
    throw new Error("PlaytestProfile has no viewports configured");
  }
  if (profile.smokeViewportId) {
    const explicit = profile.viewports.find((vp) => vp.id === profile.smokeViewportId);
    if (explicit) return explicit;
  }
  if (findStudioTemplate(profile.skeletonId)?.aspect === "9:16") {
    const mobile = profile.viewports.find((vp) => vp.id === "mobile");
    if (mobile) return mobile;
  }
  return profile.viewports[0]!;
}

/** Shell frame/render error codes that can NEVER be waived by any PlaytestProfile. */
export const UNWAIVABLE_SHELL_ERROR_CODES = Object.freeze([
  "PM_SHELL_FRAME_ERROR",
  "PM_SHELL_RENDER_ERROR",
] as const);

/**
 * Evaluates whether a console error message matches any trusted waiver pattern
 * from `PlaytestProfile.waivedConsolePatterns` (strict non-empty literal substring match).
 * Shell frame/render error codes are strictly unwaivable.
 */
export function isConsoleErrorWaived(
  message: string,
  patterns?: readonly string[],
): boolean {
  if (UNWAIVABLE_SHELL_ERROR_CODES.some((code) => message.includes(code))) {
    return false;
  }
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((pat) => pat.length > 0 && message.includes(pat));
}

/**
 * Authoritative promotion gate evaluated against the trusted EngineAdapter PlaytestProfile
 * and mandatory candidate binding (`artifactDigestHex`, `testSuiteVersion`, `seed`, `startSceneId`).
 */
export function evaluatePromotionGate(
  evidence: PlaytestEvidence,
  profile: PlaytestProfile,
  expected: {
    artifactDigestHex: string;
    testSuiteVersion: string;
    seed: number;
    startSceneId: string;
    gameplayMode?: GameplayMode;
    allowFastTrackSmoke?: boolean;
  },
): PromotionGateDecision {
  const reasons: string[] = [];

  if (!expected.testSuiteVersion.trim()) {
    reasons.push("Expected testSuiteVersion must be non-empty");
  }
  if (!expected.startSceneId.trim()) {
    reasons.push("Expected startSceneId must be non-empty");
  }

  const parsed = PlaytestEvidenceSchema.safeParse(evidence);
  if (!parsed.success) {
    return {
      promotable: false,
      reasons: parsed.error.issues.map((i) => `Invalid evidence schema: ${i.message}`),
    };
  }
  const ev = parsed.data;

  if (ev.artifactDigestHex !== expected.artifactDigestHex) {
    reasons.push(
      `Artifact digest mismatch: evidence=${ev.artifactDigestHex}, expected=${expected.artifactDigestHex}`,
    );
  }
  if (ev.testSuiteVersion !== expected.testSuiteVersion) {
    reasons.push(
      `Test suite version mismatch: evidence=${ev.testSuiteVersion}, expected=${expected.testSuiteVersion}`,
    );
  }
  if (ev.seed !== expected.seed) {
    reasons.push(`Seed mismatch: evidence=${ev.seed}, expected=${expected.seed}`);
  }
  if (ev.startSceneId !== expected.startSceneId) {
    reasons.push(
      `Start scene mismatch: evidence=${ev.startSceneId}, expected=${expected.startSceneId}`,
    );
  }
  if (
    profile.gameplayMode !== undefined &&
    expected.gameplayMode !== undefined &&
    profile.gameplayMode !== expected.gameplayMode
  ) {
    reasons.push(
      `Expected gameplayMode (${expected.gameplayMode}) conflicts with PlaytestProfile (${profile.gameplayMode})`,
    );
  }
  const expectedGameplayMode = profile.gameplayMode ?? expected.gameplayMode;
  if (ev.gameplayMode === undefined) {
    if (expectedGameplayMode !== undefined) reasons.push("Evidence does not identify the gameplay mode executed");
  } else if (ev.gameplayMode !== (expectedGameplayMode ?? "action")) {
    reasons.push(
      `Gameplay mode mismatch: evidence=${ev.gameplayMode}, expected=${expectedGameplayMode ?? "action"}`,
    );
  }

  if (ev.pageErrors.length > 0) {
    reasons.push(`Uncaught pageErrors (${ev.pageErrors.length})`);
  }
  if (ev.consoleErrors.length > 0) {
    reasons.push(`Unwaived consoleErrors (${ev.consoleErrors.length})`);
  }
  for (const waived of ev.waivedConsoleErrors) {
    if (!isConsoleErrorWaived(waived, profile.waivedConsolePatterns)) {
      reasons.push(`Console error waiver not authorized by PlaytestProfile: ${waived.slice(0, 120)}`);
    }
  }

  const strictUiCraftProfile = profile.uiCraftProfile === "fighting-ui-v1";
  const strictFiniteTerminalProfile = profile.terminalPlaytest?.kind === "finite" || ev.terminalPlaytest?.kind === "finite";
  const strictWheelRotationProfile = Boolean(profile.requiresFourWheelRotation);
  const strictNoSmokeProfile = playtestProfileRequiresFullGate(profile) || strictFiniteTerminalProfile;
  const fastTrackSmokeAuthorized = Boolean(
    !strictNoSmokeProfile &&
      expected.allowFastTrackSmoke === true &&
      ev.verificationLevel === "boot_smoke_only" &&
      ev.smokePromotionAuthorized === true,
  );

  if (ev.verificationLevel === "failed") {
    reasons.push("Verification level is failed");
  } else if (ev.verificationLevel === "boot_smoke_only") {
    const smokeAllowed = !strictNoSmokeProfile && Boolean(profile.allowSmokePromotion || expected.allowFastTrackSmoke);
    if (!smokeAllowed || !ev.smokePromotionAuthorized) {
      reasons.push(
        strictUiCraftProfile
          ? "boot_smoke_only is forbidden for strict fighting-ui-v1 PlaytestProfile"
          : strictFiniteTerminalProfile
            ? "boot_smoke_only is forbidden for finite terminalPlaytest PlaytestProfile"
            : strictWheelRotationProfile
              ? "boot_smoke_only is forbidden when requiresFourWheelRotation is enabled"
              : "boot_smoke_only is not authorized by PlaytestProfile",
      );
    }
  }

  if (profile.requiresPressMakeHook && !ev.hookDetected) {
    reasons.push("Profile requires window.__PRESSMAKE__ hook, which was not detected");
  }

  const envByViewport = new Map(ev.environments.map((e) => [e.viewportId, e]));
  const assertionByKey = new Map(ev.assertions.map((a) => [`${a.viewportId}:${a.id}`, a]));

  // Older evidence remains readable. New promotions require a listed frame associated
  // with each required viewport and cannot use the same frame to cover two viewports.
  const listedFrames = new Set(ev.contactSheetPaths.filter((frame) => /\.png$/i.test(frame.trim())));
  const frameOwners = new Map<string, Set<string>>();
  for (const assertion of ev.assertions) {
    const frame = assertion.screenshotPath;
    if (!frame || !listedFrames.has(frame)) continue;
    const owners = frameOwners.get(frame) ?? new Set<string>();
    owners.add(assertion.viewportId);
    frameOwners.set(frame, owners);
  }
  if (fastTrackSmokeAuthorized) {
    if (profile.viewports.length === 0) {
      reasons.push("PlaytestProfile has no viewports configured");
    } else {
      const smokeVp = resolveFastSmokeViewport(profile);
      const env = envByViewport.get(smokeVp.id);
      if (!env) {
        reasons.push(`Missing required viewport environment: ${smokeVp.id}`);
      } else {
        if (env.viewportWidth !== smokeVp.width || env.viewportHeight !== smokeVp.height) {
          reasons.push(
            `Viewport "${smokeVp.id}" dimensions mismatch: got ${env.viewportWidth}x${env.viewportHeight}, expected ${smokeVp.width}x${smokeVp.height}`,
          );
        }
        if (profile.requiresWebGL && !env.webgl2Available) {
          reasons.push(`WebGL2 unavailable on required viewport: ${smokeVp.id}`);
        }
        if (profile.requireHardware3D && env.renderMode !== "hardware") {
          reasons.push(`Hardware 3D unavailable on required viewport: ${smokeVp.id}`);
        }
      }

      for (const assertion of ev.assertions) {
        if (assertion.mandatory && !assertion.passed) {
          reasons.push(
            `Failed mandatory assertion "${assertion.id}" on viewport "${assertion.viewportId}"${assertion.message ? `: ${assertion.message}` : ""}`,
          );
        }
      }

      const requiredSmokeIds = ["boot_no_errors", "fast_smoke_render"] as const;
      for (const requiredId of requiredSmokeIds) {
        const result = assertionByKey.get(`${smokeVp.id}:${requiredId}`);
        if (!result) {
          reasons.push(
            `Missing required fast-smoke assertion "${requiredId}" on viewport "${smokeVp.id}"`,
          );
        } else if (!result.passed && !result.mandatory) {
          reasons.push(
            `Failed required fast-smoke assertion "${requiredId}" on viewport "${smokeVp.id}"${result.message ? `: ${result.message}` : ""}`,
          );
        }
      }

      const renderAssertion = assertionByKey.get(`${smokeVp.id}:fast_smoke_render`);
      const hasBoundSmokeFrame = [...frameOwners.values()].some(
        (owners) => owners.size === 1 && owners.has(smokeVp.id),
      );
      const renderFrameBound = Boolean(
        renderAssertion?.screenshotPath &&
          listedFrames.has(renderAssertion.screenshotPath) &&
          frameOwners.get(renderAssertion.screenshotPath)?.size === 1,
      );
      if (listedFrames.size === 0 || !hasBoundSmokeFrame || (renderAssertion && !renderFrameBound)) {
        reasons.push(`Missing contact sheet frame bound to required smoke viewport: ${smokeVp.id}`);
      }
    }
  } else {
  if (profile.experienceProbe) {
    const expectedProbe = ExperienceProbeSchema.safeParse(profile.experienceProbe);
    if (!expectedProbe.success || !ev.experienceProbe || canonicalJson(expectedProbe.data) !== canonicalJson(ev.experienceProbe)) {
      reasons.push("Evidence does not match the representative action in the sealed design");
    }
  }
  const hasProfileRegressionProbes = Boolean(profile.regressionProbes && profile.regressionProbes.length > 0);
  const hasEvidenceRegressionProbes = Boolean(ev.regressionProbes && ev.regressionProbes.length > 0);
  if (hasProfileRegressionProbes) {
    const expectedRegressionProbes = z
      .array(ExperienceProbeSchema)
      .max(MAX_REGRESSION_PROBES)
      .safeParse(profile.regressionProbes);
    if (
      !expectedRegressionProbes.success ||
      !ev.regressionProbes ||
      canonicalJson(expectedRegressionProbes.data) !== canonicalJson(ev.regressionProbes)
    ) {
      reasons.push("Evidence does not match the locked regressionProbes in the sealed design");
    }
  }
  const requiredAssertions = new Set(profile.mandatoryAssertions);
  if (profile.experienceProbe || ev.experienceProbe) requiredAssertions.add("representative_action_replayed");
  if (hasProfileRegressionProbes || hasEvidenceRegressionProbes) {
    requiredAssertions.add("regression_probes_replayed");
  }
  const finiteTerminalRequired = strictFiniteTerminalProfile;
  if (finiteTerminalRequired) requiredAssertions.add("terminal_outcome_reachable");
  if (profile.terminalPlaytest) {
    const expectedTerminal = TerminalPlaytestSchema.safeParse(profile.terminalPlaytest);
    if (!expectedTerminal.success) {
      reasons.push("PlaytestProfile contains an invalid terminalPlaytest contract");
    } else if (expectedTerminal.data.kind === "finite" || finiteTerminalRequired) {
      if (!ev.terminalPlaytest || canonicalJson(expectedTerminal.data) !== canonicalJson(ev.terminalPlaytest)) {
        reasons.push("Evidence does not match the terminalPlaytest contract in the sealed design");
      }
    }
  }
  if (profile.requiresFourWheelRotation) {
    requiredAssertions.add("vehicle_wheel_rotation");
  }
  for (const vp of profile.viewports) {
    if (![...frameOwners.values()].some((owners) => owners.size === 1 && owners.has(vp.id))) {
      reasons.push(`Missing contact sheet frame for required viewport: ${vp.id}`);
    }
    const env = envByViewport.get(vp.id);
    if (!env) {
      reasons.push(`Missing required viewport environment: ${vp.id}`);
      continue;
    }
    if (env.viewportWidth !== vp.width || env.viewportHeight !== vp.height) {
      reasons.push(
        `Viewport "${vp.id}" dimensions mismatch: got ${env.viewportWidth}x${env.viewportHeight}, expected ${vp.width}x${vp.height}`,
      );
    }
    if (profile.requiresWebGL && !env.webgl2Available) {
      reasons.push(`WebGL2 unavailable on required viewport: ${vp.id}`);
    }
    for (const mandatoryId of requiredAssertions) {
      const result = assertionByKey.get(`${vp.id}:${mandatoryId}`);
      if (!result) {
        reasons.push(`Missing mandatory assertion "${mandatoryId}" on viewport "${vp.id}"`);
      } else if (mandatoryId === "representative_action_replayed" && (!result.screenshotPath || !listedFrames.has(result.screenshotPath) || frameOwners.get(result.screenshotPath)?.size !== 1)) {
        reasons.push(`Missing representative action frame on viewport ${vp.id}`);
      } else if (!result.passed) {
        reasons.push(
          `Failed mandatory assertion "${mandatoryId}" on viewport "${vp.id}"${result.message ? `: ${result.message}` : ""}`,
        );
      }
    }
  }

  const craftRequired = requiresVisualCraft(profile);
  const va = ev.visualAssessment;
  const v2Required = Boolean(profile.sceneAuditPolicy);
  const usesV2 = va?.rubricVersion === VISUAL_CRAFT_POLICY.sceneAuditRubricVersion;
  if (v2Required && !usesV2) reasons.push("Project policy requires a visual-craft-v2 scene audit");
  const quality = ev.qualityAssessment;
  if (craftRequired && !["visual_craft_pipeline", "visual_non_graybox_variance"].every(id => {
    const checks = quality?.checks.filter(check => check.id === id);
    return checks?.length === 1 && checks[0]?.required && checks[0].passed;
  })) {
    reasons.push("Visual assessment requires passing craft and gameplay frame quality checks");
  }
  const sceneAuditCheck = quality?.checks.find(check => check.id === "visual_scene_craft_audit");
  if (sceneAuditCheck && sceneAuditCheck.required && !sceneAuditCheck.passed) {
    reasons.push(`Visual scene craft audit failed: ${sceneAuditCheck.detail}`);
  }
  if (quality?.tier === "graybox_rejected") {
    reasons.push("Visual assessment rejected the graybox: " + quality.rejectionReasons.join("; "));
  }

  const seenSceneAuditReasons = new Set<string>();
  const cameraContext = sceneAuditCameraContextForProfile(profile);
  const enforceSceneAuditReport = (report: SceneAuditViewportReport | undefined, fallbackViewport?: string) => {
    if (!report?.probeDetected) return;
    const findings = evaluateSceneAuditFindings(report, profile.lookPreset, profile.sceneAuditPolicy, cameraContext);
    const vpLabel = report.viewportId ?? fallbackViewport ?? "scene";
    for (const finding of findings) {
      if (finding.severity !== "blocking") continue;
      const key = `${vpLabel}:${finding.code}`;
      if (seenSceneAuditReasons.has(key)) continue;
      seenSceneAuditReasons.add(key);
      reasons.push(`Scene craft audit blocking defect (${vpLabel}): ${finding.code} - ${finding.message}`);
    }
  };

  if (ev.sceneAudit?.probeDetected) {
    for (const report of ev.sceneAudit.viewports) {
      enforceSceneAuditReport(report);
    }
  }

  if (finiteTerminalRequired) {
    const terminalContract = profile.terminalPlaytest?.kind === "finite"
      ? profile.terminalPlaytest
      : ev.terminalPlaytest?.kind === "finite"
        ? ev.terminalPlaytest
        : undefined;
    const terminalRuns = ev.terminalEvidence ?? [];
    if (terminalContract) {
      for (const vp of profile.viewports) {
        const assertion = assertionByKey.get(`${vp.id}:terminal_outcome_reachable`);
        const runsForViewport = terminalRuns.filter((run) => run.viewportId === vp.id);
        if (!assertion?.screenshotSha256Hex || !runsForViewport.some((run) =>
          run.outcomeScreenshotPath === assertion.screenshotPath &&
          run.outcomeScreenshotSha256Hex === assertion.screenshotSha256Hex)) {
          reasons.push(`Terminal assertion is missing a digest-bound outcome screenshot on "${vp.id}"`);
        }
        for (const outcomeSpec of terminalContract.outcomes) {
          const matches = runsForViewport.filter((entry) => entry.outcome === outcomeSpec.outcome);
          const [run] = matches;
          if (!run) {
            reasons.push(
              `Missing terminal reachability evidence for outcome "${outcomeSpec.outcome}" on viewport "${vp.id}"`,
            );
            continue;
          }
          if (matches.length !== 1 || run.setupHookUsed !== outcomeSpec.setup?.hookId) {
            reasons.push(`Ambiguous terminal evidence or wrong setup hook for "${outcomeSpec.outcome}" on "${vp.id}"`);
          }
          if (!run.passed) {
            reasons.push(
              `Terminal reachability failed for "${outcomeSpec.outcome}" on "${vp.id}": ${run.failureReason ?? "failed"}`,
            );
            continue;
          }
          if (run.seed !== expected.seed || run.sceneId !== expected.startSceneId) {
            reasons.push(
              `Terminal evidence seed/scene mismatch for "${outcomeSpec.outcome}" on "${vp.id}"`,
            );
          }
          if (run.reachedPhase !== outcomeSpec.outcome || run.transitionTick <= run.baselineTick) {
            reasons.push(
              `Terminal evidence did not reach "${outcomeSpec.outcome}" via real simulation ticks on "${vp.id}"`,
            );
          }
          const originTick = outcomeSpec.setup ? run.baselineTick : 0;
          if ((run.idleComparedTicks ?? 0) < run.transitionTick - originTick) {
            reasons.push(`Missing comparable idle control for terminal outcome on "${vp.id}"`);
          }
          if (run.visibleOutcomeDialogCount !== 1 || !run.outcomeRestartClickable) {
            reasons.push(
              `Terminal outcome UI invalid on "${vp.id}" (dialogs=${run.visibleOutcomeDialogCount}, restartClickable=${run.outcomeRestartClickable})`,
            );
          }
          if (run.consoleErrorCount > 0 || run.pageErrorCount > 0) {
            reasons.push(
              `Terminal outcome window had runtime errors on "${vp.id}" (pageErrors=${run.pageErrorCount}, consoleErrors=${run.consoleErrorCount})`,
            );
          }
          if (
            !run.restartedCleanly ||
              run.postRestartSeed !== expected.seed ||
              run.postRestartAdvancedTick === undefined ||
              run.postRestartTickAfterReset === undefined ||
              run.postRestartTickAfterReset >= run.transitionTick ||
              run.postRestartTickAfterReset > 12 ||
              run.postRestartAdvancedTick <= run.postRestartTickAfterReset
          ) {
            reasons.push(
              `Terminal outcome restart did not cleanly reset and advance ticks on "${vp.id}"`,
            );
          }
          const captures = [
            [run.beforeScreenshotPath, run.beforeScreenshotSha256Hex],
            [run.outcomeScreenshotPath, run.outcomeScreenshotSha256Hex],
            [run.postRestartScreenshotPath, run.postRestartScreenshotSha256Hex],
          ];
          if (captures.some(([file, digest]) => !file || !digest || !listedFrames.has(file)) ||
            new Set(captures.map(([file]) => file)).size !== captures.length) {
            reasons.push(
              `Missing digest-bound terminal screenshots for "${outcomeSpec.outcome}" on "${vp.id}"`,
            );
          }
          if (run.outcomeScreenshotSha256Hex && (run.outcomeScreenshotSha256Hex === run.beforeScreenshotSha256Hex ||
              run.outcomeScreenshotSha256Hex === run.postRestartScreenshotSha256Hex)) {
            reasons.push(`Terminal outcome screenshot repeats a playing frame on "${vp.id}"`);
          }
        }
      }
    }
  }

  if (profile.requiresFourWheelRotation) {
    const wheelRuns = ev.wheelRotationEvidence ?? [];
    for (const { id } of profile.viewports) {
      const matches = wheelRuns.filter((wheel) => wheel.viewportId === id);
      const [wheel] = matches;
      if (matches.length !== 1 || !wheel?.passed || wheel.usedFallbackOrAccentOnly || wheel.wheelCount !== 4 ||
        new Set(wheel.detectedRoles).size !== 4 || wheel.straightDisplacementMeters < 0.35 ||
        !wheel.spinAngleDeltasRad || Object.values(wheel.spinAngleDeltasRad).some((spin) => spin < 0.15) ||
        wheel.frontSteerDeflectionRad === undefined || wheel.frontSteerDeflectionRad < 0.06 ||
        wheel.rearSteerDeflectionRad === undefined || wheel.rearSteerDeflectionRad > Math.max(0.03, wheel.frontSteerDeflectionRad * 0.35) ||
        (wheel.caliperMaxSpinDeltaRad ?? 0) > 0.05 || wheel.caliperSteerFollowsFront === false) {
        reasons.push(`Four-wheel rotation gate failed on "${id}": ${wheel?.failureReason ?? "missing or invalid scene-graph transform evidence"}`);
      }
    }
  }

  if (profile.mobileControlProfile) {
    for (const view of profile.viewports.filter(view => view.hasTouch)) {
      const audit = ev.uiLayoutAudit?.find(entry => entry.viewportId === view.id);
      if (audit?.phase !== "playing" || audit.dimensions.touchErgonomics !== "passed") {
        reasons.push(`Native touch ergonomics ${audit?.dimensions.touchErgonomics ?? "unverified"} (${view.id})`);
      }
    }
  }

  if (profile.uiCraftProfile === "fighting-ui-v1") {
    const uiCraft = resolveCanonicalUiCraftReport(ev, {
      expectedArtifactDigestHex: expected.artifactDigestHex,
      requireExplicitDigest: true,
    });
    const measuredViewports = hasCompleteFightingUiCraftFrames(
      uiCraft ?? undefined,
      profile.viewports.map((vp) => vp.id),
      { seed: expected.seed, startSceneId: expected.startSceneId, requireV2Measurements: true, profile },
    );
    if (uiCraft === null) {
      reasons.push("游戏界面未核验: conflicting top-level uiCraft and visualAssessment.uiCraft reports");
    } else if (!uiCraft || uiCraft.profile !== "fighting-ui-v1" || uiCraft.artifactDigestHex !== expected.artifactDigestHex ||
      uiCraft.policyVersion !== UI_CRAFT_REPORT_VERSION ||
      uiCraft.status !== "measured") {
      reasons.push(
        uiCraft && uiCraft.policyVersion !== UI_CRAFT_REPORT_VERSION
          ? `游戏界面未核验: fighting-ui-v1 requires ${UI_CRAFT_REPORT_VERSION} measurements (got ${uiCraft.policyVersion})`
          : "游戏界面未核验: fighting-ui-v1 profile requires measured uiCraft evidence",
      );
    } else {
      const allFindings = collectUiCraftFindings(uiCraft);
      const blockingConfirmed = allFindings.filter((f) => f.severity === "blocking" && f.confidence === "confirmed");
      const failedMeasurements = uiCraft.viewports.flatMap((vp) =>
        (vp.measurements ?? []).filter((m) => m.status === "fail").map((m) => m.id),
      );
      if (uiCraft.verdict !== "pass" || blockingConfirmed.length > 0 || failedMeasurements.length > 0) {
        const codes = [...new Set([...blockingConfirmed.map((f) => f.code), ...failedMeasurements])]
          .slice(0, 4)
          .join(", ");
        reasons.push(`游戏界面待调整 (fighting-ui-v1): ${codes || "uiCraft fix_first"}`);
      } else if (!measuredViewports) {
        reasons.push("游戏界面未核验: fighting-ui-v1 profile requires complete ui-craft-v2 frames and measurements");
      }
    }
  }

  if (craftRequired && !va) reasons.push("Missing host visual assessment");
  if (va) {
    if (va.artifactDigestHex !== expected.artifactDigestHex) {
      reasons.push(`Visual assessment artifactDigestHex mismatch: visual=${va.artifactDigestHex}, expected=${expected.artifactDigestHex}`);
    }
    if (!(VISUAL_CRAFT_POLICY.acceptedRubricVersions as readonly string[]).includes(va.rubricVersion)) {
      reasons.push(`Visual assessment rubric mismatch: ${va.rubricVersion}`);
    }
    if (va.sceneAudit?.probeDetected) {
      for (const report of va.sceneAudit.viewports) {
        enforceSceneAuditReport(report);
      }
    }
    if (va.verdict !== "ship") {
      reasons.push(`Visual assessment verdict "${va.verdict}" blocks promotion (requires "ship")`);
    }
    if (va.blockingIssues.length) {
      reasons.push("Visual assessment blocking issues: " + va.blockingIssues.slice(0, 3).join("; "));
    }
    if (va.score0to100 < VISUAL_CRAFT_POLICY.minimumScore) {
      reasons.push(
        `Visual assessment score ${va.score0to100}/100 is below threshold ${VISUAL_CRAFT_POLICY.minimumScore}/100`,
      );
    }
    if (craftRequired || va.viewportEvidence || usesV2 || v2Required) {
      const scores = Object.values(va.subscores);
      if (va.score0to100 !== Math.round(scores.reduce((total, score) => total + score, 0) / scores.length)) {
        reasons.push("Visual assessment score does not match its rubric subscores");
      }
      const samples = va.viewportEvidence ?? [];
      const paths = new Set<string>();
      if (samples.length !== profile.viewports.length) {
        reasons.push("Visual assessment viewport coverage does not match the trusted profile");
      }
      for (const vp of profile.viewports) {
        const sceneVpId = vp.id;
        const matches = samples.filter(sample => sample.viewportId === vp.id);
        const sample = matches[0];
        if ((usesV2 || v2Required) && (matches.length !== 1 || !sceneAuditMatchesFrame(sample?.sceneAudit, sceneVpId, sample?.action))) {
          reasons.push(`Missing scene audit bound to the action frame for viewport ${vp.id}`);
        }
        if (matches.length !== 1 || !sample?.playing || !sample.action ||
            sample.playing.tick >= sample.action.tick || sample.playing.sha256Hex === sample.action.sha256Hex ||
            sample.playing.path === sample.action.path || paths.has(sample.playing.path) || paths.has(sample.action.path)) {
          reasons.push(`Missing distinct, digest-bound visual assessment frames for viewport ${vp.id}`);
          continue;
        }
        paths.add(sample.playing.path);
        paths.add(sample.action.path);
        if (craftRequired && profile.lookPreset) {
          const geometry = sceneAuditMatchesFrame(sample.sceneAudit, sceneVpId, sample.action) ? sample.sceneAudit : undefined;
          const { missing, violations } = checkVisualCraftTelemetry(profile.lookPreset, sample.telemetry, geometry);
          if (missing.length || violations.length) {
            reasons.push(`Visual assessment telemetry failed on ${vp.id}: ${[...missing.map(key => "missing " + key), ...violations].join(", ")}`);
          }
        }
        if (sample.sceneAudit?.probeDetected) {
          enforceSceneAuditReport(sample.sceneAudit, vp.id);
        }
      }
    }
  }
  }

  if (reasons.length === 0 && !ev.promotable) {
    reasons.push("Evidence marked itself non-promotable");
  }

  return {
    promotable: reasons.length === 0 && ev.promotable,
    reasons,
  };
}

/**
 * Engine-agnostic diagnostic snapshot exposed optionally on `window.__PRESSMAKE__`.
 * Game-specific telemetry (e.g. Sunlit Cove rings/upgrades/2D speed) lives in `metrics`
 * validated by each game skeleton's own versioned schema, keeping `@pressmake/protocol` clean.
 */
export const GameSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  phase: z.enum(["menu", "playing", "upgrade", "cleared", "failed", "paused"]),
  sceneId: z.string().min(1),
  tick: SafeNonNegativeIntSchema,
  elapsedSec: z.number().finite().nonnegative().optional(),
  seed: z.number().int().refine(Number.isSafeInteger),
  metrics: z.record(z.union([z.number().finite(), z.string(), z.boolean()])),
  recentEvents: z.array(z.string()),
  objects: z.array(StableObjectRefSchema),
});
export type GameSnapshot = z.infer<typeof GameSnapshotSchema>;

export const FailedPlaytestFrameSchema = z
  .object({
    name: z.string().min(1).max(160),
    viewportId: ViewportIdSchema.optional(),
    dataUrl: z.string().min(20).max(4 * 1024 * 1024),
  })
  .strict();
export type FailedPlaytestFrame = z.infer<typeof FailedPlaytestFrameSchema>;

export const FailedPlaytestDiagnosisSchema = z
  .object({
    stage: z.enum(["validation", "build", "playtest"]),
    headlineZh: z.string().min(1),
    summaryZh: z.string().min(1),
    itemsZh: z.array(z.string().min(1)),
    rawReasons: z.array(z.string()),
    failedAssertions: z
      .array(
        z.object({
          viewportId: ViewportIdSchema,
          id: z.string().min(1),
          name: z.string().min(1),
          message: z.string().optional(),
        }),
      )
      .default([]),
    consoleErrors: z.array(z.string()).default([]),
    pageErrors: z.array(z.string()).default([]),
    frames: z.array(FailedPlaytestFrameSchema).max(4).default([]),
    candidateSourceRev: z.string().refine(isValidSha256Hex).optional(),
    candidateDigestHex: z.string().refine(isValidSha256Hex).optional(),
    baseline: FailedCandidateBaselineSchema.optional(),
  })
  .strict();
export type FailedPlaytestDiagnosis = z.infer<typeof FailedPlaytestDiagnosisSchema>;

function viewportLabelZh(vp: ViewportId): string {
  if (vp === "mobile") return "移动端";
  if (vp === "mobile-landscape") return "移动端横屏";
  return "桌面端";
}

function explainAssertionFailureZh(a: {
  viewportId: ViewportId;
  id: string;
  name: string;
  message?: string | undefined;
}): string {
  const vp = viewportLabelZh(a.viewportId);
  const detail = a.message?.trim() ? `（${a.message.trim()}）` : "";
  switch (a.id) {
    case "real_input_moves_player":
      return `${vp}操控未响应：真实${a.viewportId !== "desktop" ? "触屏/虚拟按键" : "键盘/鼠标"}输入后主角未产生有效移动或状态推进${detail}`;
    case "restart_resets_state_cleanly":
      return `${vp}重开流程异常：游玩推进或点击重开后状态未能干净重置${detail}`;
    case "boot_no_errors":
      return `${vp}启动或初始交互检查未通过${detail}`;
    case "fast_smoke_render":
    case "canvas_renders_non_blank":
    case "non_blank_canvas":
      return `${vp}画面渲染异常：游戏画布出现黑屏、白屏或未绘制有效画面${detail}`;
    case "boot_and_start":
    case "start_enters_gameplay":
      return `${vp}无法顺利进入开局：标题页未能正确切换到游玩状态${detail}`;
    case "no_console_errors":
      return `${vp}运行期出现控制台报错${detail}`;
    case "hud_within_safe_zone":
    case "ui_layout_audit":
      return `${vp}界面排版或触控区异常：存在横向溢出、HUD 裁断、触控按钮过小或重叠${detail}`;
    case "game_self_tests":
      return `${vp}游戏内置自检（runSelfTests）未通过${detail}`;
    case "regression_probes_replayed":
      return `${vp}锁定回归探针未通过：既有游戏机制在自动重放中失效或未达预期${detail}`;
    case "terminal_outcome_reachable":
      return `${vp}终局可达性与结算流程未通过：未能通过真实输入触发终局、结算弹窗缺失或重复，或重开后未能干净恢复${detail}`;
    case "vehicle_wheel_rotation":
      return `${vp}四轮车轮转动与转向门禁未通过：未检测到四个可见独立轮组随位移真实旋转与前轮转向证据${detail}`;
    default:
      return `${vp}断言「${a.name || a.id}」未通过${detail}`;
  }
}

function explainReasonZh(reason: string): string {
  if (/Uncaught pageErrors/i.test(reason)) return "游戏运行期间抛出了未捕获的 JS 异常（pageError）。";
  if (/Unwaived consoleErrors/i.test(reason)) return "游戏运行期间输出了控制台错误（console.error）。";
  if (/WebGL2 unavailable/i.test(reason)) return "3D WebGL2 渲染上下文初始化失败。";
  if (/window\.__PRESSMAKE__/i.test(reason)) return "未检测到 Press Make 试玩诊断钩子（window.__PRESSMAKE__）。";
  if (/Missing contact sheet frame/i.test(reason)) return "缺少桌面端或移动端的有效试玩截图帧。";
  if (/Verification level is failed/i.test(reason)) return "自动试玩验证级别为失败（failed）。";
  if (/Visual assessment artifactDigestHex mismatch/i.test(reason)) return "视觉美术评审报告与当前构建产物摘要不匹配。";
  if (/locked regressionProbes/i.test(reason) || /regression_probes_replayed/i.test(reason)) {
    return `锁定回归探针验收未通过：${reason}`;
  }
  if (/SHADOWLESS_SUNLIT_WORLD/.test(reason)) return `场景缺少真实日照投射阴影（SHADOWLESS_SUNLIT_WORLD）：${reason}`;
  if (/UNLIT_WORLD_MATERIALS/.test(reason)) return `场景中大量世界地形/建筑使用了无光照 MeshBasicMaterial（UNLIT_WORLD_MATERIALS）：${reason}`;
  if (/PRIMITIVE_DRESSING_SPAM/.test(reason)) return `场景存在大量重复低模几何体堆砌（PRIMITIVE_DRESSING_SPAM）：${reason}`;
  if (/UNTEXTURED_WORLD_SURFACES/.test(reason)) return `场景缺少带纹理的受光地表/建筑材质（UNTEXTURED_WORLD_SURFACES）：${reason}`;
  if (/HERO_FRAMING_OFF/.test(reason)) return `主角镜头构图异常或被裁切（HERO_FRAMING_OFF）：${reason}`;
  if (/HERO_OCCLUDED/.test(reason)) return `主角被不透明世界几何体遮挡（HERO_OCCLUDED）：${reason}`;
  if (/HERO_SAFE_AREA_CLIPPED/.test(reason)) return `主角画面被 HUD 或触控区遮挡（HERO_SAFE_AREA_CLIPPED）：${reason}`;
  if (/LOW_WORLD_CONTRAST/.test(reason)) return `3D 世界画布本身明暗层次过平（LOW_WORLD_CONTRAST）：${reason}`;
  if (/HUD_OFFSCREEN_CLIPPED/.test(reason)) return `HUD 或操作按钮超出可视视口范围（HUD_OFFSCREEN_CLIPPED）：${reason}`;
  if (/TEXT_OVERFLOW_CLIPPED/.test(reason)) return `HUD 文本发生溢出或裁切（TEXT_OVERFLOW_CLIPPED）：${reason}`;
  if (/TOUCH_CONTROL_OCCLUDED/.test(reason)) return `移动端触控按钮被无关界面元素遮挡拦截（TOUCH_CONTROL_OCCLUDED）：${reason}`;
  if (/CONTROL_OVERLAP_BLOCKED/.test(reason)) return `交互按钮发生层叠遮挡并拦截点击（CONTROL_OVERLAP_BLOCKED）：${reason}`;
  if (/TOUCH_TARGET_TOO_SMALL/.test(reason)) return `触控目标尺寸不足，影响手指点击（TOUCH_TARGET_TOO_SMALL）：${reason}`;
  if (/SAFE_AREA_VIOLATION/.test(reason)) return `控件侵入安全区（刘海/底部指示条）范围（SAFE_AREA_VIOLATION）：${reason}`;
  if (/CANVAS_BLACK_OR_FROZEN/.test(reason)) return `纯游戏画布持续全黑或冻结未刷新（CANVAS_BLACK_OR_FROZEN）：${reason}`;
  if (/CANVAS_OVEREXPOSED/.test(reason)) return `纯游戏画布持续过曝白屏（CANVAS_OVEREXPOSED）：${reason}`;
  if (/MOBILE_DUAL_PADS_IN_PORTRAIT/.test(reason)) return `竖屏模式禁止同时堆叠左右双虚拟操作盘（MOBILE_DUAL_PADS_IN_PORTRAIT）：${reason}`;
  if (/MOBILE_BUTTON_CAP_EXCEEDED/.test(reason)) return `移动端同屏玩法按钮数量超限（MOBILE_BUTTON_CAP_EXCEEDED）：${reason}`;
  if (/MOBILE_CHROME_BUDGET_EXCEEDED/.test(reason)) return `常驻玩法界面占用超过安全视口 15%（MOBILE_CHROME_BUDGET_EXCEEDED）：${reason}`;
  if (/TOUCH_TARGET_SPACING_TOO_TIGHT/.test(reason)) return `相邻触控按钮间距小于 8px（TOUCH_TARGET_SPACING_TOO_TIGHT）：${reason}`;
  if (/TOUCH_REACH_ZONE_VIOLATION/.test(reason)) return `竖屏主操作目标超出舒适拇指触达区（TOUCH_REACH_ZONE_VIOLATION）：${reason}`;
  if (/DESKTOP_TOUCH_CONTROLS_LEAKED/.test(reason)) return `桌面非触控视口泄漏了移动端虚拟触控按钮或摇杆（DESKTOP_TOUCH_CONTROLS_LEAKED）：${reason}`;
  if (/terminalPlaytest|terminal_outcome_reachable|Terminal reachability|Terminal outcome/i.test(reason)) {
    return `有限游戏终局可达性、单一结算弹窗或重开恢复未通过：${reason}`;
  }
  if (/Four-wheel rotation|vehicle_wheel_rotation/i.test(reason)) {
    return `四轮赛车轮组真实转动/转向证据未通过：${reason}`;
  }
  if (/游戏界面待调整|GAME_CONTROL_EMOJI|GENERIC_PRIMARY_CHROME|TITLE_FIGHTER_OCCLUSION|FIGHTER_HUD_RESPONSE_MISSING|HUMANOID_ACTION_UNRIGGED|ROUND_TIMER_OFF_CENTER|PORTRAIT_FIGHTER_TOO_SMALL|FIRST_ACTION_HINT_OVERLAPS_FOCUS/.test(reason)) {
    return `游戏界面待调整：${reason}`;
  }
  if (/游戏界面未核验/.test(reason)) return `游戏界面未核验：${reason}`;
  if (/Visual assessment (?:verdict|score)/i.test(reason)) return `视觉美术评审未达发布门槛：${reason}`;
  return reason;
}

/**
 * Formats a validation/build/playtest candidate failure into a structured, human-readable
 * Chinese diagnosis suitable for Creator UI cards and targeted resume-repair prompts.
 */
export function formatPlaytestFailureDiagnosisZh(params: {
  stage: "validation" | "build" | "playtest";
  reasons: readonly string[];
  evidence?: PlaytestEvidence;
  frames?: readonly FailedPlaytestFrame[];
  candidateSourceRev?: string;
  candidateDigestHex?: string;
}): FailedPlaytestDiagnosis {
  const rawReasons = params.reasons.map((r) => r.trim()).filter(Boolean);
  const itemsZh: string[] = [];
  const failedAssertions: FailedPlaytestDiagnosis["failedAssertions"] = [];
  const consoleErrors = params.evidence?.consoleErrors ?? [];
  const pageErrors = params.evidence?.pageErrors ?? [];

  if (params.stage === "validation") {
    const headlineZh = "候选代码静态校验未通过";
    for (const r of rawReasons.slice(0, 6)) itemsZh.push(r);
    if (itemsZh.length === 0) itemsZh.push("项目结构、配置或资源清单校验失败。");
    return {
      stage: "validation",
      headlineZh,
      summaryZh: `${headlineZh}（共 ${itemsZh.length} 项问题），当前可玩版本已安全保留。`,
      itemsZh,
      rawReasons,
      failedAssertions: [],
      consoleErrors: [],
      pageErrors: [],
      frames: [...(params.frames ?? [])].slice(0, 4),
      ...(params.candidateSourceRev ? { candidateSourceRev: params.candidateSourceRev } : {}),
      ...(params.candidateDigestHex ? { candidateDigestHex: params.candidateDigestHex } : {}),
    };
  }

  if (params.stage === "build") {
    const headlineZh = "候选代码构建编译失败";
    for (const r of rawReasons.slice(0, 6)) itemsZh.push(r);
    if (itemsZh.length === 0) itemsZh.push("构建阶段发生编译或打包错误。");
    return {
      stage: "build",
      headlineZh,
      summaryZh: `${headlineZh}，当前可玩版本已安全保留，可直接带上编译错误让 AI 定向修复。`,
      itemsZh,
      rawReasons,
      failedAssertions: [],
      consoleErrors: [],
      pageErrors: [],
      frames: [...(params.frames ?? [])].slice(0, 4),
      ...(params.candidateSourceRev ? { candidateSourceRev: params.candidateSourceRev } : {}),
      ...(params.candidateDigestHex ? { candidateDigestHex: params.candidateDigestHex } : {}),
    };
  }

  if (params.evidence) {
    for (const a of params.evidence.assertions) {
      if (!a.passed) {
        failedAssertions.push({
          viewportId: a.viewportId,
          id: a.id,
          name: a.name,
          ...(a.message ? { message: a.message } : {}),
        });
        itemsZh.push(explainAssertionFailureZh(a));
      }
    }
  }
  for (const err of pageErrors.slice(0, 3)) {
    itemsZh.push(`未捕获脚本异常：${err}`);
  }
  for (const err of consoleErrors.slice(0, 3)) {
    itemsZh.push(`控制台报错：${err}`);
  }
  if (itemsZh.length === 0) {
    for (const r of rawReasons.slice(0, 6)) {
      const explained = explainReasonZh(r);
      if (!itemsZh.includes(explained)) itemsZh.push(explained);
    }
  }
  if (itemsZh.length === 0) {
    itemsZh.push("自动试玩检查未通过，请查看失败截图并让 AI 定向修复。");
  }

  const affectedViewports = new Set(failedAssertions.map((a) => a.viewportId));
  let headlineZh = "自动试玩验收未通过";
  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    headlineZh = "游戏运行出现 JS 异常，未通过试玩验收";
  } else if (affectedViewports.size === 1 && (affectedViewports.has("mobile") || affectedViewports.has("mobile-landscape"))) {
    headlineZh = "移动端操控或界面未通过试玩验收";
  } else if (affectedViewports.size === 1 && affectedViewports.has("desktop")) {
    headlineZh = "桌面端试玩检查未通过";
  } else if (affectedViewports.size >= 2) {
    headlineZh = "桌面端与移动端试玩检查未通过";
  }

  const summaryZh = `${headlineZh}：${itemsZh[0]}${itemsZh.length > 1 ? `（另有 ${itemsZh.length - 1} 项问题）` : ""}。当前可玩版本已安全保留。`;

  return {
    stage: "playtest",
    headlineZh,
    summaryZh,
    itemsZh: itemsZh.slice(0, 8),
    rawReasons,
    failedAssertions,
    consoleErrors: consoleErrors.slice(0, 8),
    pageErrors: pageErrors.slice(0, 8),
    frames: [...(params.frames ?? [])].slice(0, 4),
    ...(params.candidateSourceRev ? { candidateSourceRev: params.candidateSourceRev } : {}),
    ...(params.candidateDigestHex ? { candidateDigestHex: params.candidateDigestHex } : {}),
  };
}
