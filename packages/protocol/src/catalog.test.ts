import { describe, expect, it } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG, routePromptToArchetype } from "./catalog.js";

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
});
