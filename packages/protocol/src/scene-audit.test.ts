import { describe, expect, it } from "vitest";
import {
  SCENE_AUDIT_THRESHOLDS,
  evaluateSceneAuditFindings,
  normalizeSceneAuditViewportReport,
  resolveEffectiveSceneAuditCameraStyle,
  resolveProjectSceneAuditPolicy,
  type SceneAuditMetricsInput,
} from "./index.js";

const BASE_LIT_AUDIT: SceneAuditMetricsInput = {
  probeDetected: true,
  shadowMapEnabled: true,
  activeShadowLightCount: 1,
  visibleShadowCasterCount: 4,
  visibleShadowReceiverCount: 4,
  shadowReceiverDeltaRatio: 0.08,
  unlitOpaqueWorldMeshRatio: 0,
  unlitOpaqueWorldTriangleRatio: 0,
  repeatedPrimitiveDressingInstances: 4,
  texturedWorldSurfaceCount: 4,
  heroViewportWidthRatio: 0.2,
  heroClipped: false,
  worldLuminanceSpreadP95P10: 0.35,
};

describe("scene-audit HERO_FRAMING_OFF thresholds for third-person vs top-down-arena (MOBA)", () => {
  it("keeps the default third-person [0.08, 0.72] framing bounds strictly unchanged", () => {
    expect(SCENE_AUDIT_THRESHOLDS.minHeroViewportWidthRatio).toBe(0.08);
    expect(SCENE_AUDIT_THRESHOLDS.topDownArenaMinHeroViewportWidthRatio).toBe(0.055);
    expect(SCENE_AUDIT_THRESHOLDS.maxHeroViewportWidthRatio).toBe(0.72);

    // 0.0749 warns in default third-person framing.
    const thirdPersonTooSmall = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.0749 },
      "stylized-cel",
      { lighting: "daylight", setting: "land" },
    );
    expect(thirdPersonTooSmall).toContainEqual(
      expect.objectContaining({
        code: "HERO_FRAMING_OFF",
        severity: "warning",
        metric: 0.0749,
      }),
    );
    expect(thirdPersonTooSmall.find((f) => f.code === "HERO_FRAMING_OFF")?.message).toContain("[0.08, 0.72]");

    // 0.08 passes in default third-person framing.
    const thirdPersonExactMin = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.08 },
      "stylized-cel",
      { lighting: "daylight", setting: "land" },
    );
    expect(thirdPersonExactMin.some((f) => f.code === "HERO_FRAMING_OFF")).toBe(false);
  });

  it("relaxes HERO_FRAMING_OFF lower bound to 0.055 for top-down-arena / MOBA policy while still blocking extreme or oversized framing", () => {
    const mobaPolicy = resolveProjectSceneAuditPolicy(
      "做一个类《王者荣耀》3D MOBA 俯视角中路竞技游戏",
      "stylized-cel",
      "custom-3d-runtime",
    );
    expect(mobaPolicy.cameraStyle).toBe("top-down-arena");

    // 0.0749 (real MOBA dogfood width) and exact 0.055 boundary pass cleanly with zero defects.
    for (const widthRatio of [0.0749, 0.055, 0.12, 0.72]) {
      const ok = evaluateSceneAuditFindings(
        { ...BASE_LIT_AUDIT, heroViewportWidthRatio: widthRatio },
        "stylized-cel",
        mobaPolicy,
      );
      expect(ok, `widthRatio=${widthRatio}`).toEqual([]);
    }

    // Below 0.055 (0.054) still warns with [0.055, 0.72].
    const belowMin = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.054 },
      "stylized-cel",
      mobaPolicy,
    );
    const belowMinFinding = belowMin.find((f) => f.code === "HERO_FRAMING_OFF");
    expect(belowMinFinding).toMatchObject({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.054 });
    expect(belowMinFinding?.message).toContain("[0.055, 0.72]");

    // Extreme tiny (< 0.04) is STILL blocking!
    const tinyBlocking = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.039 },
      "stylized-cel",
      mobaPolicy,
    );
    expect(tinyBlocking).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "blocking", metric: 0.039 }),
    );

    // Oversized (> 0.72 warning, > 0.85 blocking) and clipped hero are STILL strictly enforced!
    const oversizedWarning = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.73 },
      "stylized-cel",
      mobaPolicy,
    );
    expect(oversizedWarning).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.73 }),
    );

    const oversizedBlocking = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.86 },
      "stylized-cel",
      mobaPolicy,
    );
    expect(oversizedBlocking).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "blocking", metric: 0.86 }),
    );

    const clipped = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.0749, heroClipped: true },
      "stylized-cel",
      mobaPolicy,
    );
    expect(clipped).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "blocking" }),
    );
  });

  it("keeps the default threshold when only the scene report declares an arena camera", () => {
    const normalized = normalizeSceneAuditViewportReport(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", heroViewportWidthRatio: 0.06 },
      "stylized-cel",
      { lighting: "daylight", setting: "land" },
    );
    expect(normalized.cameraStyle).toBe("top-down-arena");
    expect(normalized.defects).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.06 }),
    );

    // Explicit third-person policy overrides scene-declared cameraStyle.
    const overridden = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", heroViewportWidthRatio: 0.06 },
      "stylized-cel",
      { lighting: "daylight", setting: "land", cameraStyle: "third-person" },
    );
    expect(overridden).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.06 }),
    );
  });

  it("auto-recognizes top-down-arena from verified overhead camera pitch when legacy project policy omits cameraStyle (P2-9)", () => {
    const legacyPolicy = { lighting: "daylight" as const, setting: "land" as const };

    // 1. Legacy MOBA with overhead camera (55 deg pitch) & no cameraStyle in policy -> 0 warnings at 0.078!
    const overheadMoba = normalizeSceneAuditViewportReport(
      { ...BASE_LIT_AUDIT, cameraPitchDeg: 55, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      legacyPolicy,
      { sceneId: "starfall-rift-moba" },
    );
    expect(overheadMoba.cameraPitchDeg).toBe(55);
    expect(overheadMoba.defects).toEqual([]);

    // 2. Classic isometric top-down camera (35.264 deg pitch + cameraStyle='top-down-arena') -> 0 warnings at 0.078!
    const isoArena = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", cameraPitchDeg: 35.264, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      legacyPolicy,
    );
    expect(isoArena).toEqual([]);

    // 3. Normal third-person camera (shallow 18 deg pitch, no policy cameraStyle) STILL warns at 0.078!
    const thirdPerson = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraPitchDeg: 18, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      legacyPolicy,
    );
    expect(thirdPerson).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.078 }),
    );

    // 4. Explicit policy.cameraStyle='third-person' STILL overrides even steep cameraPitchDeg!
    const explicitThirdPerson = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", cameraPitchDeg: 58, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      { lighting: "daylight", setting: "land", cameraStyle: "third-person" },
    );
    expect(explicitThirdPerson).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.078 }),
    );

    // 5. Context helper infers top-down-arena from lookSpec / prompt / sceneId cues while defaulting others to third-person.
    expect(resolveEffectiveSceneAuditCameraStyle(undefined, legacyPolicy, { sceneId: "starfall-rift-moba" })).toBe("third-person");
    expect(resolveEffectiveSceneAuditCameraStyle({ cameraStyle: "third-person", cameraPitchDeg: 59 }, legacyPolicy,
      { sceneId: "starfall-rift-moba" })).toBe("third-person");
    expect(resolveEffectiveSceneAuditCameraStyle({ cameraStyle: "top-down-arena", cameraPitchDeg: 31.999 }, legacyPolicy)).toBe("third-person");
    expect(resolveEffectiveSceneAuditCameraStyle(undefined, legacyPolicy, { lookSpecCameraStyle: "top-down-arena" })).toBe("top-down-arena");
    expect(resolveEffectiveSceneAuditCameraStyle(undefined, legacyPolicy, { sceneId: "coastal-drift" })).toBe("third-person");
  });
});
