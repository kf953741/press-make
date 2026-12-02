import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LookPresetIdSchema,
  LookSpecSchema,
  PlaytestEvidenceSchema,
  VisualAssessmentSchema,
  evaluatePromotionGate,
  formatLookSpecPromptBlock,
  formatPlaytestFailureDiagnosisZh,
  getLookSpecForPreset,
  resolveLookSpecForPrompt,
  resolveSceneAuditPolicy,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "./index.js";
import { sha256Hex } from "./node-hash.js";

describe("LookSpec schema & deterministic art-direction routing", () => {
  it.each([
    ["A moonlit cabin in the snowy woods", undefined, "nocturnal", "land"],
    ["3D 月光下的木屋", undefined, "nocturnal", "land"],
    ["A sunlit skiff that races through sea arches", "ocean-skiff-3d", "daylight", "open-water"],
    ["A racer on a sunlit coastal road above the open ocean", "street-racer-3d", "daylight", "land"],
    ["Alpine downhill boarding", "slope-glide-3d", "daylight", "land"],
    ["A desert driving game", "street-racer-3d", "daylight", "land"],
  ] as const)("resolves trusted scene policy for %s", (prompt, archetype, lighting, setting) => {
    const spec = resolveLookSpecForPrompt(prompt, "three-3d");
    expect(spec.presetId).toBe("stylized-cel");
    expect(resolveSceneAuditPolicy(prompt, spec.presetId, archetype)).toEqual({ lighting, setting });
  });

  it("keeps look-spec.ts browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "look-spec.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("routes explicit Godot 3D briefs to godot-forward-plus", () => {
    const byEngine = resolveLookSpecForPrompt("A rainy neon midnight street racer", "godot-4");
    expect(LookSpecSchema.parse(byEngine)).toEqual(byEngine);
    expect(byEngine.presetId).toBe("godot-forward-plus");
    expect(byEngine.iblPreset).toBe("night-city");
    expect(byEngine.postProcess).toEqual({ bloom: true, grade: "aces-clean" });
    expect(byEngine.wetReflections).toBe("ssr-hybrid");
    expect(byEngine.outlines).toBe("none");

    const byPrompt = resolveLookSpecForPrompt("Godot 4 3D alpine gliding adventure");
    expect(byPrompt.presetId).toBe("godot-forward-plus");
    expect(byPrompt.iblPreset).toBe("alpine-day");
    expect(byPrompt.wetReflections).toBe("ibl-only");
  });

  it("routes strong wet-night / neon / cyberpunk / NFS cues to unbound-neon (Route A)", () => {
    for (const prompt of [
      "做一个类似极品飞车的午夜雨夜漂移氮气赛车游戏",
      "A cyberpunk rainy neon city street drift racer",
      "Wet night neon highway supercar chase",
      "NFS midnight street drift with nitro",
    ]) {
      const spec = resolveLookSpecForPrompt(prompt, "three-3d");
      expect(spec.presetId, prompt).toBe("unbound-neon");
      expect(spec.iblPreset).toBe("night-city");
      expect(spec.postProcess).toEqual({ bloom: true, grade: "unbound-lens" });
      expect(spec.outlines).toBe("none");
      expect(spec.wetReflections).toBe("planar-coplanar");
      expect(spec.recommendedArtKit).toContain("hdri/night-city.hdr");
      expect(spec.recommendedArtKit).toContain("models/city_kit.glb");
    }
  });

  it("defaults all other 3D briefs to stylized-cel (Route B) with golden-coast or alpine-day IBL", () => {
    for (const prompt of [
      "做一个在沙海里用风筝滑沙救人的 3D 游戏",
      "3D Mediterranean coastal grand tourer rally",
      "3D clay pottery on a wheel",
      "做一个 3D 水翼竞速游戏，冲过海蚀拱门点亮灯塔",
    ]) {
      const spec = resolveLookSpecForPrompt(prompt, "three-3d");
      expect(spec.presetId, prompt).toBe("stylized-cel");
      expect(spec.iblPreset).toBe("golden-coast");
      expect(spec.postProcess).toEqual({ bloom: true, grade: "warm-anime" });
      expect(spec.outlines).toBe("hero-and-landmarks");
      expect(spec.wetReflections).toBe("ibl-only");
    }

    const alpine = resolveLookSpecForPrompt("3D alpine mountain snowboarding downhill", "three-3d");
    expect(alpine.presetId).toBe("stylized-cel");
    expect(alpine.iblPreset).toBe("alpine-day");
    expect(alpine.recommendedArtKit).toContain("hdri/alpine-day.hdr");
  });

  it("builds valid LookSpecs for all 4 presets and formats prompt blocks with telemetry contract", () => {
    for (const presetId of LookPresetIdSchema.options) {
      const spec = getLookSpecForPreset(presetId);
      expect(LookSpecSchema.parse(spec).presetId).toBe(presetId);
      const block = formatLookSpecPromptBlock(spec);
      expect(block).toContain(`<pressmake-look-spec preset="${presetId}"`);
      expect(block).toContain("postProcessActive");
      expect(block).toContain("iblLoaded");
      expect(block).toContain("foregroundBoxCityRatio");
    }
  });
});

describe("Authoritative Visual Craft Gate in evaluatePromotionGate", () => {
  const digest = sha256Hex("artifact-visual-v1");
  const otherDigest = sha256Hex("artifact-visual-stale");

  const profile: PlaytestProfile = {
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "street-racer-3d",
    viewports: [
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
      { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    ],
    bootTimeoutMs: 14_000,
    requiresWebGL: false,
    requiresPressMakeHook: true,
    mandatoryAssertions: ["boot", "restart"],
    gameplayMode: "generic-interactive",
    defaultSeed: 42,
    defaultSceneId: "main",
  };

  const baseEvidence: PlaytestEvidence = {
    evidenceId: "ev-visual-1",
    artifactDigestHex: digest,
    testSuiteVersion: "2.0.0",
    seed: 42,
    startSceneId: "main",
    gameplayMode: "generic-interactive",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: [
      {
        browserName: "chromium",
        browserVersion: "136.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "desktop",
        viewportWidth: 1280,
        viewportHeight: 720,
      },
      {
        browserName: "chromium",
        browserVersion: "136.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "mobile",
        viewportWidth: 390,
        viewportHeight: 844,
      },
    ],
    assertions: [
      { id: "boot", viewportId: "desktop", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/desktop.png" },
      { id: "restart", viewportId: "desktop", name: "Restart", mandatory: true, passed: true },
      { id: "boot", viewportId: "mobile", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/mobile.png" },
      { id: "restart", viewportId: "mobile", name: "Restart", mandatory: true, passed: true },
    ],
    contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 1200,
    createdAt: "2026-12-02T08:30:00.000Z",
  };

  const passingVisual = VisualAssessmentSchema.parse({
    schemaVersion: 1,
    artifactDigestHex: digest,
    rubricVersion: "visual-craft-v1",
    score0to100: 82,
    verdict: "ship",
    subscores: {
      heroSilhouette: 84,
      worldComposition: 80,
      lightingMaterials: 83,
      artCohesion: 82,
      motionEffects: 80,
      gameplayReadability: 83,
    },
    blockingIssues: [],
    createdAt: "2026-12-02T08:30:01.000Z",
  });

  const expected = {
    artifactDigestHex: digest,
    testSuiteVersion: "2.0.0",
    seed: 42,
    startSceneId: "main",
  };

  it("defaults threshold0to100 to 75 and approves ship verdicts meeting the threshold", () => {
    expect(passingVisual.threshold0to100).toBe(75);
    const decision = evaluatePromotionGate(
      { ...baseEvidence, visualAssessment: passingVisual },
      profile,
      expected,
    );
    expect(decision).toEqual({ promotable: true, reasons: [] });
  });

  it("ignores a self-reported threshold and rejects inconsistent ship verdicts and unknown rubrics", () => {
    const evaluate = (changes: Partial<typeof passingVisual>) =>
      evaluatePromotionGate({ ...baseEvidence, visualAssessment: { ...passingVisual, ...changes } }, profile, expected);
    expect(evaluate({ score0to100: 20, threshold0to100: 10 }).reasons.join(" ")).toContain("below threshold 75/100");
    expect(evaluate({ blockingIssues: ["Hero offscreen"] })).toMatchObject({ promotable: false });
    expect(evaluate({ blockingIssues: ["Hero offscreen"] }).reasons.join(" ")).toContain("Hero offscreen");
    expect(evaluate({ rubricVersion: "candidate-selected-rubric" }).reasons.join(" ")).toContain("rubric mismatch");
  });

  it("blocks promotion when visualAssessment artifactDigestHex mismatches evidence", () => {
    const stale = { ...passingVisual, artifactDigestHex: otherDigest };
    expect(PlaytestEvidenceSchema.safeParse({ ...baseEvidence, visualAssessment: stale }).success).toBe(false);
    const decision = evaluatePromotionGate(
      { ...baseEvidence, visualAssessment: stale },
      profile,
      expected,
    );
    expect(decision.promotable).toBe(false);
    expect(decision.reasons.join(" ")).toMatch(/artifactDigestHex/i);
  });

  it("blocks promotion when visualAssessment verdict is fix_first or rejected, or score < threshold", () => {
    const fixFirst = evaluatePromotionGate(
      {
        ...baseEvidence,
        visualAssessment: {
          ...passingVisual,
          score0to100: 78,
          verdict: "fix_first",
          blockingIssues: ["Foreground city uses plain cubes"],
        },
      },
      profile,
      expected,
    );
    expect(fixFirst.promotable).toBe(false);
    expect(fixFirst.reasons.some((r) => r.includes('verdict "fix_first"'))).toBe(true);
    expect(fixFirst.reasons.some((r) => r.includes("Foreground city uses plain cubes"))).toBe(true);

    const belowThreshold = evaluatePromotionGate(
      {
        ...baseEvidence,
        visualAssessment: {
          ...passingVisual,
          score0to100: 72,
          threshold0to100: 10,
          verdict: "ship",
        },
      },
      profile,
      expected,
    );
    expect(belowThreshold.promotable).toBe(false);
    expect(belowThreshold.reasons.some((r) => r.includes("72/100 is below threshold 75/100"))).toBe(true);

    const diagnosis = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: belowThreshold.reasons,
      evidence: { ...baseEvidence, promotable: false, verificationLevel: "failed" },
    });
    expect(diagnosis.itemsZh.some((line) => line.includes("视觉美术评审"))).toBe(true);
  });
});
