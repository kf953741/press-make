import { describe, expect, it } from "vitest";
import {
  VFX_RECIPE_LIMITS,
  VFX_RECIPE_PRESET_IDS,
  parseVfxRecipe,
  sanitizeVfxRecipe,
} from "./index.js";

describe("vfx-recipe declarative schema, sanitizer & anti-white-block guardrails", () => {
  it("sanitizes a complete original multi-layer recipe with 3D paths, ribbon, mesh, particles, and screen cue", () => {
    const res = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "azure-dragon-slash",
      name: "Azure Dragon Slash",
      description: "Calligraphic cyan-indigo dragon blade arc",
      surfaceMode: "daylight",
      paths: [
        {
          id: "arc",
          name: "Dragon Arc",
          points: [
            [-2.2, 0.8, 0.9],
            [0, 1.4, 1.8],
            [2.2, 1.1, -0.4],
          ],
        },
      ],
      layers: [
        {
          type: "ribbon",
          name: "Blade sweep",
          pathId: "arc",
          mode: "travel",
          width: 1.25,
          strands: 2,
          noise: "clouds",
          grad: ["#081b4b", "#0e7490", "#67e8f9"],
          sizeCurve: "bell",
          intensity: 2.2,
        },
        {
          type: "mesh",
          name: "Shock ring",
          prim: "ring",
          inner: 0.72,
          noise: "streaks",
          grad: ["#0b2b5c", "#06b6d4", "#cffafe"],
          size: [2.6, 1, 2.6],
          intensity: 2.0,
        },
        {
          type: "particles",
          name: "Ink sparks",
          pathId: "arc",
          count: 140,
          sprite: "shard",
          grad: ["#0f172a", "#06b6d4", "#a5f3fc"],
          life: [0.3, 0.8],
          intensity: 2.8,
        },
        {
          type: "screen",
          name: "Impact cue",
          start: 0.15,
          dur: 0.2,
          flashColor: "#bae6fd",
          flashAmt: 0.12,
          shakeAmp: 0.09,
          shakeFreq: 11,
        },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.warnings).toEqual([]);
    expect(res.recipe.id).toBe("azure-dragon-slash");
    expect(res.recipe.paths).toHaveLength(1);
    expect(res.recipe.layers).toHaveLength(4);
    expect(res.budget).toMatchObject({
      usesBasePreset: false,
      basePresetId: null,
      pathCount: 1,
      totalPathPoints: 3,
      layerCount: 4,
      spatialLayerCount: 3,
      particleLayerCount: 1,
      ribbonLayerCount: 1,
      meshLayerCount: 1,
      screenLayerCount: 1,
      totalParticles: 140,
      totalRibbonStrands: 2,
      effectiveSurfaceMode: "daylight",
    });
  });

  it("supports basePreset remix mode with palette/scale overrides and appended custom layers", () => {
    expect(VFX_RECIPE_PRESET_IDS).toHaveLength(26);
    const res = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "sakura-cyclone",
      name: "Sakura Cyclone",
      basePreset: "petal-storm",
      palette: ["#6b0f3a", "#ec4899", "#fbcfe8"],
      scale: 1.25,
      durationScale: 0.9,
      intensityScale: 1.15,
      surfaceMode: "daylight",
      layers: [
        {
          type: "mesh",
          name: "Sakura ground seal",
          prim: "ring",
          inner: 0.78,
          noise: "waves",
          grad: ["#701a45", "#f472b6", "#fce7f3"],
          size: [3.1, 1, 3.1],
        },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.recipe.basePreset).toBe("petal-storm");
    expect(res.recipe.palette).toEqual(["#6b0f3a", "#ec4899", "#fbcfe8"]);
    expect(res.recipe.scale).toBe(1.25);
    expect(res.recipe.layers).toHaveLength(1);
    expect(res.budget.usesBasePreset).toBe(true);
    expect(res.budget.basePresetId).toBe("petal-storm");
  });

  it("clamps excessive particles, strands, coordinates, duration, and sanitizes NaN/Infinity/invalid colors with warnings", () => {
    const res = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "clamped_test-1",
      name: "Clamped Recipe",
      durationSec: 99,
      surfaceMode: "daylight",
      paths: [
        {
          id: "p1",
          points: [
            [-100, Number.NaN, 50],
            [12, Number.POSITIVE_INFINITY, -40],
          ],
        },
      ],
      layers: [
        {
          type: "particles",
          count: 9999,
          life: [1.2, 0.2],
          intensity: Number.NaN,
          core: 0.98,
          grad: ["not-a-color", "#0af", "#123456"],
        },
        {
          type: "ribbon",
          pathId: "p1",
          strands: 48,
          intensity: 9.5,
          core: 0.95,
          grad: ["#112233", "#3399ff"],
        },
        {
          type: "screen",
          flashAmt: 0.9,
          shakeAmp: 2.5,
          shakeFreq: 100,
          flashColor: "bad",
        },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.recipe.durationSec).toBe(VFX_RECIPE_LIMITS.maxDurationSec);
    expect(res.recipe.paths[0]!.points[0]).toEqual([-25, 0, 25]);
    expect(res.recipe.paths[0]!.points[1]).toEqual([12, 0, -25]);

    const p = res.recipe.layers[0]!;
    expect(p.type).toBe("particles");
    if (p.type === "particles") {
      expect(p.count).toBe(400);
      expect(p.life).toEqual([0.2, 1.2]);
      expect(p.core).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxDaylightCoreStandard);
      expect(p.grad[0]!.c).toMatch(/^#[0-9a-f]{6}$/);
      expect(p.grad[1]!.c).toBe("#00aaff");
    }

    const r = res.recipe.layers[1]!;
    expect(r.type).toBe("ribbon");
    if (r.type === "ribbon") {
      expect(r.strands).toBe(12);
      expect(r.intensity).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxDaylightIntensitySurface);
      expect(r.core).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxDaylightCoreStandard);
    }

    const s = res.recipe.layers[2]!;
    expect(s.type).toBe("screen");
    if (s.type === "screen") {
      expect(s.flashAmt).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxScreenFlashDaylight);
      expect(s.shakeAmp).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxScreenShakeAmp);
      expect(s.shakeFreq).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxScreenShakeFreq);
    }

    expect(res.warnings.length).toBeGreaterThanOrEqual(8);
  });

  it("auto-patches unmasked solid-white plane meshes and warns on flat white daylight gradients", () => {
    const res = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "anti-white-plane",
      name: "Anti White Plane",
      surfaceMode: "daylight",
      layers: [
        {
          type: "mesh",
          prim: "plane",
          noise: "none",
          fadeV0: 0,
          fadeV1: 0,
          fill: 1,
          core: 0.9,
          intensity: 4.5,
          grad: ["#ffffff", "#fefefe"],
        },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const m = res.recipe.layers[0]!;
    expect(m.type).toBe("mesh");
    if (m.type === "mesh") {
      expect(m.fadeV0).toBeGreaterThan(0);
      expect(m.fadeV1).toBeGreaterThan(0);
      expect(m.core).toBeLessThanOrEqual(0.5);
      expect(m.intensity).toBeLessThanOrEqual(VFX_RECIPE_LIMITS.maxDaylightIntensitySurface);
    }
    expect(res.warnings.some((w) => /unmasked plane/i.test(w))).toBe(true);
    expect(res.warnings.some((w) => /near-white gradient/i.test(w))).toBe(true);
  });

  it("rejects invalid IDs, wrong schemaVersion, unknown basePreset, missing spatial layers, and over-budget paths/layers", () => {
    expect(sanitizeVfxRecipe({ schemaVersion: 2, id: "ok", name: "Ok", layers: [{ type: "mesh" }] }).ok).toBe(false);
    expect(sanitizeVfxRecipe({ schemaVersion: 1, id: "../escape", name: "Bad", layers: [{ type: "mesh" }] }).ok).toBe(false);
    expect(sanitizeVfxRecipe({ schemaVersion: 1, id: "constructor", name: "Bad", layers: [{ type: "mesh" }] }).ok).toBe(false);
    expect(sanitizeVfxRecipe({ schemaVersion: 1, id: "ok", name: "   ", layers: [{ type: "mesh" }] }).ok).toBe(false);
    expect(sanitizeVfxRecipe({ schemaVersion: 1, id: "ok", name: "Ok", basePreset: "does-not-exist" }).ok).toBe(false);

    // No spatial layers on original recipe
    const screenOnly = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "screen-only",
      name: "Screen Only",
      layers: [{ type: "screen", flashAmt: 0.1 }],
    });
    expect(screenOnly.ok).toBe(false);
    expect(screenOnly.issues.some((i) => i.code === "NO_SPATIAL_LAYERS")).toBe(true);

    // Too many layers (> 12)
    const tooManyLayers = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "too-many",
      name: "Too Many",
      layers: Array.from({ length: 13 }, (_, i) => ({ type: "mesh", name: `m${i}` })),
    });
    expect(tooManyLayers.ok).toBe(false);
    expect(tooManyLayers.issues.some((i) => i.code === "TOO_MANY_LAYERS")).toBe(true);

    // Too many paths (> 8) and too many points (> 32)
    const tooManyPaths = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "many-paths",
      name: "Many Paths",
      paths: Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, points: [[0, 0, 0], [1, 1, 1]] })),
      layers: [{ type: "mesh" }],
    });
    expect(tooManyPaths.ok).toBe(false);
    expect(tooManyPaths.issues.some((i) => i.code === "TOO_MANY_PATHS")).toBe(true);

    const tooManyPoints = sanitizeVfxRecipe({
      schemaVersion: 1,
      id: "many-pts",
      name: "Many Points",
      paths: [{ id: "p0", points: Array.from({ length: 33 }, (_, i) => [i * 0.1, 0, 0]) }],
      layers: [{ type: "mesh" }],
    });
    expect(tooManyPoints.ok).toBe(false);
    expect(tooManyPoints.issues.some((i) => i.code === "INVALID_PATH_POINTS_COUNT")).toBe(true);

    // Ribbon missing pathId fails closed
    expect(() =>
      parseVfxRecipe({
        schemaVersion: 1,
        id: "no-path-ribbon",
        name: "No Path Ribbon",
        layers: [{ type: "ribbon" }],
      }),
    ).toThrow(/MISSING_RIBBON_PATH|requires a valid pathId/i);
  });
});
