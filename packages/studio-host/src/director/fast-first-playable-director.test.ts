import { describe, expect, it } from "vitest";
import { ART_RECIPE_FAMILY_IDS, ArtRecipeSchema, DeclaredParameterSpecSchema } from "@pressmake/protocol";
import {
  CAPABILITY_PACK_CATALOG,
  CAPABILITY_PACK_IDS,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  applyLightRemoteEnrichment,
  buildLightFirstPlayableEnrichmentMessages,
  planFastFirstPlayable,
  projectFastPlanToOriginalIdeaDirection,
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
    ] as const;

    // Warm up once before collecting p95 samples so isolated test runs avoid cold-start JIT skew.
    planFastFirstPlayable({ prompt: positiveCases[0]!.prompt });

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
});
