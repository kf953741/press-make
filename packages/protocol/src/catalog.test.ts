import { describe, expect, it } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG, resolveArchetypeSkills, routePromptToArchetype } from "./catalog.js";

describe("Layer 3 — Unified Archetype Catalog & One-Sentence Prompt Router", () => {
  it("exposes unique skeletons with complete runtime and skill metadata", () => {
    const ids = CANONICAL_TEMPLATE_CATALOG.map((t) => t.skeletonId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("alpine-drift");
    expect(ids).toContain("sand-kite-rescue");
    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      expect(tpl.runtimePackages.length).toBeGreaterThan(0);
      expect(tpl.recommendedSkills.length).toBeGreaterThan(0);
      expect(tpl.coreVerbs.length).toBeGreaterThan(0);
    }
  });

  it("routes one-sentence Chinese & English prompts to matching high-craft archetypes instead of bare blank", () => {
    const desert = routePromptToArchetype("做一个在沙海里用风筝滑沙救人的 3D 游戏");
    expect(desert.engineId).toBe("three-3d");
    expect(desert.skeletonId).toBe("sand-kite-rescue");
    expect(desert.runtimePackages).toContain("@pressmake/three-runtime");
    expect(desert.confidence).toBeGreaterThanOrEqual(0.8);

    const aurora = routePromptToArchetype("做一个极光雪场计时赛 3D 游戏", {
      preferIndependent3DRuntime: true,
    });
    expect(aurora.engineId).toBe("three-3d");
    expect(aurora.skeletonId).toBe("sand-kite-rescue");

    const ski = routePromptToArchetype("做一款 3D 雪山粉雪滑雪速降动作游戏");
    expect(ski.engineId).toBe("three-3d");
    expect(ski.skeletonId).toBe("alpine-drift");

    const river = routePromptToArchetype("划船在河上接小动物送到上游的治愈 3D 游戏");
    expect(river.skeletonId).toBe("reedlight-post");

    const ad = routePromptToArchetype("做一个 9:16 竖屏单指滑动试玩广告跑酷");
    expect(ad.engineId).toBe("phaser-2d");
    expect(ad.skeletonId).toBe("gate-rush");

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
  const sand = routePromptToArchetype("3D downhill skiing", { preferThreeRuntime: true });
  expect(sand.skeletonId).toBe("sand-kite-rescue");
  expect(sand.matchedCues).toEqual(["3D"]);
  expect(sand.directorHint).toBe(routePromptToArchetype("desert kite rescue").directorHint);
  expect(routePromptToArchetype("a 2D downhill skiing game").engineId).toBe("phaser-2d");
  expect(routePromptToArchetype("ski in Godot 3D").skeletonId).toBe("puzzle-room-3d");
  expect(routePromptToArchetype("Godot 2D sand rescue").skeletonId).toBe("lantern-hopper");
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
    expect(CANONICAL_TEMPLATE_CATALOG.some(t => t.skeletonId === route.skeletonId)).toBe(true);
    const selected = resolveArchetypeSkills({ ...route, prompt: "Tune the camera and the controls", explicitSkills: ["my-skill"] });
    expect(selected.route.archetypeId).toBe(route.archetypeId);
    expect(selected.route.directorHint).toBe(route.directorHint);
    expect(selected.skillSlugs).toEqual(["my-skill", ...route.recommendedSkills]);
  }
  expect(resolveArchetypeSkills({ engineId: "three-3d", skeletonId: "sand-kite-rescue" }).route.archetypeId).toBe("slope-glide-3d");
});

it.each([
  ["A pixel-art platformer inside a lighthouse", "phaser-2d", "pixel-dash"],
  ["A roguelike with a nitro perk and a lighthouse boss", "phaser-2d", "neon-survivor"],
  ["NFS themed pixel-art side scroller", "phaser-2d", "pixel-dash"],
  ["A lighthouse garden with planting and irrigation", "phaser-2d", "cozy-garden"],
  ["A snowboarding course with an NFS billboard", "three-3d", "alpine-drift"],
  ["Godot4 platformer on rooftops", "godot-4", "lantern-hopper"],
  ["Godot3D snowboarding", "godot-4", "puzzle-room-3d"],
  ["Godot4.3 3D floating island", "godot-4", "puzzle-room-3d"],
] as const)("routes %s with its intended dimension and engine", (prompt, engineId, skeletonId) => {
  expect(routePromptToArchetype(prompt)).toMatchObject({ engineId, skeletonId });
});
