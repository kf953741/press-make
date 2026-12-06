import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BoundThreeLookSpecSchema,
  DirectorSpecSchema,
  ExecutionPlanProposalSchema,
  LookPresetIdSchema,
  LookSpecSchema,
  buildBoundThreeLookSpec,
  PlaytestEvidenceSchema,
  VisualAssessmentSchema,
  ExperienceProbeSchema,
  buildDirectorPromptEnhancerMessages,
  evaluatePromotionGate,
  evaluateSceneAuditFindings,
  formatDirectorSpecPromptBlock,
  formatLookSpecPromptBlock,
  formatPlaytestFailureDiagnosisZh,
  getLookSpecForPreset,
  getRecommendedArtKitMaterializeIds,
  requiresVisualCraft,
  resolveBriefFidelityPolicy,
  resolveCameraStyleForPrompt,
  resolveLookSpecForPrompt,
  resolveProjectSceneAuditPolicy,
  resolveSceneAuditPolicy,
  resolveWorldThemeForPrompt,
  SceneAuditCameraStyleSchema,
  shouldAutoEnhancePrompt,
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

  it("builds valid LookSpecs for all 5 presets and formats prompt blocks with telemetry contract", () => {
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

describe("Pixel Diorama 3D LookSpec routing & Director Production Specification", () => {
  it("routes 3D pixel-art / voxel diorama cues to pixel-diorama-3d while keeping plain miniature diorama on standard-pbr", () => {
    const enTennis = resolveLookSpecForPrompt("3D pixel-art diorama of a tennis stadium", "three-3d");
    expect(enTennis.presetId).toBe("pixel-diorama-3d");
    expect(enTennis.postProcess).toEqual({ bloom: false, grade: "pixel-diorama" });
    expect(enTennis.outlines).toBe("depth-pixel");
    expect(enTennis.wetReflections).toBe("ibl-only");
    expect(getRecommendedArtKitMaterializeIds(enTennis)).toEqual([`hdri/${enTennis.iblPreset}`]);
    const enBlock = formatLookSpecPromptBlock(enTennis);
    expect(enBlock).toContain('<pressmake-look-spec preset="pixel-diorama-3d"');
    expect(enBlock).toContain("@pressmake/three-runtime/pixel-diorama");
    expect(enBlock).toContain("createPixelDioramaPipeline");
    expect(enBlock).toContain("createCutawayController");

    const zhIsland = resolveLookSpecForPrompt("做一个像素微缩 3D 浮空岛竞技场", "three-3d");
    expect(zhIsland.presetId).toBe("pixel-diorama-3d");
    expect(zhIsland.postProcess).toEqual({ bloom: false, grade: "pixel-diorama" });
    expect(zhIsland.outlines).toBe("depth-pixel");

    // Plain miniature diorama without pixel/voxel cues must still route to standard-pbr with artMedium="diorama".
    const plainDiorama = resolveLookSpecForPrompt("A 3D miniature diorama of a wooden alpine train village", "three-3d");
    expect(plainDiorama.presetId).toBe("standard-pbr");
    expect(plainDiorama.artMedium).toBe("diorama");
    expect(plainDiorama.outlines).toBe("none");
    expect(plainDiorama.postProcess.grade).toBe("aces-clean");
  });

  it("enforces visual craft for pixel-diorama-3d while treating primitive voxel slabs as warning and allowing vertex-colored palettes", () => {
    expect(requiresVisualCraft({ lookPreset: "pixel-diorama-3d" })).toBe(true);
    const sunlitPixelFindings = evaluateSceneAuditFindings(
      {
        probeDetected: true,
        shadowMapEnabled: true,
        activeShadowLightCount: 1,
        visibleShadowCasterCount: 6,
        visibleShadowReceiverCount: 4,
        shadowReceiverDeltaRatio: 0.06,
        unlitOpaqueWorldMeshRatio: 0,
        unlitOpaqueWorldTriangleRatio: 0,
        repeatedPrimitiveDressingInstances: 32,
        texturedWorldSurfaceCount: 0,
        heroViewportWidthRatio: 0.24,
        heroClipped: false,
        worldLuminanceSpreadP95P10: 0.42,
      },
      "pixel-diorama-3d",
      { lighting: "daylight", setting: "land" },
    );
    expect(sunlitPixelFindings.some((f) => f.severity === "blocking")).toBe(false);
    expect(sunlitPixelFindings.find((f) => f.code === "PRIMITIVE_DRESSING_SPAM")?.severity).toBe("warning");
    expect(sunlitPixelFindings.some((f) => f.code === "UNTEXTURED_WORLD_SURFACES")).toBe(false);

    const shadowlessPixelFindings = evaluateSceneAuditFindings(
      {
        probeDetected: true,
        shadowMapEnabled: false,
        activeShadowLightCount: 0,
        visibleShadowCasterCount: 0,
        visibleShadowReceiverCount: 0,
        unlitOpaqueWorldMeshRatio: 0,
        unlitOpaqueWorldTriangleRatio: 0,
        repeatedPrimitiveDressingInstances: 0,
        texturedWorldSurfaceCount: 0,
        worldLuminanceSpreadP95P10: 0.4,
      },
      "pixel-diorama-3d",
      { lighting: "daylight", setting: "land" },
    );
    expect(shadowlessPixelFindings.some((f) => f.code === "SHADOWLESS_SUNLIT_WORLD" && f.severity === "blocking")).toBe(true);
  });

  it("accepts unthrottled (>10,000 char) DirectorSpec payloads and formats every section cleanly", () => {
    const longOpening = "Opening frame camera framing with sunlit terrace, moving cable car, and portrait safe framing. ".repeat(45);
    const longPalette = "Cobalt sky #2563EB, warm golden sunlight #FDE68A, luminous indigo shadows #312E81, terracotta roof #C2410C. ".repeat(40);
    const longFeel = "Acceleration 24m/s^2, tap-drift slip 0.48rad, scarf inertia lag 0.14s, unified ContactBus surface table. ".repeat(45);
    const longContract = "Right-handed +Y up, -Z forward, fixed 1/60s simulation step decoupled from presentation layer. ".repeat(40);
    const parsed = DirectorSpecSchema.parse({
      openingShot: longOpening,
      paletteAndLighting: longPalette,
      landmarksAndLife: [
        "Sunlit terracotta lighthouse with rotating beam",
        "Animated coastal tram gliding along the viaduct",
      ],
      distinctSilhouettes: [
        "Hero surfer with fluttering crimson scarf and broad shoulder pack",
        "Rival twin-hull interceptor with amber dorsal fin",
      ],
      feelAndSecondaryMotion: longFeel,
      moduleContract: longContract,
      verificationChecklist: [
        "Hero silhouette stays inside 9:16 mobile portrait safe bounds during full steer",
        "Helmet never clips through cockpit canopy on hard landings",
        "All 3 checkpoints increment lap counter cleanly after full loop",
        "Near cutaway stand lifts smoothly without occluding the court",
        "Attract-mode camera orbits live moving world without auto-driving post-Start",
      ],
    });

    const totalChars =
      (parsed.openingShot?.length ?? 0) +
      (parsed.paletteAndLighting?.length ?? 0) +
      (parsed.feelAndSecondaryMotion?.length ?? 0) +
      (parsed.moduleContract?.length ?? 0);
    expect(totalChars).toBeGreaterThan(10_000);
    expect(parsed.openingShot).toBe(longOpening.trim());

    const block = formatDirectorSpecPromptBlock(parsed);
    expect(block).toContain("[Director Production Specification — MUST HONOR]");
    expect(block).toContain("Opening Shot (First 2 Seconds):");
    expect(block).toContain("Palette & Lighting:");
    expect(block).toContain("Landmarks & Living World:");
    expect(block).toContain("Distinct Silhouettes & Hero Back Details:");
    expect(block).toContain("Feel, Physics & Secondary Motion:");
    expect(block).toContain("Module Contract:");
    expect(block).toContain("Game-Specific Verification Checklist:");
    expect(block).toContain(longOpening.trim());

    expect(formatDirectorSpecPromptBlock(undefined)).toBe("");
    expect(formatDirectorSpecPromptBlock(DirectorSpecSchema.parse({}))).toBe("");

    // ExecutionPlanProposalSchema accepts full directorSpec and up to 16 steps.
    const plan = ExecutionPlanProposalSchema.parse({
      planId: "plan-dir-1",
      title: "Full Director Spec Game Plan",
      summary: "Summary ".repeat(400),
      directorSpec: parsed,
      steps: Array.from({ length: 16 }, (_, idx) => ({
        id: `s${idx + 1}`,
        title: `Step ${idx + 1}`,
        detail: `Detailed execution contract for step ${idx + 1}`,
      })),
      prompt: "Creator prompt ".repeat(800),
      baseSourceRev: "a".repeat(64),
      baseRevision: 0,
      createdAt: "2026-12-03T12:00:00.000Z",
    });
    expect(plan.steps).toHaveLength(16);
    expect(plan.directorSpec?.openingShot).toBe(longOpening.trim());
  });

  it("builds Director Prompt Enhancer messages with no low length cap and explicit anti-single-HTML guardrails", () => {
    const zhMsgs = buildDirectorPromptEnhancerMessages({
      rawPrompt: "做一个 3D 像素微缩网球场对打游戏，有观众席和发球落点反馈",
      engineId: "three-3d",
      projectName: "Pixel Court 3D",
      lookPreset: "pixel-diorama-3d",
      worldTheme: "daylight-general",
    });
    expect(zhMsgs.systemPrompt).toContain("NO ARTIFICIAL LENGTH LIMIT");
    expect(zhMsgs.systemPrompt).toContain("Simplified Chinese");
    expect(zhMsgs.systemPrompt).toContain("NEVER ask for 'one single self-contained HTML file'");
    expect(zhMsgs.systemPrompt).toContain("Three.js r128 from cdnjs");
    expect(zhMsgs.systemPrompt).toContain("pixel-diorama");
    expect(zhMsgs.systemPrompt).toContain("GAME-SPECIFIC VERIFICATION CHECKLIST");
    expect(zhMsgs.userPrompt).toContain("Project Name: Pixel Court 3D");
    expect(zhMsgs.userPrompt).toContain("Bound Look Preset: pixel-diorama-3d");
    expect(zhMsgs.userPrompt).toContain("做一个 3D 像素微缩网球场对打游戏");

    const enMsgs = buildDirectorPromptEnhancerMessages({
      rawPrompt: "A poetic mirror-water glider adventure across lantern lagoons",
      engineId: "three-3d",
      lookPreset: "stylized-cel",
    });
    expect(enMsgs.systemPrompt).toContain("English");
    expect(enMsgs.systemPrompt).toContain("NO ARTIFICIAL LENGTH LIMIT");
    expect(enMsgs.systemPrompt).not.toMatch(/limit(?:ed)?\s+to\s+\d+\s+(?:words|chars)/i);
    expect(enMsgs.userPrompt).toContain("A poetic mirror-water glider adventure across lantern lagoons");
  });

  it("auto-enhance heuristic targets short unstructured prompts and skips long or structured specs", () => {
    expect(shouldAutoEnhancePrompt("做一个 3D 卡通卡丁车漂移游戏")).toBe(true);
    expect(shouldAutoEnhancePrompt("Make a cozy voxel bakery sim with rain outside")).toBe(true);
    expect(shouldAutoEnhancePrompt("")).toBe(false);
    expect(shouldAutoEnhancePrompt("   ")).toBe(false);
    expect(shouldAutoEnhancePrompt("很长很详细的制作规格：".repeat(30))).toBe(false);
    expect(shouldAutoEnhancePrompt("## 首帧镜头\n阳光海岸赛道")).toBe(false);
    expect(shouldAutoEnhancePrompt("首帧镜头与活世界开场：镜头推近卡丁车")).toBe(false);
    expect(
      shouldAutoEnhancePrompt("详细需求：\n- 第一点\n- 第二点\n- 第三点\n- 第四点"),
    ).toBe(false);
  });

  it("keeps director detail while limiting inferred kart content to one first playable brief", () => {
    const rawPrompt = "做一款 3D 卡丁车，使用原创角色，明确要三条赛道，不要海边。";
    const auto = buildDirectorPromptEnhancerMessages({
      rawPrompt, engineId: "three-3d", scope: "first-playable",
    });
    expect(auto.userPrompt).toContain(rawPrompt);
    expect(auto.systemPrompt).toContain("Honor explicit scope, art and gameplay requirements");
    expect(auto.systemPrompt).toContain("NO ARTIFICIAL LENGTH LIMIT");
    expect(auto.systemPrompt).toContain("ART DIRECTION, PALETTE & LIGHTING");
    expect(auto.systemPrompt).toContain("drift → charge → exit boost");
    expect(auto.systemPrompt).toContain("optional follow-up");
    expect(auto.systemPrompt).toContain("If rivals are in scope");
    expect(auto.systemPrompt).toContain("AI actors in the current scope");
    expect(auto.systemPrompt).not.toContain("3–6 unmistakable landmarks");

    const craft = buildDirectorPromptEnhancerMessages({
      rawPrompt: "固定镜头下转动陶轮捏陶", engineId: "three-3d", scope: "first-playable",
    });
    expect(craft.systemPrompt).toContain("a legible close view");
    expect(craft.systemPrompt).not.toContain("KART FIRST PLAYABLE");
    expect(buildDirectorPromptEnhancerMessages({ rawPrompt }).systemPrompt).not.toContain("FIRST PLAYABLE SCOPE");
  });
});

describe("BoundThreeLookSpecSchema & buildBoundThreeLookSpec for original 3D prompts", () => {
  it.each([
    "雨后晴天彩虹赛道",
    "雨后彩虹花园",
    "雨后在屋顶给亮灯的窗口送信，白天阳光灿烂",
    "3D 月面日出，驾驶月球车送货",
    "A sunny city after rain, deliver flowers past illuminated windows.",
    "A lunar New Year arcade lantern puzzle",
    "在亮灯的窗口边修理黄铜座钟",
  ])("keeps daylight and daylight IBL for %s", prompt => {
    const bound = buildBoundThreeLookSpec({ prompt });
    expect(bound.lighting).toBe("daylight");
    expect(bound.iblPreset).not.toBe("night-city");
    expect(resolveLookSpecForPrompt(prompt, "three-3d").iblPreset).toBe(bound.iblPreset);
  });

  it("honors the creator's lighting direction and the trusted policy", () => {
    expect(buildBoundThreeLookSpec({ prompt: "雨后彩虹花园", artDirectionHint: "月光夜景" }))
      .toMatchObject({ lighting: "nocturnal", iblPreset: "night-city" });
    expect(buildBoundThreeLookSpec({ prompt: "午夜屋顶送信", artDirectionHint: "晴天光照" }).lighting)
      .toBe("daylight");
    expect(buildBoundThreeLookSpec({
      prompt: "midnight street racing",
      sceneAuditPolicy: { lighting: "daylight", setting: "land" },
    })).toMatchObject({ lighting: "daylight", iblPreset: "golden-coast" });
  });

  it("builds accurate BoundThreeLookSpec values for rooftop-post, clay-wheel, glass-clock, and moon-rover from evals/generation/cases.json", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const casesPath = path.resolve(dir, "../../../evals/generation/cases.json");
    const cases = JSON.parse(await readFile(casesPath, "utf8")) as Array<{ id: string; prompt: string }>;
    const promptById = (id: string) => {
      const found = cases.find((entry) => entry.id === id);
      expect(found, `Missing case ${id}`).toBeDefined();
      return found!.prompt;
    };

    const clayWheel = buildBoundThreeLookSpec({ prompt: promptById("clay-wheel") });
    expect(BoundThreeLookSpecSchema.parse(clayWheel)).toEqual(clayWheel);
    expect(clayWheel).toMatchObject({
      schemaVersion: 1,
      presetId: "standard-pbr",
      artMedium: "clay",
      lighting: "daylight",
      setting: "land",
      worldTheme: "daylight-general",
      outlines: "none",
      postProcess: { bloom: true, grade: "aces-clean" },
    });

    const rooftopPost = buildBoundThreeLookSpec({ prompt: promptById("rooftop-post") });
    expect(BoundThreeLookSpecSchema.parse(rooftopPost)).toEqual(rooftopPost);
    expect(rooftopPost).toMatchObject({
      schemaVersion: 1,
      lighting: "nocturnal",
      iblPreset: "night-city",
      setting: "land",
    });

    const glassClock = buildBoundThreeLookSpec({ prompt: promptById("glass-clock") });
    expect(BoundThreeLookSpecSchema.parse(glassClock)).toEqual(glassClock);
    expect(glassClock).toMatchObject({
      schemaVersion: 1,
      presetId: "stylized-cel",
      iblPreset: "golden-coast",
      lighting: "daylight",
      setting: "land",
      worldTheme: "daylight-general",
    });

    const moonRover = buildBoundThreeLookSpec({ prompt: promptById("moon-rover") });
    expect(BoundThreeLookSpecSchema.parse(moonRover)).toEqual(moonRover);
    expect(moonRover).toMatchObject({
      schemaVersion: 1,
      lighting: "nocturnal",
      iblPreset: "night-city",
      setting: "land",
    });

    const blankDefault = buildBoundThreeLookSpec({});
    expect(BoundThreeLookSpecSchema.parse(blankDefault)).toEqual(blankDefault);
    expect(blankDefault).toMatchObject({
      schemaVersion: 1,
      presetId: "stylized-cel",
      iblPreset: "golden-coast",
      lighting: "daylight",
      setting: "land",
    });

    expect(
      BoundThreeLookSpecSchema.safeParse({ ...blankDefault, unexpectedKey: true }).success,
    ).toBe(false);
  });

  it("recognizes MOBA / top-down arena prompts and emits cameraStyle='top-down-arena' without breaking existing prompts", () => {
    expect(SceneAuditCameraStyleSchema.options).toEqual(["third-person", "top-down-arena"]);

    for (const prompt of [
      "做一个类《王者荣耀》3D MOBA 俯视角中路竞技游戏",
      "王者峡谷·星辰对决，3D 推塔中路竞技",
      "3D 峡谷英雄对战，带兵线和防御塔",
      "3D 俯视角竞技场格斗",
      "A 3D top-down arena hero brawler with lane minions",
      "Build a 3D hero arena MOBA with skill shots",
    ]) {
      expect(resolveCameraStyleForPrompt(prompt), prompt).toBe("top-down-arena");
      const spec = resolveLookSpecForPrompt(prompt, "three-3d");
      expect(LookSpecSchema.parse(spec)).toEqual(spec);
      expect(spec.cameraStyle, prompt).toBe("top-down-arena");
      expect(spec.cameraHint).toContain("0.055");
      expect(spec.worldTheme).toBe("daylight-general");
      expect(getRecommendedArtKitMaterializeIds(spec)).not.toContain("models/coastal_kit");

      const policy = resolveProjectSceneAuditPolicy(prompt, spec.presetId, "custom-3d-runtime");
      expect(policy.cameraStyle, prompt).toBe("top-down-arena");
      expect(policy.lighting).toBe("daylight");
      expect(policy.setting).toBe("land");

      const bound = buildBoundThreeLookSpec({ prompt });
      expect(BoundThreeLookSpecSchema.parse(bound)).toEqual(bound);
      expect(bound.cameraStyle, prompt).toBe("top-down-arena");

      const block = formatLookSpecPromptBlock(spec);
      expect(block).toContain('cameraStyle="top-down-arena"');
      expect(block).toContain("@pressmake/three-runtime/camera (createTopDownCamera)");
    }

    // Respects artDirectionHint camera style and realistic PBR MOBA combinations.
    const hinted = resolveLookSpecForPrompt("3D 写实英雄对战", "three-3d", "top-down-arena");
    expect(hinted.presetId).toBe("standard-pbr");
    expect(hinted.cameraStyle).toBe("top-down-arena");
    expect(resolveSceneAuditPolicy("3D 写实英雄对战", hinted.presetId, undefined, "top-down-arena")).toEqual({
      lighting: "daylight",
      setting: "land",
      cameraStyle: "top-down-arena",
    });

    // Explicit policy cameraStyle propagates into buildBoundThreeLookSpec even without MOBA words in prompt.
    const explicitPolicyBound = buildBoundThreeLookSpec({
      prompt: "3D fantasy duel",
      sceneAuditPolicy: { lighting: "daylight", setting: "land", cameraStyle: "top-down-arena" },
    });
    expect(explicitPolicyBound.cameraStyle).toBe("top-down-arena");

    // Negated MOBA / top-down arena clauses must NOT trigger top-down-arena cameraStyle.
    for (const negated of [
      "不要 MOBA，不要俯视角竞技，做一个第三人称赛车",
      "Avoid top-down arena and MOBA. Make a 3rd-person rally game.",
      "做一个像素微缩 3D 浮空岛竞技场",
      "驾驶山地车穿越峡谷",
      "A sword-fighting game in a combat arena",
      "A third-person MOBA with shoulder-camera aiming",
    ]) {
      expect(resolveCameraStyleForPrompt(negated), negated).toBeUndefined();
      expect(resolveLookSpecForPrompt(negated, "three-3d").cameraStyle, negated).toBeUndefined();
      expect(resolveSceneAuditPolicy(negated, "stylized-cel").cameraStyle, negated).toBeUndefined();
    }
    expect(resolveCameraStyleForPrompt("A lane pushing MOBA", "over-the-shoulder camera")).toBeUndefined();
  });
});
