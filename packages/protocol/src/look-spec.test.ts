import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LookPresetIdSchema,
  LookSpecSchema,
  PlaytestEvidenceSchema,
  VisualAssessmentSchema,
  ExperienceProbeSchema,
  evaluatePromotionGate,
  evaluateSceneAuditFindings,
  formatLookSpecPromptBlock,
  formatPlaytestFailureDiagnosisZh,
  getLookSpecForPreset,
  getRecommendedArtKitMaterializeIds,
  resolveBriefFidelityPolicy,
  resolveLookSpecForPrompt,
  resolveProjectSceneAuditPolicy,
  resolveSceneAuditPolicy,
  resolveWorldThemeForPrompt,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "./index.js";
import { sha256Hex } from "./node-hash.js";

describe("LookSpec schema & deterministic art-direction routing", () => {
  it.each([
    ["3D 写实的海上救援，电影级光照，不要卡通。", undefined, "standard-pbr", undefined],
    ["3D AAA 密室逃脱，金属与混凝土，清晰易读", undefined, "standard-pbr", undefined],
    ["3D cyberpunk origami city puzzler with cinematic lighting", undefined, "standard-pbr", "paper"],
    ["3A 画面的 3D 黏土冒险，角色要留下脚印", undefined, "standard-pbr", "clay"],
    ["A PS1-style 3D dungeon puzzler with readable touch controls", undefined, "standard-pbr", "low-poly"],
    ["3D physics puzzle. No cel-shaded visuals, use photorealistic rendering.", undefined, "standard-pbr", undefined],
    ["3D 光影解谜", "月光下的水墨风，不要海岸", "standard-pbr", "painterly"],
    ["3D 卡通卡丁车，3A 画面", undefined, "stylized-cel", undefined],
    ["3D NFS neon street racer with AAA polish", undefined, "unbound-neon", undefined],
    ["3D rooftop platformer. Do not use papercraft. Keep the movement realistic.", undefined, "stylized-cel", undefined],
  ] as const)("keeps cross-genre art intent for %s", (brief, hint, preset, medium) => {
    const spec = resolveLookSpecForPrompt(brief, "three-3d", hint);
    expect(spec.presetId).toBe(preset);
    expect(spec.artMedium).toBe(medium);
    if (preset === "standard-pbr") {
      expect(spec.outlines).toBe("none");
      expect(spec.postProcess.grade).toBe("aces-clean");
      if (medium) expect(getRecommendedArtKitMaterializeIds(spec)).toEqual([`hdri/${spec.iblPreset}`]);
      expect(formatLookSpecPromptBlock(spec)).not.toMatch(/createCelSky|createKitbashDressing|hero_coupe/);
      if (medium) expect(formatLookSpecPromptBlock(spec)).toContain(`artMedium="${medium}"`);
    }
  });

  it("requests matching offline map triples for positively named cinematic surfaces only", () => {
    const spec = resolveLookSpecForPrompt(
      "3D puzzle with cinematic realism. Use concrete and worn steel in a service bay.", "three-3d",
    );
    expect(spec.realisticSurfaceFamilies).toEqual(["concrete", "dark_metal"]);
    expect(getRecommendedArtKitMaterializeIds(spec)).toEqual([
      "hdri/alpine-day",
      "pbr/concrete/diff", "pbr/concrete/nor", "pbr/concrete/rough",
      "pbr/dark_metal/diff", "pbr/dark_metal/nor", "pbr/dark_metal/rough",
    ]);
    expect(spec.recommendedArtKit).toContain("pbr/dark_metal_nor.jpg");
    expect(formatLookSpecPromptBlock(spec)).toContain("normal and roughness maps are linear");
    const negated = resolveLookSpecForPrompt(
      "3D 写实逃脱。不要混凝土，采用磨损钢和玻璃。", "three-3d",
    );
    expect(negated.realisticSurfaceFamilies).toEqual(["dark_metal"]);
    const paper = resolveLookSpecForPrompt(
      "3D papercraft model of a concrete and worn steel service bay.", "three-3d",
    );
    expect(paper).toMatchObject({ artMedium: "paper", presetId: "standard-pbr" });
    expect(getRecommendedArtKitMaterializeIds(paper)).toEqual([`hdri/${paper.iblPreset}`]);
    const unspecified = resolveLookSpecForPrompt("3D cinematic realism rope puzzle.", "three-3d");
    expect(getRecommendedArtKitMaterializeIds(unspecified)).toEqual([`hdri/${unspecified.iblPreset}`]);
  });

  it("keeps the same affirmative lighting in the renderer and persisted audit", () => {
    const prompt = "3D papercraft observatory. No cyberpunk, use moonlit windows and warm task lights.";
    const spec = resolveLookSpecForPrompt(prompt, "three-3d");
    expect(spec).toMatchObject({ presetId: "standard-pbr", artMedium: "paper", iblPreset: "night-city" });
    expect(resolveProjectSceneAuditPolicy(prompt, spec.presetId)).toMatchObject({ artMedium: "paper", lighting: "nocturnal" });
    const noNight = "3D paper sculpture puzzle. Avoid cyberpunk, neon, wet night.";
    expect(resolveProjectSceneAuditPolicy(noNight, "standard-pbr").lighting).toBe("daylight");
  });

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

  it("does not treat an opponent in an original non-racing game as a rival vehicle", () => {
    expect(resolveBriefFidelityPolicy("3D 跟对手比拼光束解谜，电影级写实", "standard-pbr").requiresCohesiveFleet).toBe(false);
    expect(resolveBriefFidelityPolicy("3D 卡丁车，与对手比赛", "stylized-cel").requiresCohesiveFleet).toBe(true);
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

    // Negation handling for Godot IBL and comma-restatement themes.
    const noSnowGodot = resolveLookSpecForPrompt("Godot 4 3D coastal racer. Avoid snow and winter.");
    expect(noSnowGodot.presetId).toBe("godot-forward-plus");
    expect(noSnowGodot.worldTheme).toBe("coastal");
    expect(noSnowGodot.iblPreset).toBe("golden-coast");

    const commaRestate = resolveBriefFidelityPolicy("No beach, use alpine snowboarding", "stylized-cel");
    expect(commaRestate.worldTheme).toBe("alpine");
    expect(commaRestate.excludeCoastalKit).toBe(true);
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

describe("Theme decoupling, BriefFidelityPolicy, and KartRider ExperienceProbe", () => {
  it("decouples non-coastal stylized-cel worlds from coastal_kit and honors explicit coastal & negation cues", () => {
    const kartZh = resolveLookSpecForPrompt("我想要一个类似跑跑卡丁车一样的游戏，画面角色和漂移手感都要一样", "three-3d");
    expect(kartZh.presetId).toBe("stylized-cel");
    expect(kartZh.worldTheme).toBe("cartoon-circuit");
    expect(kartZh.iblPreset).toBe("alpine-day");
    expect(getRecommendedArtKitMaterializeIds(kartZh)).not.toContain("models/coastal_kit");
    expect(getRecommendedArtKitMaterializeIds(kartZh)).not.toContain("pbr/asphalt/diff");

    const kartEn = resolveLookSpecForPrompt("A race like KartRider", "three-3d");
    expect(kartEn.worldTheme).toBe("cartoon-circuit");

    const coastalKart = resolveLookSpecForPrompt("海滨卡丁车漂移赛，沿着地中海海湾跑", "three-3d");
    expect(coastalKart.worldTheme).toBe("coastal");
    expect(getRecommendedArtKitMaterializeIds(coastalKart)).toContain("models/coastal_kit");
    const coastalKartFidelity = resolveBriefFidelityPolicy("海滨卡丁车漂移赛，沿着地中海海湾跑", "stylized-cel");
    expect(coastalKartFidelity.excludeCoastalKit).toBe(false);
    expect(coastalKartFidelity.requiresVisibleDriver).toBe(true);

    const beachKart = resolveLookSpecForPrompt("海边卡丁车", "three-3d");
    expect(beachKart.worldTheme).toBe("coastal");
    expect(resolveBriefFidelityPolicy("海边卡丁车", "stylized-cel").excludeCoastalKit).toBe(false);

    const avoidNeonKart = resolveLookSpecForPrompt(
      "A bright kart racing game. Avoid cyberpunk, neon city and wet night.",
      "three-3d",
    );
    expect(avoidNeonKart.presetId).toBe("stylized-cel");
    expect(avoidNeonKart.worldTheme).toBe("cartoon-circuit");

    const hintNight = resolveLookSpecForPrompt("A calm forest exploration game", "three-3d", "rainy neon night street");
    expect(hintNight.presetId).toBe("unbound-neon");
    const hintNightAudit = resolveProjectSceneAuditPolicy("A calm forest exploration game", hintNight.presetId, "custom-3d-runtime", "moonlit nocturnal forest");
    expect(hintNightAudit.lighting).toBe("nocturnal");

    const noBeachKart = resolveLookSpecForPrompt("不要海边的跑跑卡丁车，做卡通城镇赛道", "three-3d");
    expect(noBeachKart.worldTheme).toBe("cartoon-circuit");
    expect(resolveBriefFidelityPolicy("不要海边的跑跑卡丁车，做卡通城镇赛道", "stylized-cel").excludeCoastalKit).toBe(true);

    const pottery = resolveLookSpecForPrompt("3D clay pottery on a wheel", "three-3d");
    expect(pottery.worldTheme).toBe("daylight-general");
    expect(getRecommendedArtKitMaterializeIds(pottery)).not.toContain("models/coastal_kit");

    expect(resolveWorldThemeForPrompt("A cartoon race", "stylized-cel", "Mediterranean coastal cliffs")).toBe("coastal");
  });

  it("evaluates OFF_BRIEF_THEME_KIT and HERO_OR_FLEET_COHESION with policy-aware severities", () => {
    const policy = resolveProjectSceneAuditPolicy("我想要一个类似跑跑卡丁车一样的游戏", "stylized-cel", "street-racer-3d");
    expect(policy.worldTheme).toBe("cartoon-circuit");
    expect(policy.briefFidelity?.excludeCoastalKit).toBe(true);
    expect(policy.briefFidelity?.requiresVisibleDriver).toBe(true);

    const findings = evaluateSceneAuditFindings(
      {
        probeDetected: true,
        shadowMapEnabled: true,
        activeShadowLightCount: 1,
        visibleShadowCasterCount: 4,
        visibleShadowReceiverCount: 4,
        shadowReceiverDeltaRatio: 0.08,
        unlitOpaqueWorldMeshRatio: 0,
        unlitOpaqueWorldTriangleRatio: 0,
        repeatedPrimitiveDressingInstances: 0,
        texturedWorldSurfaceCount: 4,
        heroViewportWidthRatio: 0.22,
        worldLuminanceSpreadP95P10: 0.4,
        detectedCoastalKitInstances: 6,
        visibleDriverDetected: false,
        rivalPrimitiveBlobCount: 3,
        rivalGlbCount: 0,
      },
      "stylized-cel",
      policy,
    );
    expect(findings.find((f) => f.code === "OFF_BRIEF_THEME_KIT")?.severity).toBe("blocking");
    const driverBlocking = findings.filter((f) => f.code === "HERO_OR_FLEET_COHESION" && f.severity === "blocking");
    expect(driverBlocking).toHaveLength(2); // missing visible driver + primitive rivals under requiresCohesiveFleet

    // Fail-closed when required driver or coastal observation is omitted, and mixed primitive+GLB rivals still block when cohesive fleet is required.
    const omittedFindings = evaluateSceneAuditFindings(
      {
        probeDetected: true,
        shadowMapEnabled: true,
        activeShadowLightCount: 1,
        visibleShadowCasterCount: 4,
        visibleShadowReceiverCount: 4,
        shadowReceiverDeltaRatio: 0.08,
        unlitOpaqueWorldMeshRatio: 0,
        unlitOpaqueWorldTriangleRatio: 0,
        repeatedPrimitiveDressingInstances: 0,
        texturedWorldSurfaceCount: 4,
        heroViewportWidthRatio: 0.22,
        worldLuminanceSpreadP95P10: 0.4,
        rivalPrimitiveBlobCount: 1,
        rivalGlbCount: 2,
      },
      "stylized-cel",
      policy,
    );
    expect(omittedFindings.some((f) => f.code === "OFF_BRIEF_THEME_KIT" && f.severity === "blocking")).toBe(true);
    expect(omittedFindings.filter((f) => f.code === "HERO_OR_FLEET_COHESION" && f.severity === "blocking")).toHaveLength(2);
  });

  it("accepts Shift/Control keys, desktop chords, and mobile multiTap in ExperienceProbeSchema", () => {
    const parsed = ExperienceProbeSchema.parse({
      action: "Hold throttle + steer + ShiftLeft to tap-drift, then tap ArrowUp for mini-turbo",
      expected: "Kart drifts cleanly and triggers mini-turbo",
      desktop: [
        { type: "chord", codes: ["ArrowUp", "ArrowRight", "ShiftLeft"], holdMs: 180 },
        { type: "key", code: "ArrowUp", holdMs: 250 },
        { type: "key", code: "ControlLeft", holdMs: 120 },
      ],
      mobile: [
        { type: "multiTap", points: [{ target: "steer-right" }, { target: "drift" }], holdMs: 200 },
        { type: "tap", at: { target: "boost" } },
      ],
    });
    expect(parsed.desktop).toHaveLength(3);
    expect(parsed.mobile).toHaveLength(2);
  });
});
