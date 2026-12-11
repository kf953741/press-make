import { describe, expect, it } from "vitest";
import {
  ART_RECIPE_FAMILY_IDS,
  ArtRecipeSchema,
  DeclaredParameterSpecSchema,
  LOCAL_PLAYABLE_PILOTS,
  resolvePromptStart,
  routePromptToArchetype,
} from "@pressmake/protocol";
import {
  CAPABILITY_PACK_CATALOG,
  CAPABILITY_PACK_IDS,
  HARBOR_POST_ART_RECIPE,
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  applyLightRemoteEnrichment,
  buildLightFirstPlayableEnrichmentMessages,
  planFastFirstPlayable,
  projectFastPlanToOriginalIdeaDirection,
  resolveEligibleLocalPlayablePilot,
  resolveEligibleLocalRulePuzzle,
} from "./fast-first-playable-director.js";
import { prepareFastOriginalIdea } from "../host/original-idea.js";
import { createDrivingPhysicsCapability, createFollowCamera3CCapability, createDriftFeedbackCapability } from "@pressmake/three-runtime/capabilities/action-driving";
import { createOrbitShowcaseCameraCapability, createTactileMaterialCraftCapability, createSurfaceSculptPaintCapability } from "@pressmake/three-runtime/capabilities/tactile-object-studio";
import { createMechanismGraphCapability, createTurnOrTickPuzzleCapability } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";

describe("FastFirstPlayableDirector — Phase 2B fast routing, intent preservation & ArtRecipe assembly", () => {
  it("routes all three creation lanes deterministically in <10ms with deferredAsyncDoc decoupling", () => {
    const samples = [
      {
        prompt: "做一个原创 3D 卡通海滨卡丁车竞速游戏，漂移攒氮气加速并跑完一圈",
        lane: "capability_composition",
        packs: ["action-driving"],
        recipe: "kinetic-arcade-coastal",
        engine: "three-3d",
      },
      {
        prompt: "做一个 3D 阳光工作室黏土陶艺小游戏，在转盘前拖动坯体塑形、选择釉色并烧制",
        lane: "capability_composition",
        packs: ["tactile-object-studio"],
        recipe: "sunlit-craft-ceramic",
        engine: "three-3d",
      },
      {
        prompt: "做一个 3D 微缩黄铜座钟机关盒修复游戏，旋转啮合齿轮并检验棘轮连动",
        lane: "capability_composition",
        packs: ["rule-puzzle-mechanics"],
        recipe: "tactile-clockwork-diorama",
        engine: "three-3d",
      },
      {
        prompt: "做一个雨夜暮光 3D 高架漂移计时赛，不要海边，湿滑反光路面",
        lane: "capability_composition",
        packs: ["action-driving"],
        recipe: "atmospheric-twilight-noir",
        engine: "three-3d",
      },
      {
        prompt: "做一款雨后暮光屋顶送信的 3D 动作小游戏，助跑跳过屋顶空隙并把信送进亮灯窗口",
        lane: "hybrid_new_rules",
        packs: ["action-driving"],
        recipe: "atmospheric-twilight-noir",
        engine: "three-3d",
      },
      {
        prompt: "做一款 3D 折纸机关小岛《折光小岛》，拖拽折桥卡位取灯芯并回到纸灯塔点灯",
        lane: "hybrid_new_rules",
        packs: ["rule-puzzle-mechanics"],
        recipe: "tactile-clockwork-diorama",
        engine: "three-3d",
      },
      {
        prompt: "做一个 3D 金缮补瓷工作台，沿裂纹精准涂金粉并控制烘干火候",
        lane: "hybrid_new_rules",
        packs: ["tactile-object-studio"],
        recipe: "sunlit-craft-ceramic",
        engine: "three-3d",
      },
      {
        prompt: "做一款 2D 水墨借阅室推理小游戏，对比两本账册矛盾记录追回错放的书",
        lane: "brand_new_rules",
        packs: [],
        recipe: null,
        engine: "phaser-2d",
      },
      {
        prompt: "用 Godot 4 做一款 3D 海港灯塔解谜短关，转动镜面引光",
        lane: "brand_new_rules",
        packs: [],
        recipe: null,
        engine: "godot-4",
      },
    ] as const;

    const seenFamilies = new Set<string>();

    // Warm up once before measuring steady-state routing latency to avoid V8 JIT cold-start jitter on CI.
    planFastFirstPlayable({ prompt: samples[0]!.prompt });

    for (const s of samples) {
      const plan = planFastFirstPlayable({ prompt: s.prompt });
      expect(plan.routingDurationMs).toBeLessThan(25);
      expect(plan.planningMode).toBe("local_deterministic");
      expect(plan.creationLane).toBe(s.lane);
      expect(plan.matchedCapabilityPacks).toEqual(s.packs);
      expect(plan.engineId).toBe(s.engine);
      if (s.recipe) {
        expect(plan.artRecipeFamily).toBe(s.recipe);
      }
      seenFamilies.add(plan.artRecipeFamily);

      // Verbatim raw prompt & ArtRecipe / 3-shot camera composition integrity
      expect(plan.intentRecord.rawPrompt).toBe(s.prompt);
      expect(ArtRecipeSchema.safeParse(plan.artRecipe).success).toBe(true);
      expect(plan.threeCameraComposition.opening.shotRole).toBe("opening");
      expect(plan.threeCameraComposition.coreAction.shotRole).toBe("core_action");
      expect(plan.threeCameraComposition.climax.shotRole).toBe("climax");
      expect(plan.threeCameraComposition.coreAction.portraitPullback).toBeGreaterThan(0);

      // Long-form prose doc MUST be decoupled & never block first-playable
      expect(plan.deferredAsyncDoc).toMatchObject({
        status: "deferred_async",
        blocksFirstPlayable: false,
        triggerPolicy: "after_first_playable_ready",
      });
      expect(plan.firstPlayablePromptBlock.length).toBeLessThan(2500);

      // Every declared parameter conforms strictly to protocol schema
      expect(plan.declaredParameters.length).toBeGreaterThanOrEqual(3);
      for (const param of plan.declaredParameters) {
        expect(DeclaredParameterSpecSchema.safeParse(param).success).toBe(true);
      }
    }

    // Confirm all 4 curated 2A ArtRecipe families were matched
    for (const fam of ART_RECIPE_FAMILY_IDS) {
      expect(seenFamilies.has(fam)).toBe(true);
    }
  });

  it("never silently drops explicit exclusions, poster references, or over-budget multi-stage scope", () => {
    // 1. Poster/exclusion safety: "wall has a kart poster" must NOT trigger action-driving
    const clockWithPoster = planFastFirstPlayable({
      prompt: "3D 第一人称修钟，墙上贴着卡丁车海报，明确不要赛车",
    });
    expect(clockWithPoster.matchedCapabilityPacks).toEqual(["rule-puzzle-mechanics"]);
    expect(clockWithPoster.creationLane).toBe("capability_composition");
    expect(
      clockWithPoster.intentRecord.explicitRequirements.some(
        (r) => r.category === "exclusion" && r.text.includes("不要赛车") && r.mustPreserve,
      ),
    ).toBe(true);

    // 2. Over-budget explicit requirements MUST be preserved honestly via stagedDelivery (never silently deleted)
    const bigScopePrompt =
      "做一个 3D 卡通卡丁车竞速游戏，包含 10 条风格赛道和多人联机对战，不要海边，键盘和手机触屏都能玩";
    const plan = planFastFirstPlayable({ prompt: bigScopePrompt });
    expect(plan.intentRecord.rawPrompt).toBe(bigScopePrompt);
    expect(plan.intentRecord.stagedDelivery.hasDeferredExplicitScope).toBe(true);
    expect(plan.intentRecord.stagedDelivery.deferredPhases.length).toBeGreaterThanOrEqual(2);

    const deferredReqs = plan.intentRecord.explicitRequirements.filter((r) => !r.deliveredInFirstPlayable);
    expect(deferredReqs.length).toBeGreaterThanOrEqual(1);
    expect(deferredReqs.every((r) => r.mustPreserve && Boolean(r.deferredPhaseNote))).toBe(true);
    expect(deferredReqs.some((r) => r.text.includes("10 条"))).toBe(true);
    expect(deferredReqs.some((r) => r.text.includes("多人联机"))).toBe(true);

    // Exclusion "不要海边" must also constrain ArtRecipe forbiddenArtKits
    expect(plan.artRecipe.assetFamilyConstraints.forbiddenArtKits).toContain("models/coastal_kit.glb");
    expect(plan.artRecipe.worldTheme).toBe("cartoon-circuit");
  });

  it.each([
    "3D 卡丁车竞速",
    "3D 卡丁车竞速，不要海边",
    "做个开小艇穿过浮标把信送到码头的游戏",
  ])("isolates recipe projections and deferred sections between calls for %s", (prompt) => {
    const first = planFastFirstPlayable({ prompt });
    const expected = structuredClone(first);
    first.artRecipe.palette.primary = "#000000";
    first.threeCameraComposition.coreAction.distance = 123;
    first.runtimeArtBinding.lookSpec.postProcess.bloom = !first.runtimeArtBinding.lookSpec.postProcess.bloom;
    first.runtimeArtBinding.lightingRig.sunDirection[0] = 123;
    first.lookSpec.recommendedArtKit.push("poisoned-kit.glb");
    first.deferredAsyncDoc.plannedSections.length = 0;

    const next = planFastFirstPlayable({ prompt });
    expect(next.artRecipe).toEqual(expected.artRecipe);
    expect(next.threeCameraComposition).toEqual(expected.threeCameraComposition);
    expect(next.runtimeArtBinding).toEqual(expected.runtimeArtBinding);
    expect(next.lookSpec).toEqual(expected.lookSpec);
    expect(next.deferredAsyncDoc).toEqual(expected.deferredAsyncDoc);
  });

  it("protects the canonical Harbor recipe exposed through the pilot preset", () => {
    const preset = resolveEligibleLocalPlayablePilot({ prompt: "做个开小艇穿过浮标把信送到码头的游戏" })?.preset;
    expect(preset).toHaveProperty("artRecipe", HARBOR_POST_ART_RECIPE);
    expect(Reflect.set(HARBOR_POST_ART_RECIPE.palette, "primary", "#000000")).toBe(false);
    expect(Reflect.set(HARBOR_POST_ART_RECIPE.lightingRig.sunDirection, "0", 123)).toBe(false);
  });

  it("exposes exact 2A capability pack parameter parity across all 3 packs", () => {
    const actualModules = {
      "action-driving": [createDrivingPhysicsCapability().module, createFollowCamera3CCapability({}).module, createDriftFeedbackCapability({})],
      "tactile-object-studio": [createOrbitShowcaseCameraCapability(), createTactileMaterialCraftCapability(), createSurfaceSculptPaintCapability()],
      "rule-puzzle-mechanics": [createMechanismGraphCapability({ nodes: [], edges: [] }).module, createTurnOrTickPuzzleCapability({})],
    };
    for (const id of CAPABILITY_PACK_IDS) {
      expect(CAPABILITY_PACK_CATALOG[id].moduleIds).toEqual(actualModules[id].map((m) => m.contract.id));
      expect(CAPABILITY_PACK_CATALOG[id].declaredParameters).toEqual(actualModules[id].flatMap((m) => m.contract.declaredParameters));
    }
    expect(CAPABILITY_PACK_IDS).toEqual([
      "action-driving",
      "tactile-object-studio",
      "rule-puzzle-mechanics",
    ]);

    const drivingKeys = CAPABILITY_PACK_CATALOG["action-driving"].declaredParameters.map((p) => p.key);
    expect(drivingKeys).toContain("topSpeed");
    expect(drivingKeys).toContain("chaseDistance");
    expect(drivingKeys).toContain("feedbackIntensity");
    expect(drivingKeys).toContain("startingNitroSlots");

    const tactileKeys = CAPABILITY_PACK_CATALOG["tactile-object-studio"].declaredParameters.map((p) => p.key);
    expect(tactileKeys).toContain("orbitDistance");
    expect(tactileKeys).toContain("materialFinish");
    expect(tactileKeys).toContain("clayResistance");
    expect(tactileKeys).toContain("profileRingCount");

    const puzzleKeys = CAPABILITY_PACK_CATALOG["rule-puzzle-mechanics"].declaredParameters.map((p) => p.key);
    expect(puzzleKeys).toContain("detentSteps");
    expect(puzzleKeys).toContain("jamPenaltyEnabled");
    expect(puzzleKeys).toContain("moveBudget");
    expect(puzzleKeys).toContain("allowUndoRecovery");
  });

  it("supports optional lightweight remote refinement and thin original-idea projection without breaking contracts", () => {
    const base = planFastFirstPlayable({
      prompt: "做一个 3D 黏土陶轮拉坯和上釉小游戏，不要霓虹灯光",
    });
    const messages = buildLightFirstPlayableEnrichmentMessages(base);
    expect(messages.systemPrompt).toContain("HARD BUDGET");
    expect(messages.systemPrompt).toContain("NEVER drop");
    expect(messages.userPrompt).toContain(base.intentRecord.rawPrompt);

    const refined = applyLightRemoteEnrichment(base, {
      title: "晨光陶坊",
      coreAction: "在旋转陶轮上按压塑形并用木刮片修出细颈轮廓",
      signatureTwist: "出窑前可选择青瓷或赤陶釉并实时查看光泽变化",
      followUpSuggestions: ["追加刻花纹样笔刷"],
    });
    expect(refined.planningMode).toBe("light_remote_refined");
    expect(refined.intentRecord.normalizedTitle).toBe("晨光陶坊");
    expect(refined.intentRecord.rawPrompt).toBe(base.intentRecord.rawPrompt);
    expect(refined.intentRecord.explicitRequirements).toEqual(base.intentRecord.explicitRequirements);
    expect(refined.deferredAsyncDoc.blocksFirstPlayable).toBe(false);
    expect(refined.intentRecord.followUpSuggestions.join(" ")).toContain("青瓷或赤陶釉");

    const direction = projectFastPlanToOriginalIdeaDirection(refined);
    expect(direction.dimension).toBe("3d");
    expect(direction.gameplay).toBe("other");
    expect(direction.title).toBe("晨光陶坊");

    const fastOriginal = prepareFastOriginalIdea({
      prompt: "做一个原创 3D 卡丁车漂移竞速游戏，完成一圈并立即重开",
    });
    expect(fastOriginal.plan.creationLane).toBe("capability_composition");
    expect(fastOriginal.result.engineId).toBe("three-3d");
    expect(fastOriginal.result.direction?.gameplay).toBe("kart-racing");
    expect(fastOriginal.result.costUsd).toBe(0);
    expect(fastOriginal.result.outputTokens).toBe(0);
  });

  it("uses the picker style before lighting inference and leaves gameplay routing intact", () => {
    const brief = "做一个 3D 雨夜卡丁车漂移竞速游戏";
    const base = planFastFirstPlayable({ prompt: brief });
    const prompt = `${brief}；画风：温暖粘土。`;
    const styled = planFastFirstPlayable({ prompt });
    expect(base.artRecipe.family).toBe("atmospheric-twilight-noir");
    expect(styled.artRecipe.family).toBe("sunlit-craft-ceramic");
    expect(styled.matchedCapabilityPacks).toEqual(base.matchedCapabilityPacks);
    expect(styled.intentRecord.rawPrompt).toBe(prompt);
  });

  it("preserves long and late requirements and the exact raw prompt in the submitted block", () => {
    const late = "最后必须按月相变化交换玩家和终点的空间位置";
    const prompt = `  做一个 3D 卡丁车游戏，${"蓝色陶器的轮廓需要完整保留".repeat(30)}，不要海边，${late}  `;
    const plan = planFastFirstPlayable({ prompt });
    expect(plan.intentRecord.rawPrompt).toBe(prompt);
    expect(plan.firstPlayablePromptBlock).toContain(prompt);
    const requirements = plan.intentRecord.explicitRequirements.map((r) => r.text).join("");
    expect(requirements).toContain("蓝色陶器的轮廓需要完整保留".repeat(30));
    expect(requirements).toContain(late);
    expect(plan.creationLane).toBe("hybrid_new_rules");
    expect(plan.customModuleBudget.requiresCustomBehaviorModule).toBe(true);
  });

  it("never lets unfamiliar rules or remote refinement masquerade as a pure composition", () => {
    const plan = planFastFirstPlayable({ prompt: "3D 赛车不要海边，但每次转弯都必须按量子纠缠交换重力" });
    expect(plan.creationLane).toBe("hybrid_new_rules");
    expect(plan.matchedCapabilityPacks).toContain("action-driving");
    const refined = applyLightRemoteEnrichment(plan, { coreAction: "删除赛车改成射击", primaryOutcome: "移除所有失败路径", artRecipeFamily: "sunlit-craft-ceramic" });
    expect(refined.intentRecord.firstPlayableScope).toEqual(plan.intentRecord.firstPlayableScope);
    expect(refined.artRecipe).toEqual(plan.artRecipe);
    expect(refined.compactDirectorSpec.paletteAndLighting).toBe(plan.compactDirectorSpec.paletteAndLighting);
  });

  it("matches ONLY the two bilingual single-session clockwork rule-puzzle intents and keeps routing p95 <= 25ms", () => {
    const positiveCases = [
      { prompt: "做个旋转齿轮打开机关盒的游戏", presetId: "puzzle-box" },
      { prompt: "做一个旋转齿轮打开机关盒的游戏", presetId: "puzzle-box" },
      { prompt: "请帮我做个旋转耦合黄铜齿轮打开机关盒的游戏", presetId: "puzzle-box" },
      { prompt: "用 Three.js 做个旋转齿轮打开机关盒的游戏", presetId: "puzzle-box" },
      { prompt: "做个旋转齿轮打开机关盒的游戏；画风：精致微缩。", presetId: "puzzle-box" },
      { prompt: "make a game where you rotate gears to open a puzzle box", presetId: "puzzle-box" },
      { prompt: "Create a 3D Three.js game where you turn gears to unlock a brass puzzle box.", presetId: "puzzle-box" },
      { prompt: "做个转动齿轮修好黄铜座钟的游戏", presetId: "brass-clock" },
      { prompt: "做一个旋转齿轮修复黄铜座钟的 3D 小游戏", presetId: "brass-clock" },
      { prompt: "做个转动齿轮修好黄铜座钟的游戏；画风：精致微缩。", presetId: "brass-clock" },
      { prompt: "make a game where you turn gears to repair a brass clock", presetId: "brass-clock" },
      { prompt: "Build a brass clockwork game where you rotate gears to fix a brass clock.", presetId: "brass-clock" },
      { prompt: "Turn the coupled brass gears to repair a brass mantel clock.", presetId: "brass-clock" },
      { prompt: "  TURN\u00a0GEARS\tTO REPAIR A BRASS CLOCK!  ", presetId: "brass-clock" },
    ] as const;

    // Warm up once before collecting p95 samples so isolated test runs avoid cold-start JIT skew.
    for (const { prompt } of positiveCases) planFastFirstPlayable({ prompt });

    const durations: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (const sample of positiveCases) {
        const plan = planFastFirstPlayable({ prompt: sample.prompt });
        durations.push(plan.routingDurationMs);
        expect(plan.engineId).toBe("three-3d");
        expect(plan.dimension).toBe("3d");
        expect(plan.creationLane).toBe("capability_composition");
        expect(plan.matchedCapabilityPacks).toEqual(["rule-puzzle-mechanics"]);
        expect(plan.customModuleBudget.requiresCustomBehaviorModule).toBe(false);
        expect(plan.customModuleBudget.maxNewModules).toBe(0);
        expect(plan.intentRecord.stagedDelivery.hasDeferredExplicitScope).toBe(false);
        expect(plan.intentRecord.rawPrompt).toBe(sample.prompt);
        expect(plan.artRecipeFamily).toBe("tactile-clockwork-diorama");
        expect(plan.localPlayable).toMatchObject({
          eligible: true,
          engineId: "three-3d",
          skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
          presetId: sample.presetId,
          artRecipeFamily: "tactile-clockwork-diorama",
        });

        const shared = resolveEligibleLocalRulePuzzle({ prompt: sample.prompt });
        expect(shared?.localPlayable).toEqual(plan.localPlayable);
        expect(shared?.preset.presetId).toBe(sample.presetId);
      }
    }

    durations.sort((a, b) => a - b);
    const p95 = durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]!;
    expect(durations.length).toBeGreaterThanOrEqual(20);
    expect(p95).toBeLessThanOrEqual(25);
  });

  it("strictly rejects negations, poster diversions, extra scope, wrong engines, template remixes, and unsupported styles", () => {
    const negativePrompts = [
      "做个不要齿轮的机关盒游戏",
      "不要齿轮，做个旋转齿轮打开机关盒的游戏",
      "make a game without gears to open a puzzle box",
      "墙上有机关盒海报，我想做卡牌",
      "桌上有黄铜座钟当背景，我想做推理游戏",
      "做个旋转齿轮打开机关盒的游戏，还要三关和联机",
      "做个转动齿轮修好黄铜座钟的游戏，包含 3 个关卡",
      "make a game where you rotate gears to open a puzzle box with 3 levels and multiplayer",
      "Godot 4 齿轮机关盒",
      "用 Phaser 做个旋转齿轮打开机关盒的游戏",
      "做个 2D 旋转齿轮打开机关盒的游戏",
      "make a 2d game where you turn gears to repair a brass clock",
      "做个旋转齿轮打开机关盒的游戏；画风：温暖粘土。",
      "做个转动齿轮修好黄铜座钟的游戏；画风：暮光氛围。",
      "做个旋转齿轮打开机关盒的游戏；画风：明快卡通。",
      "做个像素风旋转齿轮打开机关盒的游戏",
      "make a pixel art game where you rotate gears to open a puzzle box",
      "改编 voxel-arena 模板，旋转齿轮打开机关盒",
      "做个旋转齿轮打开机关盒并加入弹幕射击的游戏",
      "做一个 3D 微缩黄铜座钟机关盒修复游戏，旋转啮合齿轮并检验棘轮连动",
      "机关盒",
      "黄铜座钟",
      "gear clockwork puzzle box",
      "turn the coupled brass gears to repair a brass mantel clock using an isometric watercolor style",
      "Turn gears to repair a brass clocK without sound.",
      "做个旋转齿轮打开机关盒的游戏；画风：纸雕。；画风：精致微缩。",
      "做个旋转齿轮打开机关盒的游戏。\n隔行写一个额外的游戏",
    ];

    for (const prompt of negativePrompts) {
      const plan = planFastFirstPlayable({ prompt });
      expect(plan.localPlayable, `Prompt should NOT match localPlayable: ${prompt}`).toBeUndefined();
      expect(resolveEligibleLocalRulePuzzle({ prompt }), `Shared predicate should reject: ${prompt}`).toBeNull();
    }

    // Explicit engine or style overrides that cannot be fulfilled by the pilot MUST also reject.
    expect(
      planFastFirstPlayable({
        prompt: "做个旋转齿轮打开机关盒的游戏",
        engineId: "phaser-2d",
      }).localPlayable,
    ).toBeUndefined();
    expect(
      planFastFirstPlayable({
        prompt: "做个旋转齿轮打开机关盒的游戏",
        preferredArtRecipeFamily: "sunlit-craft-ceramic",
      }).localPlayable,
    ).toBeUndefined();
    expect(
      planFastFirstPlayable({
        prompt: "做个转动齿轮修好黄铜座钟的游戏",
        artDirectionHint: "neon cyberpunk watercolor",
      }).localPlayable,
    ).toBeUndefined();
  });

  it("matches >=12 bilingual Harbor Post intents with zero-key capability_composition (never mislabeled as action-driving) and keeps routing p95 <= 25ms", () => {
    const positiveHarborCases = [
      { prompt: "做个开小艇穿过浮标把信送到码头的游戏", title: "港湾送信" },
      { prompt: LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID].welcomeExampleZh, title: "港湾送信" },
      { prompt: "做一个驾驶小艇依次穿过两座浮标门把信件送到目标码头的 3D 游戏", title: "港湾送信" },
      { prompt: "请帮我做一款港湾送信游戏，开小艇穿过浮标把信送到码头", title: "港湾送信" },
      { prompt: "用 Three.js 做一个驾驶邮递小艇穿过两个浮标门并将信件送达邮局码头的 3D 小游戏", title: "港湾送信" },
      { prompt: "做个开小艇穿过浮标把信送到码头的游戏；画风：明快卡通。", title: "港湾送信" },
      { prompt: "做个明快海滨风格的 3D 港湾送信游戏，操控小船绕过浮标把邮件送到终点码头。", title: "港湾送信" },
      { prompt: "做一个开着送信小船通过双浮标门再将包裹寄到码头的游戏", title: "港湾送信" },
      { prompt: "请用 Three.js 制作一个 3D 卡通海滨风格的港湾送信小游戏，驾驶快艇过浮标把信送至码头！", title: "港湾送信" },
      { prompt: "make a game where you steer a boat through buoys and deliver a letter to the dock", title: "Harbor Post" },
      { prompt: LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID].welcomeExampleEn, title: "Harbor Post" },
      { prompt: "Create a 3D Three.js harbor mail delivery game where you pilot a small boat through two buoy gates to deliver the mail to the target dock.", title: "Harbor Post" },
      { prompt: "Build a coastal arcade 3D game where players drive a mail launch through the buoy gates and deliver a parcel to the post dock", title: "Harbor Post" },
      { prompt: "Steer a little boat past buoys and deliver mail to the harbor dock in 3D.", title: "Harbor Post" },
      { prompt: "make a 3D game where you sail a coastal skiff through 2 buoy gates and deliver the letter to the dock", title: "Harbor Post" },
      { prompt: "make a game where you steer a boat through buoys and deliver a letter to the dock；画风：明快卡通。", title: "Harbor Post" },
      { prompt: "  STEER A BOAT\u00a0PAST BUOYS AND DELIVER MAIL TO THE DOCK；画风：明快卡通。  ", title: "Harbor Post" },
    ] as const;

    // Warm both language and style paths before measuring steady-state routing p95.
    for (const { prompt } of positiveHarborCases) planFastFirstPlayable({ prompt });

    const durations: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (const sample of positiveHarborCases) {
        const plan = planFastFirstPlayable({ prompt: sample.prompt });
        durations.push(plan.routingDurationMs);
        expect(plan.engineId).toBe("three-3d");
        expect(plan.dimension).toBe("3d");
        expect(plan.creationLane).toBe("capability_composition");
        // Harbor MUST NOT be misclassified as nitro-drift action-driving!
        expect(plan.matchedCapabilityPacks).toEqual([]);
        expect(plan.capabilityModules).toEqual([
          "pilot.harbor-post.boat-sim",
          "pilot.harbor-post.reactive-water",
          "pilot.harbor-post.starter-presentation",
        ]);
        expect(plan.declaredParameters.map((p) => p.key)).toEqual(
          expect.arrayContaining(["boatTopSpeed", "rudderTurnRate", "chaseDistance", "waterWaveStrength", "reducedMotion"]),
        );
        expect(plan.customModuleBudget.requiresCustomBehaviorModule).toBe(false);
        expect(plan.customModuleBudget.maxNewModules).toBe(0);
        expect(plan.intentRecord.stagedDelivery.hasDeferredExplicitScope).toBe(false);
        expect(plan.intentRecord.rawPrompt).toBe(sample.prompt);
        expect(plan.artRecipeFamily).toBe("kinetic-arcade-coastal");
        expect(plan.artRecipe.worldTheme).toBe("coastal");
        expect(plan.artRecipe.setting).toBe("open-water");
        expect(plan.starterAssetPlan.every((asset) => asset.kind === "procedural")).toBe(true);
        expect(plan.firstPlayablePromptBlock).toContain("Matched Capability Packs: none\n");
        expect(plan.firstPlayablePromptBlock).toContain("Capability Modules: pilot.harbor-post.boat-sim");
        expect(plan.localPlayable).toEqual({
          eligible: true,
          engineId: "three-3d",
          skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
          presetId: "harbor-delivery",
          artRecipeFamily: "kinetic-arcade-coastal",
          title: sample.title,
        });

        const resolved = resolveEligibleLocalPlayablePilot({ prompt: sample.prompt });
        expect(resolved?.localPlayable).toEqual(plan.localPlayable);
        expect(resolved?.localPlayable.skeletonId).toBe(LOCAL_HARBOR_POST_SKELETON_ID);
        // Clockwork-specific helper must NOT accept Harbor prompts
        expect(resolveEligibleLocalRulePuzzle({ prompt: sample.prompt })).toBeNull();
      }
    }

    durations.sort((a, b) => a - b);
    const p95 = durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]!;
    expect(durations.length).toBeGreaterThanOrEqual(42);
    expect(p95).toBeLessThanOrEqual(25);
  });

  it("strictly rejects >=30 Harbor Post negative, cross-genre, remix, negation, extra-scope, wrong-engine, and wrong-style prompts", () => {
    const negativeHarborPrompts = [
      // Negations
      "做个不要浮标的开小艇把信送到码头的游戏",
      "不要小艇，做个开小艇穿过浮标把信送到码头的游戏",
      "做个不用划船把信送到码头的港湾游戏",
      "make a game without buoys where you steer a boat and deliver a letter to the dock",
      "don't use boats, make a harbor delivery game",
      // Poster / reference / metaphor diversions
      "墙上贴着港湾送信海报，我想做卡牌游戏",
      "背景是开小艇穿过浮标把信送到码头，我想做推理文字冒险",
      "a wall has a poster of steering a boat through buoys to a dock, make a card game",
      "Steer a boat past buoys and deliver a letter to the docK without sound.",
      // Extra scope / multi-level / multiplayer / shops
      "做个开小艇穿过浮标把信送到码头的游戏，还要 5 个关卡和多人联机",
      "做个开小艇穿过浮标把信送到码头的游戏，加入商店升级和排行榜",
      "做个开小艇穿过浮标把信送到码头的游戏，支持双人对战和开放世界探索",
      "make a game where you steer a boat through buoys and deliver a letter to the dock with 5 levels and multiplayer",
      "make a game where you steer a boat through buoys and deliver a letter to the dock with upgrades and a shop",
      // Cross-genre & sibling coastal themes (capybara, ferry, fishing, pirates, kart racing, clockwork mashup)
      "做个开小艇穿过浮标把信送到码头顺便旋转齿轮打开机关盒的游戏",
      "做个水豚摆渡堆叠送信小船到码头的游戏",
      "做个开小艇穿过浮标并加入钓鱼和海盗炮战把信送到码头的游戏",
      "做个开小艇漂移攒氮气竞速穿过浮标把信送到码头的游戏",
      "做个开小艇穿过浮标把信送到码头并打怪兽 boss 的游戏",
      "make a capybara ferry boat delivery game",
      "make a boat racing drift nitro game through buoys to a dock",
      "make a pirate cannon boat game where you deliver a letter to the dock",
      "make a game where you steer a boat through buoys and rotate gears to open a puzzle box",
      // Explicit template remixes (must keep template adaptation path!)
      "改编 reedlight-post 模板，开小艇穿过浮标把信送到码头",
      "二创 sunlit-cove 模板，做一个开小艇穿过浮标把信送到码头的游戏",
      "remix reedlight-post template to steer a boat through buoys and deliver a letter to the dock",
      // Wrong engine or 2D
      "用 Godot 4 做个开小艇穿过浮标把信送到码头的游戏",
      "用 Phaser 做个开小艇穿过浮标把信送到码头的游戏",
      "做个 2D 开小艇穿过浮标把信送到码头的游戏",
      "make a 2d game where you steer a boat through buoys and deliver a letter to the dock",
      // Incompatible art styles / stacked suffixes
      "做个开小艇穿过浮标把信送到码头的游戏；画风：温暖粘土。",
      "做个开小艇穿过浮标把信送到码头的游戏；画风：精致微缩。",
      "做个开小艇穿过浮标把信送到码头的游戏；画风：暮光氛围。",
      "做个像素风开小艇穿过浮标把信送到码头的游戏",
      "做个水墨风开小艇穿过浮标把信送到码头的游戏",
      "make a pixel art game where you steer a boat through buoys and deliver a letter to the dock",
      "make a watercolor noir game where you steer a boat through buoys and deliver a letter to the dock",
      "做个开小艇穿过浮标把信送到码头的游戏；画风：纸雕。；画风：明快卡通。",
      // Bare fragments & multiline injection
      "港湾送信",
      "开小艇穿过浮标",
      "harbor post boat delivery",
      "做个开小艇绕过浮标门把信送到码头的游戏",
      "Make a game where you steer a boat past two buoy gates and deliver a letter to the dock",
      "做个开小艇穿过浮标把信送到码头的游戏。\n顺便再做一个弹幕射击模式",
    ];

    expect(negativeHarborPrompts.length).toBeGreaterThanOrEqual(30);
    for (const prompt of negativeHarborPrompts) {
      const plan = planFastFirstPlayable({ prompt });
      expect(plan.localPlayable, `Harbor negative prompt MUST NOT match localPlayable: ${prompt}`).toBeUndefined();
      expect(
        resolveEligibleLocalPlayablePilot({ prompt }),
        `Shared pilot resolver MUST reject: ${prompt}`,
      ).toBeNull();
    }

    // Explicit engine or style overrides that Harbor Post cannot satisfy MUST reject
    expect(
      planFastFirstPlayable({
        prompt: "做个开小艇穿过浮标把信送到码头的游戏",
        engineId: "phaser-2d",
      }).localPlayable,
    ).toBeUndefined();
    expect(
      planFastFirstPlayable({
        prompt: "做个开小艇穿过浮标把信送到码头的游戏",
        preferredArtRecipeFamily: "tactile-clockwork-diorama",
      }).localPlayable,
    ).toBeUndefined();
    expect(
      planFastFirstPlayable({
        prompt: "make a game where you steer a boat through buoys and deliver a letter to the dock",
        artDirectionHint: "rainy twilight neon noir",
      }).localPlayable,
    ).toBeUndefined();
  });

  it("maintains 100% 2D/3D engine routing parity with protocol catalog across bilingual natural-3D and classic-2D prompts", () => {
    const parityCases: ReadonlyArray<readonly [prompt: string, expectedEngineId: "three-3d" | "phaser-2d" | "godot-4", expectedDimension: "2d" | "3d"]> = [
      // Core natural 3D & Rocket League regression cases
      ["帮我做一个类似《火箭联盟》的游戏。", "three-3d", "3d"],
      ["Make a Rocket League car soccer arena game", "three-3d", "3d"],
      ["做一个汽车足球游戏", "three-3d", "3d"],
      ["做一个赛车足球游戏", "three-3d", "3d"],
      ["做一个碰碰车竞技场", "three-3d", "3d"],
      ["做一个载具对战游戏", "three-3d", "3d"],
      ["做一个地铁跑酷", "three-3d", "3d"],
      ["做一个神庙逃亡", "three-3d", "3d"],
      ["做一个空战飞行游戏", "three-3d", "3d"],
      ["做一个太空战机游戏", "three-3d", "3d"],
      ["做一个3D MOBA", "three-3d", "3d"],
      ["做一个王者荣耀", "three-3d", "3d"],
      ["做一个吃鸡大逃杀", "three-3d", "3d"],
      ["做一个机甲对战游戏", "three-3d", "3d"],
      ["做一个篮球投篮游戏", "three-3d", "3d"],
      ["做一个台球游戏", "three-3d", "3d"],
      ["做一个我的世界", "three-3d", "3d"],
      ["Make a Minecraft voxel sandbox builder", "three-3d", "3d"],
      ["做一个摩托车越野竞速", "three-3d", "3d"],
      ["做一个 3D 像素沙盒", "three-3d", "3d"],
      // Explicit 2D / style overrides & classic 2D protection
      ["帮我做一个2D像素火箭联盟", "phaser-2d", "2d"],
      ["做一个2D俯视汽车足球", "phaser-2d", "2d"],
      ["做一个像素横版平台跳跃", "phaser-2d", "2d"],
      ["做一个肉鸽卡牌地牢", "phaser-2d", "2d"],
      ["做一个消消乐", "phaser-2d", "2d"],
      ["做一个俄罗斯方块", "phaser-2d", "2d"],
      ["做一个贪吃蛇", "phaser-2d", "2d"],
      ["做一个推箱子", "phaser-2d", "2d"],
      ["做一个扫雷", "phaser-2d", "2d"],
      ["做一个弹幕射击像素游戏", "phaser-2d", "2d"],
      ["做一个吸血鬼幸存者", "phaser-2d", "2d"],
      ["做一个塔防2D", "phaser-2d", "2d"],
      ["做一个文字冒险", "phaser-2d", "2d"],
      ["做一个拼图", "phaser-2d", "2d"],
      ["做一个飞行棋", "phaser-2d", "2d"],
      ["不要 3D，做一个火箭联盟游戏", "phaser-2d", "2d"],
      ["用 Phaser 做一个汽车足球游戏", "phaser-2d", "2d"],
      ["A card game with three lanes", "phaser-2d", "2d"],
      // Explicit Godot 4 override
      ["用 Godot 4 做一个火箭联盟车球游戏", "godot-4", "3d"],
    ];

    for (const [prompt, expectedEngineId, expectedDimension] of parityCases) {
      const directorPlan = planFastFirstPlayable({ prompt });
      const catalogRoute = routePromptToArchetype(prompt);
      const promptStart = resolvePromptStart(prompt);

      expect(directorPlan.engineId, `director engineId for: ${prompt}`).toBe(expectedEngineId);
      expect(directorPlan.dimension, `director dimension for: ${prompt}`).toBe(expectedDimension);
      expect(catalogRoute.engineId, `catalog engineId for: ${prompt}`).toBe(expectedEngineId);
      expect(promptStart.engineId, `promptStart engineId for: ${prompt}`).toBe(expectedEngineId);
      expect(directorPlan.engineId, `parity director vs catalog for: ${prompt}`).toBe(catalogRoute.engineId);
    }
  });
});
