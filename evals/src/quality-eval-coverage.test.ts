import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

interface EvalCase {
  id: string;
  split: "dev" | "holdout";
  family: string;
  prompt: string;
  followUpPrompt?: string;
  watchFor: string;
}

const BASELINE_CASE_IDS = [
  "evidence-desk",
  "clay-wheel",
  "paper-jelly",
  "rooftop-post",
  "orchard-orders",
  "tidal-bridges",
  "kite-paper",
  "seed-ledger",
  "glass-clock",
  "ink-dialogue",
  "tile-scale",
  "lantern-score",
  "silk-screen",
  "moon-rover",
  "signal-box",
  "museum-tags",
  "moss-glass",
  "train-windows",
  "shadow-fold",
  "puddle-conductor",
  "boardwalk-delivery",
  "harbor-market",
  "tape-mystery",
  "comet-orchard",
  "floodgate-rescue",
  "foldlight-island",
] as const;

describe("@pressmake/evals — generation benchmark case coverage", () => {
  it("preserves all 26 baseline cases and covers 2D feel, 3D humanoid, multi-turn fidelity, and Godot 3D Web", async () => {
    const raw = await readFile(new URL("../generation/cases.json", import.meta.url), "utf8");
    const cases = JSON.parse(raw) as EvalCase[];

    expect(Array.isArray(cases)).toBe(true);
    expect(cases.length).toBeGreaterThanOrEqual(30);

    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const baseId of BASELINE_CASE_IDS) {
      expect(ids).toContain(baseId);
    }

    for (const entry of cases) {
      expect(typeof entry.id).toBe("string");
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(["dev", "holdout"]).toContain(entry.split);
      expect(typeof entry.family).toBe("string");
      expect(entry.family.trim().length).toBeGreaterThan(0);
      expect(typeof entry.prompt).toBe("string");
      expect(entry.prompt.trim().length).toBeGreaterThan(10);
      expect(typeof entry.watchFor).toBe("string");
      expect(entry.watchFor.trim().length).toBeGreaterThan(5);
      if (entry.followUpPrompt !== undefined) {
        expect(typeof entry.followUpPrompt).toBe("string");
        expect(entry.followUpPrompt.trim().length).toBeGreaterThan(10);
        expect(entry.followUpPrompt.trim()).not.toBe(entry.prompt.trim());
      }
    }

    // 1. 2D action feel & sprite animation holdout (Juice2D + AudioDirector + 2D visual gates)
    const action2d = cases.find((c) => c.family === "2d-action-feel" && c.split === "holdout");
    expect(action2d).toBeDefined();
    expect(action2d!.prompt).toMatch(/Juice2D|AudioDirector|顿帧|视差/);

    // 2. 3D humanoid melee/action holdout (AnimationGraph + rigging + occlusion/safe-area)
    const humanoid3d = cases.find((c) => c.family === "3d-humanoid-action" && c.split === "holdout");
    expect(humanoid3d).toBeDefined();
    expect(humanoid3d!.prompt).toMatch(/AnimationGraph|绑骨|遮挡/);

    // 3. Multi-turn fidelity iteration with optional followUpPrompt
    const multiTurn = cases.filter((c) => typeof c.followUpPrompt === "string" && c.followUpPrompt.trim().length > 0);
    expect(multiTurn.length).toBeGreaterThanOrEqual(1);
    expect(multiTurn.some((c) => c.family === "multi-turn-fidelity")).toBe(true);

    // 4. Godot 3D Web quality (gl_compatibility + Brotli size governance)
    const godotWeb = cases.find((c) => c.family === "godot-3d-web");
    expect(godotWeb).toBeDefined();
    expect(godotWeb!.prompt).toMatch(/gl_compatibility/);
    expect(godotWeb!.prompt).toMatch(/Brotli/);
  });
});
