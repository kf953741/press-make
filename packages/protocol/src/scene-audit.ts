import { z } from "zod";
import type { PlaytestProfile } from "./engine.js";
import {
  SceneAuditCameraStyleSchema,
  resolveCameraStyleForPrompt,
  type LookPresetId,
  type SceneAuditCameraStyle,
  type SceneAuditPolicy,
} from "./look-spec.js";

/** Minimum downward pitch (degrees) to corroborate legacy top-down arena scene cues. */
export const TOP_DOWN_ARENA_MEASURED_PITCH_MIN_DEG = 38;
/** Minimum downward camera pitch (deg) required when a live scene/camera explicitly declares `"top-down-arena"` (covers classic 35.264° isometric). */
export const TOP_DOWN_ARENA_DECLARED_PITCH_MIN_DEG = 32;

export const SCENE_AUDIT_THRESHOLDS = Object.freeze({
  minShadowReceiverDeltaRatio: 0.005,
  maxUnlitOpaqueWorldTriangleRatio: 0.25,
  maxUnlitOpaqueWorldMeshRatio: 0.35,
  maxRepeatedPrimitiveDressingInstances: 24,
  maxForegroundBoxRatio: 0.35,
  minHeroViewportWidthRatio: 0.08,
  topDownArenaMinHeroViewportWidthRatio: 0.055,
  maxHeroViewportWidthRatio: 0.72,
  blockingMinHeroViewportWidthRatio: 0.04,
  blockingMaxHeroViewportWidthRatio: 0.85,
  blockingMinWorldLuminanceSpread: 0.08,
  warningMinWorldLuminanceSpread: 0.14,
  /** Camera→hero rays (center + 8 corners) blocked by opaque world geometry. */
  blockingMinHeroOcclusionRatio: 0.75,
  warningMinHeroOcclusionRatio: 0.5,
});

export const SceneAuditDefectCodeSchema = z.enum([
  "SHADOWLESS_SUNLIT_WORLD",
  "UNLIT_WORLD_MATERIALS",
  "PRIMITIVE_DRESSING_SPAM",
  "UNTEXTURED_WORLD_SURFACES",
  "HERO_FRAMING_OFF",
  "LOW_WORLD_CONTRAST",
  "OFF_BRIEF_THEME_KIT",
  "HERO_OR_FLEET_COHESION",
  "HERO_OCCLUDED",
  "HERO_SAFE_AREA_CLIPPED",
]);
export type SceneAuditDefectCode = z.infer<typeof SceneAuditDefectCodeSchema>;

export const SceneAuditFindingSeveritySchema = z.enum(["blocking", "warning"]);
export type SceneAuditFindingSeverity = z.infer<typeof SceneAuditFindingSeveritySchema>;

export const SceneAuditFindingSchema = z
  .object({
    code: SceneAuditDefectCodeSchema,
    severity: SceneAuditFindingSeveritySchema,
    message: z.string().min(1),
    metric: z.number().finite().optional(),
  })
  .strict();
export type SceneAuditFinding = z.infer<typeof SceneAuditFindingSchema>;

export const SceneAuditViewportReportSchema = z
  .object({
    schemaVersion: z.literal(2),
    viewportId: z.enum(["desktop", "mobile", "mobile-landscape"]).optional(),
    actionFrame: z.object({
      sha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
      tick: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }).strict().optional(),
    probeDetected: z.boolean(),
    shadowMapEnabled: z.boolean(),
    activeShadowLightCount: z.number().int().min(0),
    visibleShadowCasterCount: z.number().int().min(0),
    visibleShadowReceiverCount: z.number().int().min(0),
    shadowReceiverDeltaRatio: z.number().finite().min(0).max(1).optional(),
    unlitOpaqueWorldMeshRatio: z.number().finite().min(0).max(1),
    unlitOpaqueWorldTriangleRatio: z.number().finite().min(0).max(1),
    repeatedPrimitiveDressingInstances: z.number().int().min(0),
    /** Verified lit, textured, thin/elongated, cleanly batched track/arena structure instances separated from primitive spam. */
    verifiedTrackStructureInstances: z.number().int().min(0).optional(),
    texturedWorldSurfaceCount: z.number().int().min(0),
    heroViewportWidthRatio: z.number().finite().min(0).max(1).optional(),
    focalGeometry: z.enum(["detailed", "plain-box", "missing"]).optional(),
    foregroundBoxScreenCoverage: z.number().finite().min(0).max(1).optional(),
    heroClipped: z.boolean().optional(),
    worldLuminanceSpreadP95P10: z.number().finite().min(0).max(1).optional(),
    heroLuminanceSpreadP95P10: z.number().finite().min(0).max(1).optional(),
    detectedCoastalKitInstances: z.number().int().min(0).optional(),
    visibleDriverDetected: z.boolean().optional(),
    rivalPrimitiveBlobCount: z.number().int().min(0).optional(),
    rivalGlbCount: z.number().int().min(0).optional(),
    /** Hero screen rect lies inside the canvas and outside visible HUD / touch overlays. */
    heroInSafeArea: z.boolean().optional(),
    /** A substantial part of the hero screen rect is covered by visible HUD / touch overlays. */
    heroSafeAreaClipped: z.boolean().optional(),
    /** Fraction (0..1) of camera→hero rays blocked by opaque world geometry. */
    heroOcclusionRatio: z.number().finite().min(0).max(1).optional(),
    /** Optional framing style hint declared by the live scene probe (e.g. top-down MOBA arena). */
    cameraStyle: SceneAuditCameraStyleSchema.optional(),
    /** Measured downward camera pitch below horizontal in degrees from `camera.matrixWorld`. */
    cameraPitchDeg: z.number().finite().min(-90).max(90).optional(),
    defects: z.array(SceneAuditFindingSchema).default([]),
  })
  .strict();
export type SceneAuditViewportReport = z.infer<typeof SceneAuditViewportReportSchema>;

export function sceneAuditMatchesFrame(
  audit: SceneAuditViewportReport | undefined,
  viewportId: SceneAuditViewportReport["viewportId"],
  frame: SceneAuditViewportReport["actionFrame"],
): boolean {
  return Boolean(frame && audit?.probeDetected && audit.viewportId === viewportId &&
    audit.worldLuminanceSpreadP95P10 !== undefined && audit.actionFrame?.tick === frame.tick &&
    audit.actionFrame.sha256Hex === frame.sha256Hex);
}

export type SceneAuditMetricsInput = Omit<SceneAuditViewportReport, "schemaVersion" | "defects"> & {
  schemaVersion?: 2;
  defects?: readonly SceneAuditFinding[];
};

export const SceneAuditSummarySchema = z
  .object({
    schemaVersion: z.literal(2),
    probeDetected: z.boolean(),
    viewports: z.array(SceneAuditViewportReportSchema).max(3),
    blockingDefectCodes: z.array(SceneAuditDefectCodeSchema),
    warningDefectCodes: z.array(SceneAuditDefectCodeSchema),
    defects: z.array(SceneAuditFindingSchema),
    passed: z.boolean(),
  })
  .strict();
export type SceneAuditSummary = z.infer<typeof SceneAuditSummarySchema>;

function roundMetric(value: number): number {
  return Number(value.toFixed(4));
}

export function sceneAuditContrast(audit: SceneAuditMetricsInput, policy?: SceneAuditPolicy) {
  const nocturnal = policy?.lighting === "nocturnal";
  return {
    spread: nocturnal
      ? audit.heroLuminanceSpreadP95P10 ?? audit.worldLuminanceSpreadP95P10
      : audit.worldLuminanceSpreadP95P10,
    blockingMin: nocturnal ? 0.035 : SCENE_AUDIT_THRESHOLDS.blockingMinWorldLuminanceSpread,
    warningMin: nocturnal ? 0.07 : SCENE_AUDIT_THRESHOLDS.warningMinWorldLuminanceSpread,
  };
}

export interface SceneAuditCameraContext {
  readonly prompt?: string | undefined;
  readonly artDirectionHint?: string | undefined;
  readonly sceneId?: string | undefined;
  readonly lookSpecCameraStyle?: SceneAuditCameraStyle | undefined;
}

export function sceneAuditCameraContextForProfile(profile: PlaytestProfile): SceneAuditCameraContext {
  return {
    sceneId: profile.defaultSceneId,
    artDirectionHint: [profile.archetypeId, profile.skeletonId].filter(Boolean).join(" "),
  };
}

/**
 * Resolves the effective camera framing style for scene-audit hero-width checks:
 * 1. Explicit `policy.cameraStyle` always wins (including explicit `"third-person"` override).
 * 2. Trusted `lookSpecCameraStyle` when policy omits `cameraStyle`.
 * 3. A measured downward angle must corroborate an arena camera declaration or legacy scene cue.
 *    Each viewport is evaluated independently. Third-person orbit cameras can also look steeply down.
 */
export function resolveEffectiveSceneAuditCameraStyle(
  audit: Pick<SceneAuditMetricsInput, "cameraStyle" | "cameraPitchDeg"> | undefined,
  policy?: SceneAuditPolicy,
  context?: SceneAuditCameraContext,
): SceneAuditCameraStyle {
  if (policy?.cameraStyle) return policy.cameraStyle;
  if (context?.lookSpecCameraStyle) return context.lookSpecCameraStyle;

  const pitch = audit?.cameraPitchDeg;
  if (audit?.cameraStyle === "third-person" || pitch === undefined || !Number.isFinite(pitch) || pitch > 90) return "third-person";
  if (audit?.cameraStyle === "top-down-arena" && pitch >= TOP_DOWN_ARENA_DECLARED_PITCH_MIN_DEG) return "top-down-arena";
  if (context && pitch >= TOP_DOWN_ARENA_MEASURED_PITCH_MIN_DEG) {
    const combinedPrompt = [context.prompt, context.sceneId].filter(Boolean).join("\n");
    return resolveCameraStyleForPrompt(combinedPrompt, context.artDirectionHint) ?? "third-person";
  }
  return "third-person";
}

/**
 * Deterministically evaluates measured live scene-graph & pixel metrics into actionable
 * blocking/warning visual craft defects.
 */
export function evaluateSceneAuditFindings(
  audit: SceneAuditMetricsInput,
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
): SceneAuditFinding[] {
  if (!audit.probeDetected) return [];

  const findings: SceneAuditFinding[] = [];
  const isCel = lookPreset === "stylized-cel";
  const isPixelDiorama = lookPreset === "pixel-diorama-3d";
  const isUnboundNeon = lookPreset === "unbound-neon";
  const isCraftPreset = isCel || isPixelDiorama || isUnboundNeon || lookPreset === "standard-pbr";
  const openWater = policy?.setting === "open-water";

  // 1. Real cast shadows required for sunlit stylized-cel & pixel-diorama-3d scenes (unbound-neon allows contact/glowing lighting).
  if ((isCel || isPixelDiorama) && !openWater && policy?.lighting !== "nocturnal") {
    const shadowProblems: string[] = [];
    if (!audit.shadowMapEnabled) shadowProblems.push("shadowMapEnabled=false");
    if (audit.activeShadowLightCount < 1) shadowProblems.push(`activeShadowLightCount=${audit.activeShadowLightCount}`);
    if (audit.visibleShadowCasterCount < 1) shadowProblems.push(`visibleShadowCasterCount=${audit.visibleShadowCasterCount}`);
    if (audit.visibleShadowReceiverCount < 1) shadowProblems.push(`visibleShadowReceiverCount=${audit.visibleShadowReceiverCount}`);
    if (policy && audit.shadowReceiverDeltaRatio === undefined) shadowProblems.push("missing shadow pixel comparison");
    if (
      audit.shadowReceiverDeltaRatio !== undefined &&
      audit.shadowReceiverDeltaRatio < SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio
    ) {
      shadowProblems.push(
        `shadowReceiverDeltaRatio=${roundMetric(audit.shadowReceiverDeltaRatio)} < ${SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio}`,
      );
    }
    if (shadowProblems.length > 0) {
      const metric =
        audit.shadowReceiverDeltaRatio !== undefined &&
        audit.shadowReceiverDeltaRatio < SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio
          ? roundMetric(audit.shadowReceiverDeltaRatio)
          : audit.visibleShadowCasterCount;
      findings.push({
        code: "SHADOWLESS_SUNLIT_WORLD",
        severity: "blocking",
        message: `Sunlit stylized-cel world lacks active cast shadows (${shadowProblems.join(", ")})`,
        metric,
      });
    }
  }

  // 2. Ban unlit MeshBasicMaterial dominating opaque world terrain/structures.
  if (
    isCraftPreset &&
    (audit.unlitOpaqueWorldTriangleRatio > SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldTriangleRatio ||
      audit.unlitOpaqueWorldMeshRatio > SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldMeshRatio)
  ) {
    const triPct = roundMetric(audit.unlitOpaqueWorldTriangleRatio);
    const meshPct = roundMetric(audit.unlitOpaqueWorldMeshRatio);
    findings.push({
      code: "UNLIT_WORLD_MATERIALS",
      severity: "blocking",
      message: `Unlit MeshBasicMaterial dominates opaque world geometry (triangleRatio=${triPct} > ${SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldTriangleRatio} or meshRatio=${meshPct} > ${SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldMeshRatio})`,
      metric: Math.max(triPct, meshPct),
    });
  }

  // 3. Ban repeated low-poly primitive dressing spam (e.g. 505 icosahedron bushes); warn in pixel-diorama-3d where merged voxel slabs are expected.
  if (audit.repeatedPrimitiveDressingInstances >= SCENE_AUDIT_THRESHOLDS.maxRepeatedPrimitiveDressingInstances) {
    findings.push({
      code: "PRIMITIVE_DRESSING_SPAM",
      severity: isPixelDiorama ? "warning" : "blocking",
      message: `Repeated low-poly primitive scenery spam detected (${audit.repeatedPrimitiveDressingInstances} instances >= ${SCENE_AUDIT_THRESHOLDS.maxRepeatedPrimitiveDressingInstances})`,
      metric: audit.repeatedPrimitiveDressingInstances,
    });
  }
  if (isCraftPreset && audit.foregroundBoxScreenCoverage !== undefined &&
      audit.foregroundBoxScreenCoverage > SCENE_AUDIT_THRESHOLDS.maxForegroundBoxRatio) {
    findings.push({
      code: "PRIMITIVE_DRESSING_SPAM",
      severity: "blocking",
      message: `Plain box geometry covers too much of the gameplay frame (coverage=${audit.foregroundBoxScreenCoverage})`,
      metric: audit.foregroundBoxScreenCoverage,
    });
  }
  if (isCraftPreset && (audit.focalGeometry === "missing" || audit.focalGeometry === "plain-box")) {
    findings.push({
      code: "HERO_OR_FLEET_COHESION",
      severity: "blocking",
      message: audit.focalGeometry === "missing"
        ? "No registered focal object has rendered geometry in the gameplay frame"
        : "The registered focal object is dominated by plain box geometry",
    });
  }

  // 4. Require textured lit world surfaces (blocking for wet-asphalt unbound-neon, warning for stylized-cel; pixel-diorama-3d intentionally uses vertex-colored/quantized voxel palettes).
  if (!openWater && !isPixelDiorama && audit.texturedWorldSurfaceCount === 0 && isCraftPreset) {
    findings.push({
      code: "UNTEXTURED_WORLD_SURFACES",
      severity: isUnboundNeon ? "blocking" : "warning",
      message: isUnboundNeon
        ? "Unbound-neon scene has zero textured lit world surfaces (wet asphalt/facades require active texture maps)"
        : "Scene has zero textured lit world surfaces (bind PBR or stylized surface textures to road/terrain/props)",
      metric: 0,
    });
  }

  // 5. Hero framing check (clipped hero or tiny/oversized hero silhouette in camera frustum).
  const isTopDownArena = resolveEffectiveSceneAuditCameraStyle(audit, policy, cameraContext) === "top-down-arena";
  const minHeroWidth = openWater
    ? 0.05
    : isTopDownArena
      ? SCENE_AUDIT_THRESHOLDS.topDownArenaMinHeroViewportWidthRatio
      : SCENE_AUDIT_THRESHOLDS.minHeroViewportWidthRatio;
  if (audit.heroClipped === true) {
    findings.push({
      code: "HERO_FRAMING_OFF",
      severity: "blocking",
      message: `Registered hero bounding box is clipped by camera frustum${audit.heroViewportWidthRatio !== undefined ? ` (widthRatio=${roundMetric(audit.heroViewportWidthRatio)})` : ""}`,
      ...(audit.heroViewportWidthRatio !== undefined ? { metric: roundMetric(audit.heroViewportWidthRatio) } : {}),
    });
  } else if (
    audit.heroViewportWidthRatio !== undefined &&
    (audit.heroViewportWidthRatio < minHeroWidth ||
      audit.heroViewportWidthRatio > SCENE_AUDIT_THRESHOLDS.maxHeroViewportWidthRatio)
  ) {
    const ratio = roundMetric(audit.heroViewportWidthRatio);
    const extreme =
      ratio < (openWater ? 0.025 : SCENE_AUDIT_THRESHOLDS.blockingMinHeroViewportWidthRatio) ||
      ratio > SCENE_AUDIT_THRESHOLDS.blockingMaxHeroViewportWidthRatio;
    findings.push({
      code: "HERO_FRAMING_OFF",
      severity: extreme ? "blocking" : "warning",
      message: `Hero viewport width ratio ${ratio} is outside target framing range [${minHeroWidth}, ${SCENE_AUDIT_THRESHOLDS.maxHeroViewportWidthRatio}]`,
      metric: ratio,
    });
  }

  // 6. Pure 3D gameplay canvas luminance spread (immune to bright HTML HUD spoofing).
  const contrast = sceneAuditContrast(audit, policy);
  if (contrast.spread !== undefined && contrast.spread < contrast.warningMin) {
    const spread = roundMetric(contrast.spread);
    const blocking = spread < contrast.blockingMin;
    findings.push({
      code: "LOW_WORLD_CONTRAST",
      severity: blocking ? "blocking" : "warning",
      message: `Gameplay luminance spread P95-P10 is too flat (${spread} < ${blocking ? contrast.blockingMin : contrast.warningMin})`,
      metric: spread,
    });
  }

  // 7. Off-brief coastal kit check (fail-closed when trusted briefFidelity excludes coastal kit).
  if (policy?.briefFidelity?.excludeCoastalKit && audit.detectedCoastalKitInstances === undefined) {
    findings.push({
      code: "OFF_BRIEF_THEME_KIT",
      severity: "blocking",
      message: `Non-coastal "${policy.briefFidelity.worldTheme}" policy requires coastal-kit audit verification, but detectedCoastalKitInstances was omitted`,
      metric: 0,
    });
  } else {
    const coastalCount = audit.detectedCoastalKitInstances ?? 0;
    if (coastalCount > 0) {
      if (policy?.briefFidelity?.excludeCoastalKit) {
        findings.push({
          code: "OFF_BRIEF_THEME_KIT",
          severity: "blocking",
          message: `Off-brief Mediterranean coastal_kit assets (${coastalCount}) detected in non-coastal "${policy.briefFidelity.worldTheme}" project`,
          metric: coastalCount,
        });
      } else if (policy?.worldTheme && policy.worldTheme !== "coastal") {
        findings.push({
          code: "OFF_BRIEF_THEME_KIT",
          severity: "warning",
          message: `Coastal kit assets (${coastalCount}) detected in "${policy.worldTheme}" scene; verify scenery matches creator brief`,
          metric: coastalCount,
        });
      }
    }
  }

  // 8. Visible seated driver (fail-closed when required) & player/opponent fleet visual cohesion.
  if (policy?.briefFidelity?.requiresVisibleDriver && audit.visibleDriverDetected !== true) {
    findings.push({
      code: "HERO_OR_FLEET_COHESION",
      severity: "blocking",
      message:
        audit.visibleDriverDetected === false
          ? "Creator brief requires a visible driver/character, but no mounted visible driver was detected on the hero vehicle"
          : "Creator brief requires a visible driver/character, but live scene audit did not confirm a visible mounted driver",
      metric: 0,
    });
  }
  // 9. Camera→hero line of sight: opaque world geometry must not hide the player character.
  if (audit.heroOcclusionRatio !== undefined && audit.heroOcclusionRatio >= SCENE_AUDIT_THRESHOLDS.warningMinHeroOcclusionRatio) {
    const ratio = roundMetric(audit.heroOcclusionRatio);
    const blocking = ratio >= SCENE_AUDIT_THRESHOLDS.blockingMinHeroOcclusionRatio;
    findings.push({
      code: "HERO_OCCLUDED",
      severity: blocking ? "blocking" : "warning",
      message: `Hero is hidden behind opaque world geometry (camera→hero ray occlusion ratio=${ratio} >= ${blocking ? SCENE_AUDIT_THRESHOLDS.blockingMinHeroOcclusionRatio : SCENE_AUDIT_THRESHOLDS.warningMinHeroOcclusionRatio}); pull the camera in, raise it, or fade occluders`,
      metric: ratio,
    });
  }
  // 10. HUD / touch-control safe area must not cover the hero.
  if (audit.heroSafeAreaClipped === true) {
    findings.push({
      code: "HERO_SAFE_AREA_CLIPPED",
      severity: "blocking",
      message: "Hero screen silhouette is covered by visible HUD or touch-control overlays; reframe the camera or move HUD into the safe area",
      metric: 1,
    });
  }

  const rivalPrimitiveBlobs = audit.rivalPrimitiveBlobCount ?? 0;
  if (rivalPrimitiveBlobs > 0) {
    const blocking = Boolean(policy?.briefFidelity?.requiresCohesiveFleet);
    findings.push({
      code: "HERO_OR_FLEET_COHESION",
      severity: blocking ? "blocking" : "warning",
      message: `Detected ${rivalPrimitiveBlobs} untextured primitive-style rival vehicle(s); clone the shared vehicle asset with distinct livery so fleet art stays cohesive`,
      metric: rivalPrimitiveBlobs,
    });
  }

  return findings;
}

/**
 * Normalizes a scene audit viewport report and deterministically recomputes its defects.
 */
export function normalizeSceneAuditViewportReport(
  audit: SceneAuditMetricsInput,
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
): SceneAuditViewportReport {
  const defects = evaluateSceneAuditFindings(audit, lookPreset, policy, cameraContext);
  return SceneAuditViewportReportSchema.parse({
    schemaVersion: 2,
    ...(audit.viewportId !== undefined ? { viewportId: audit.viewportId } : {}),
    ...(audit.actionFrame !== undefined ? { actionFrame: audit.actionFrame } : {}),
    probeDetected: audit.probeDetected,
    shadowMapEnabled: audit.shadowMapEnabled,
    activeShadowLightCount: audit.activeShadowLightCount,
    visibleShadowCasterCount: audit.visibleShadowCasterCount,
    visibleShadowReceiverCount: audit.visibleShadowReceiverCount,
    ...(audit.shadowReceiverDeltaRatio !== undefined
      ? { shadowReceiverDeltaRatio: audit.shadowReceiverDeltaRatio }
      : {}),
    unlitOpaqueWorldMeshRatio: audit.unlitOpaqueWorldMeshRatio,
    unlitOpaqueWorldTriangleRatio: audit.unlitOpaqueWorldTriangleRatio,
    repeatedPrimitiveDressingInstances: audit.repeatedPrimitiveDressingInstances,
    ...(audit.verifiedTrackStructureInstances !== undefined
      ? { verifiedTrackStructureInstances: audit.verifiedTrackStructureInstances }
      : {}),
    texturedWorldSurfaceCount: audit.texturedWorldSurfaceCount,
    ...(audit.focalGeometry !== undefined ? { focalGeometry: audit.focalGeometry } : {}),
    ...(audit.foregroundBoxScreenCoverage !== undefined ? { foregroundBoxScreenCoverage: audit.foregroundBoxScreenCoverage } : {}),
    ...(audit.heroViewportWidthRatio !== undefined
      ? { heroViewportWidthRatio: audit.heroViewportWidthRatio }
      : {}),
    ...(audit.heroClipped !== undefined ? { heroClipped: audit.heroClipped } : {}),
    ...(audit.worldLuminanceSpreadP95P10 !== undefined
      ? { worldLuminanceSpreadP95P10: audit.worldLuminanceSpreadP95P10 }
      : {}),
    ...(audit.heroLuminanceSpreadP95P10 !== undefined
      ? { heroLuminanceSpreadP95P10: audit.heroLuminanceSpreadP95P10 }
      : {}),
    ...(audit.detectedCoastalKitInstances !== undefined
      ? { detectedCoastalKitInstances: audit.detectedCoastalKitInstances }
      : {}),
    ...(audit.visibleDriverDetected !== undefined
      ? { visibleDriverDetected: audit.visibleDriverDetected }
      : {}),
    ...(audit.rivalPrimitiveBlobCount !== undefined
      ? { rivalPrimitiveBlobCount: audit.rivalPrimitiveBlobCount }
      : {}),
    ...(audit.rivalGlbCount !== undefined
      ? { rivalGlbCount: audit.rivalGlbCount }
      : {}),
    ...(audit.heroInSafeArea !== undefined ? { heroInSafeArea: audit.heroInSafeArea } : {}),
    ...(audit.heroSafeAreaClipped !== undefined ? { heroSafeAreaClipped: audit.heroSafeAreaClipped } : {}),
    ...(audit.heroOcclusionRatio !== undefined ? { heroOcclusionRatio: audit.heroOcclusionRatio } : {}),
    ...(audit.cameraStyle !== undefined ? { cameraStyle: audit.cameraStyle } : {}),
    ...(audit.cameraPitchDeg !== undefined ? { cameraPitchDeg: audit.cameraPitchDeg } : {}),
    defects,
  });
}

/**
 * Aggregates per-viewport scene audit reports into an authoritative SceneAuditSummary.
 */
export function summarizeSceneAudits(
  reports: readonly SceneAuditMetricsInput[],
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
): SceneAuditSummary {
  const viewports = reports.slice(0, 3).map((report) => normalizeSceneAuditViewportReport(report, lookPreset, policy, cameraContext));
  const probeDetected = viewports.some((vp) => vp.probeDetected);
  const blockingCodes = new Set<SceneAuditDefectCode>();
  const warningCodes = new Set<SceneAuditDefectCode>();
  const defects: SceneAuditFinding[] = [];
  const seenDefectKeys = new Set<string>();

  for (const vp of viewports) {
    for (const finding of vp.defects) {
      if (finding.severity === "blocking") blockingCodes.add(finding.code);
      else warningCodes.add(finding.code);
      const key = `${vp.viewportId ?? "scene"}:${finding.code}:${finding.severity}:${finding.message}`;
      if (!seenDefectKeys.has(key)) {
        seenDefectKeys.add(key);
        defects.push({
          ...finding,
          message: vp.viewportId ? `[${vp.viewportId}] ${finding.message}` : finding.message,
        });
      }
    }
  }

  return SceneAuditSummarySchema.parse({
    schemaVersion: 2,
    probeDetected,
    viewports,
    blockingDefectCodes: [...blockingCodes],
    warningDefectCodes: [...warningCodes],
    defects,
    passed: blockingCodes.size === 0,
  });
}
