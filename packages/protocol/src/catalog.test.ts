import { describe, expect, it } from "vitest";
import {
  CANONICAL_TEMPLATE_CATALOG,
  STUDIO_ENGINE_CATALOG,
  classifyPromptEngineAndDimension,
  findStudioTemplate,
  resolveArchetypeSkills,
  resolvePromptStart,
  routePromptToArchetype,
} from "./catalog.js";

describe("Layer 3 — Unified Archetype Catalog & One-Sentence Prompt Router", () => {
  it("exposes unique skeletons with complete runtime, skill, and English subtitle metadata", () => {
    const ids = CANONICAL_TEMPLATE_CATALOG.map((t) => t.skeletonId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "pixel-dash",
      "gate-rush",
      "reedlight-post",
      "alpine-drift",
      "toy-warehouse-night-race",
      "unbound-nightline",
      "lantern-hopper",
      "puzzle-room-3d",
      "forward-plus-3d",
    ]);
    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      expect(tpl.runtimePackages.length).toBeGreaterThan(0);
      expect(tpl.recommendedSkills.length).toBeGreaterThan(0);
      expect(tpl.coreVerbs.length).toBeGreaterThan(0);
      expect(tpl.genreEn).toBeTruthy();
      expect(tpl.genreEn).not.toMatch(/[\u4e00-\u9fff]/);
      expect(tpl.taglineEn).toBeTruthy();
      expect(tpl.taglineEn).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("routes one-sentence Chinese & English prompts to matching high-craft archetypes instead of bare blank", () => {
    const aurora = routePromptToArchetype("做一个极光雪场计时赛 3D 游戏", {
      preferIndependent3DRuntime: true,
    });
    expect(aurora.engineId).toBe("three-3d");
    expect(aurora.skeletonId).toBe("alpine-drift");
    expect(aurora.archetypeId).toBe("slope-glide-3d");

    const ski = routePromptToArchetype("做一款 3D 雪山粉雪滑雪速降动作游戏");
    expect(ski.engineId).toBe("three-3d");
    expect(ski.skeletonId).toBe("alpine-drift");
    expect(ski.archetypeId).toBe("slope-glide-3d");

    const river = routePromptToArchetype("划船在河上接小动物送到上游的治愈 3D 游戏");
    expect(river.skeletonId).toBe("reedlight-post");
    expect(river.runtimePackages).toContain("@pressmake/game-sdk");

    const ad = routePromptToArchetype("做一个 9:16 竖屏单指滑动试玩广告跑酷");
    expect(ad.engineId).toBe("phaser-2d");
    expect(ad.skeletonId).toBe("gate-rush");

    const legion = findStudioTemplate("gate-rush");
    expect(legion).toMatchObject({ name: "Gatefront Legion", nameZh: "星门战团" });
    expect(routePromptToArchetype("做一个星门战团 3 关战役").skeletonId).toBe("gate-rush");
    expect(routePromptToArchetype("Build a Gatefront Legion skybridge campaign").skeletonId).toBe("gate-rush");

    const platformer = routePromptToArchetype("做一个赛博雨夜像素横版跳跃跑酷");
    expect(platformer.skeletonId).toBe("pixel-dash");

    const novel3D = routePromptToArchetype("做一个 3D 外星重力滑板探索游戏");
    expect(novel3D.engineId).toBe("three-3d");
    expect(novel3D.runtimePackages).toContain("@pressmake/three-runtime");
  });
});

it("retains engine and dimension intent, selects whole-word cues, and uses the final template metadata", () => {
  expect(routePromptToArchetype("A skill tree").engineId).toBe("phaser-2d");
  expect(routePromptToArchetype("3D downhill skiing").skeletonId).toBe("alpine-drift");
  expect(routePromptToArchetype("3D downhill skiing", { preferThreeRuntime: true }).skeletonId).toBe("alpine-drift");
  expect(routePromptToArchetype("a 2D downhill skiing game").engineId).toBe("phaser-2d");
  expect(routePromptToArchetype("ski in Godot 3D").skeletonId).toBe("blank");
  expect(routePromptToArchetype("Godot 2D sand rescue").skeletonId).toBe("blank");
  expect(routePromptToArchetype("a Three.js skill tree").engineId).toBe("three-3d");

  const ocean = routePromptToArchetype("做一个 3D 水翼竞速游戏，冲过海蚀拱门点亮灯塔");
  expect(ocean.archetypeId).toBe("ocean-skiff-3d");
  expect(ocean.engineId).toBe("three-3d");
  expect(ocean.runtimePackages).toContain("@pressmake/three-runtime");
  expect(ocean.directorHint).toContain("HydrofoilSkiffController");

  const nfs = routePromptToArchetype("做一个类似极品飞车的午夜雨夜漂移氮气赛车游戏");
  expect(nfs.archetypeId).toBe("street-racer-3d");
  expect(nfs.engineId).toBe("three-3d");
  expect(nfs.runtimePackages).toContain("@pressmake/three-runtime");
  expect(nfs.directorHint).toContain("ArcadeCarController");

  for (const route of [ocean, nfs]) {
    expect(route.skeletonId).toBe("blank");
    const selected = resolveArchetypeSkills({ ...route, prompt: "Tune the camera and the controls", explicitSkills: ["my-skill"] });
    expect(selected.route.archetypeId).toBe(route.archetypeId);
    expect(selected.route.directorHint).toBe(route.directorHint);
    expect(selected.skillSlugs).toEqual(["my-skill", ...route.recommendedSkills]);
  }
  expect(resolveArchetypeSkills({ engineId: "three-3d", skeletonId: "alpine-drift" }).route.archetypeId).toBe("slope-glide-3d");
});

it.each([
  ["A pixel-art platformer inside a lighthouse", "phaser-2d", "pixel-dash"],
  ["A roguelike with a nitro perk and a lighthouse boss", "phaser-2d", "blank"],
  ["NFS themed pixel-art side scroller", "phaser-2d", "pixel-dash"],
  ["A lighthouse garden with planting and irrigation", "phaser-2d", "blank"],
  ["A snowboarding course with an NFS billboard", "three-3d", "alpine-drift"],
  ["Godot4 platformer on rooftops", "godot-4", "lantern-hopper"],
  ["Godot3D snowboarding", "godot-4", "blank"],
  ["Godot4.3 3D floating island", "godot-4", "blank"],
] as const)("routes %s with its intended dimension and engine", (prompt, engineId, skeletonId) => {
  expect(routePromptToArchetype(prompt)).toMatchObject({ engineId, skeletonId });
});


it("starts originals in their chosen medium and respects intentional named remixes", () => {
  expect(resolvePromptStart("水墨借阅室，对照书中的证词")).toMatchObject({ engineId: "phaser-2d", skeletonId: "blank" });
  expect(resolvePromptStart("沙漠救援主题的卡牌推理，比较两份日记")).toMatchObject({ engineId: "phaser-2d", skeletonId: "blank" });
  expect(resolvePromptStart("a rescue shelter visual novel by the sea")).toMatchObject({ engineId: "phaser-2d", skeletonId: "blank" });
  expect(resolvePromptStart("3D clay pottery on a wheel")).toMatchObject({ engineId: "three-3d", skeletonId: "blank" });
  expect(resolvePromptStart("3D Alpine Drift quality for a pottery game").skeletonId).toBe("blank");
  expect(resolvePromptStart("不要用极雪御行模板，做一个水墨推理游戏").skeletonId).toBe("blank");
  expect(resolvePromptStart("请使用《极雪御行》模板改成夜景").skeletonId).toBe("alpine-drift");
  expect(resolvePromptStart("Remix Alpine Drift into a night race").skeletonId).toBe("alpine-drift");
  expect(resolvePromptStart("a 3D pottery game", "godot-4").engineId).toBe("godot-4");
});

it("assigns deterministic 3D lookPreset across prompt routing, original starts, and skill resolution", () => {
  const nfs = routePromptToArchetype("做一个类似极品飞车的午夜雨夜漂移氮气赛车游戏");
  expect(nfs.lookPreset).toBe("unbound-neon");

  const coastal = routePromptToArchetype("做一个 3D 水翼竞速游戏，冲过海蚀拱门点亮灯塔");
  expect(coastal.lookPreset).toBe("stylized-cel");

  const godot3d = routePromptToArchetype("Godot4.3 3D floating island");
  expect(godot3d.lookPreset).toBe("godot-forward-plus");

  const phaser2d = routePromptToArchetype("做一个赛博雨夜像素横版跳跃跑酷");
  expect(phaser2d.lookPreset).toBeUndefined();

  expect(resolvePromptStart("做一个类似极品飞车的午夜雨夜漂移氮气赛车游戏")).toMatchObject({
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "street-racer-3d",
    lookPreset: "unbound-neon",
  });
  expect(resolvePromptStart("3D clay pottery on a wheel")).toMatchObject({
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    lookPreset: "stylized-cel",
  });
  expect(resolvePromptStart("a 3D pottery game", "godot-4")).toMatchObject({
    engineId: "godot-4",
    skeletonId: "blank",
    lookPreset: "godot-forward-plus",
  });
  expect(resolvePromptStart("水墨借阅室，对照书中的证词").lookPreset).toBeUndefined();

  expect(
    resolveArchetypeSkills({
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "street-racer-3d",
      lookPreset: "unbound-neon",
      prompt: "Tune drift grip",
    }).route.lookPreset,
  ).toBe("unbound-neon");
});


it("offers Forward+ as an explicit Godot starter while preserving existing prompt defaults", () => {
  expect(findStudioTemplate("forward-plus-3d")).toMatchObject({ engineId: "godot-4", defaultSceneId: "forward-plus-main" });
  const godot = STUDIO_ENGINE_CATALOG.find(engine => engine.engineId === "godot-4");
  expect(godot?.defaultSkeletonId).toBe("lantern-hopper");
  expect(godot?.templates.map(template => template.skeletonId)).toContain("forward-plus-3d");
  expect(resolvePromptStart("Use the forward-plus-3d starter")).toEqual({ engineId: "godot-4", skeletonId: "forward-plus-3d" });
  expect(resolvePromptStart("A 3D rainy racing game with Forward+ lighting", "godot-4").skeletonId).toBe("blank");
  expect(resolvePromptStart("A 3D rainy racing game with nitro").engineId).toBe("three-3d");
  expect(resolvePromptStart("A 2D lantern side-scroller").engineId).toBe("phaser-2d");
});

it("routes both Chinese and English KartRider / kart racing prompts to three-3d street-racer-3d", () => {
  for (const prompt of [
    "我想要一个类似跑跑卡丁车一样的游戏。画面、画风，还有角色，都和跑跑卡丁车一样。还有赛车的漂移手感。",
    "卡丁车",
    "A race like KartRider",
    "Make a Mario Kart style drift game",
    "A colorful go-kart racing game with boost pads",
  ]) {
    const routed = routePromptToArchetype(prompt);
    expect(routed.engineId, prompt).toBe("three-3d");
    expect(routed.archetypeId, prompt).toBe("street-racer-3d");
    expect(routed.lookPreset, prompt).toBe("stylized-cel");
  }
});

describe("Unified 2D/3D engine routing — natural 3D genres/IPs vs explicit & classic 2D protection", () => {
  it.each([
    "帮我做一个类似《火箭联盟》的游戏。",
    "Make a Rocket League car soccer arena game",
    "做一个车球竞技场游戏",
    "做一个汽车足球游戏",
    "做一个赛车足球游戏",
    "做一个撞车大赛",
    "做一个载具对战游戏",
    "做一个坦克大战3D",
    "做一个碰碰车竞技场",
    "做一个足球射门游戏",
    "做一个篮球投篮游戏",
    "做一个网球比赛",
    "做一个高尔夫球场游戏",
    "做一个保龄球游戏",
    "做一个台球游戏",
    "做一个体育场竞技游戏",
    "做一个吃鸡大逃杀",
    "做一个第一人称射击游戏",
    "做一个第三人称射击游戏",
    "Make an FPS tactical shooter",
    "Make a TPS hero shooter",
    "做一个机甲对战游戏",
    "做一个空战飞行游戏",
    "做一个飞行模拟游戏",
    "做一个太空战机游戏",
    "做一个无人机竞速游戏",
    "做一个跑酷3D",
    "做一个神庙逃亡",
    "做一个地铁跑酷",
    "Make a Subway Surfers endless runner",
    "做一个王者荣耀",
    "做一个3D MOBA",
    "Make a MOBA battle arena",
    "做一个原神风格开放世界",
    "做一个魂类动作游戏",
    "做一个沙盒建造游戏",
    "做一个我的世界",
    "Make a Minecraft voxel sandbox builder",
    "做一个摩托车越野竞速",
    "做一个快艇漂移竞速",
    "做一个 3D 像素沙盒",
    "做一个 Three.js 棋盘游戏",
  ])("routes natural 3D / explicit 3D prompt to three-3d: %s", (prompt) => {
    const intent = classifyPromptEngineAndDimension(prompt);
    expect(intent.engineId, prompt).toBe("three-3d");
    expect(intent.dimension, prompt).toBe("3d");

    const routed = routePromptToArchetype(prompt);
    expect(routed.engineId, prompt).toBe("three-3d");

    const started = resolvePromptStart(prompt);
    expect(started.engineId, prompt).toBe("three-3d");
    expect(started.skeletonId, prompt).toBe("blank");
  });

  it("routes car-soccer arena prompts to custom-3d-runtime instead of closed-circuit street-racer-3d", () => {
    for (const prompt of [
      "帮我做一个类似《火箭联盟》的游戏。",
      "Make a Rocket League car soccer arena game",
      "做一个赛车足球游戏",
      "做一个汽车足球游戏",
    ]) {
      const routed = routePromptToArchetype(prompt);
      expect(routed.engineId, prompt).toBe("three-3d");
      expect(routed.skeletonId, prompt).toBe("blank");
      expect(routed.archetypeId, prompt).toBe("custom-3d-runtime");
    }
  });

  it.each([
    "帮我做一个2D像素火箭联盟",
    "做一个2D俯视汽车足球",
    "做一个像素版火箭联盟",
    "做一个俯视视角的汽车足球",
    "A 2D top-down Rocket League soccer game",
    "做一个像素横版平台跳跃",
    "做一个肉鸽卡牌地牢",
    "做一个消消乐",
    "做一个俄罗斯方块",
    "做一个贪吃蛇",
    "做一个推箱子",
    "做一个扫雷",
    "做一个弹幕射击像素游戏",
    "做一个横版跳跃",
    "做一个吸血鬼幸存者",
    "做一个塔防2D",
    "做一个文字冒险",
    "做一个拼图",
    "做一个飞行棋",
    "用 Phaser 做一个汽车足球游戏",
    "不要 3D，做一个火箭联盟游戏",
    "A card game with three lanes",
  ])("keeps explicit 2D / implicit 2D / classic 2D prompt on phaser-2d: %s", (prompt) => {
    const intent = classifyPromptEngineAndDimension(prompt);
    expect(intent.engineId, prompt).toBe("phaser-2d");
    expect(intent.dimension, prompt).toBe("2d");

    const routed = routePromptToArchetype(prompt);
    expect(routed.engineId, prompt).toBe("phaser-2d");

    const started = resolvePromptStart(prompt);
    expect(started.engineId, prompt).toBe("phaser-2d");
    expect(started.skeletonId, prompt).toBe("blank");
  });

  it("honors explicit Godot 4 engine intent even on natural 3D IPs", () => {
    const routed = routePromptToArchetype("用 Godot 4 做一个火箭联盟车球游戏");
    expect(routed.engineId).toBe("godot-4");
    expect(resolvePromptStart("用 Godot 4 做一个火箭联盟车球游戏").engineId).toBe("godot-4");
  });
});
