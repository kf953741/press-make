import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BuiltArtifactSchema, isValidBase32Digest } from "@pressmake/protocol";
import { Phaser2DEngineAdapter } from "./adapter.js";
import {
  SunlitCoveSim,
  type CoveLevelData,
  type SunlitTuningValues,
} from "../templates/sunlit-cove/src/game/sim.js";

describe("@pressmake/engine-phaser-2d — Sunlit Cove scaffold, constrained build, sim.ts propagation & deterministic sim", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-phaser-test-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("scaffolds Sunlit Cove, propagates sim.ts edits into digest, rejects non-empty scaffold/escape imports/reserved assets", async () => {
    const adapter = new Phaser2DEngineAdapter();
    const workspaceDir = path.join(tmpRoot, "work");
    const outDir = path.join(tmpRoot, "out");

    await adapter.scaffold(workspaceDir, "sunlit-cove", "Sunlit Cove");
    // Repeated scaffold into non-empty dir or unknown skeleton MUST fail (P0-7)
    await expect(adapter.scaffold(workspaceDir, "sunlit-cove", "Overwrite")).rejects.toThrow(
      /non-empty/,
    );
    await expect(adapter.scaffold(path.join(tmpRoot, "bad"), "../etc", "Bad")).rejects.toThrow(
      /disallowed/,
    );

    const validation = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);

    const built = await adapter.build(workspaceDir, outDir, { timeoutMs: 30_000 });
    BuiltArtifactSchema.parse(built);
    expect(isValidBase32Digest(built.artifactDigestLabel)).toBe(true);
    expect(built.manifest.entry).toBe("index.html");
    expect(built.manifest.files.map((f) => f.path)).toEqual([
      "assets/hero-boat.png",
      "assets/main.js",
      "assets/style.css",
      "assets/title-backdrop.png",
      "index.html",
    ]);

    const mainJsStat = await stat(path.join(outDir, "assets/main.js"));
    expect(mainJsStat.size).toBeGreaterThan(100_000);

    // Determinism check: building identical source twice yields exact same digest
    const built2 = await adapter.build(workspaceDir, path.join(tmpRoot, "out2"), {
      timeoutMs: 30_000,
    });
    expect(built2.artifactDigestHex).toBe(built.artifactDigestHex);

    // P0-6 regression: modifying src/game/sim.ts MUST change the built artifact digest!
    const simPath = path.join(workspaceDir, "src/game/sim.ts");
    const origSim = await readFile(simPath, "utf8");
    await writeFile(simPath, origSim.replace("score: 0,", "score: 77,"), "utf8");
    const builtModified = await adapter.build(workspaceDir, path.join(tmpRoot, "out-mod"), {
      timeoutMs: 30_000,
    });
    expect(builtModified.artifactDigestHex).not.toBe(built.artifactDigestHex);
    await writeFile(simPath, origSim, "utf8");

    // P0-6: Static assets/main.js filename collision MUST be rejected!
    await writeFile(path.join(workspaceDir, "assets/main.js"), "alert(1);", "utf8");
    await expect(
      adapter.build(workspaceDir, path.join(tmpRoot, "out-collide"), { timeoutMs: 30_000 }),
    ).rejects.toThrow(/reserved generated bundle/);
    await rm(path.join(workspaceDir, "assets/main.js"));

    // P0-3: Out-of-root / unauthorized imports MUST fail validate!
    const mainPath = path.join(workspaceDir, "src/main.ts");
    const origMain = await readFile(mainPath, "utf8");
    await writeFile(mainPath, `import fs from "node:fs";\nvoid fs;\n${origMain}`, "utf8");
    const badVal = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(badVal.ok).toBe(false);

    await writeFile(mainPath, `import x from "../../../../etc/passwd";\nvoid x;\n${origMain}`, "utf8");
    const escapeVal = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(escapeVal.ok).toBe(false);
  });

  it("runs Sunlit Cove deterministic fixed-step sim through rings, upgrade, clear, and clean restart", async () => {
    const levelRaw = await readFile(
      new URL("../templates/sunlit-cove/src/levels/cove-routes.json", import.meta.url),
      "utf8",
    );
    const cfgRaw = await readFile(
      new URL("../templates/sunlit-cove/src/config.json", import.meta.url),
      "utf8",
    );
    const level = JSON.parse(levelRaw) as CoveLevelData;
    const tuning = (JSON.parse(cfgRaw) as { values: SunlitTuningValues }).values;

    const simA = new SunlitCoveSim(level, tuning, 42);
    const simB = new SunlitCoveSim(level, tuning, 42);

    simA.start();
    simB.start();

    for (let i = 0; i < 120; i++) {
      const inp = { left: false, right: false, boost: i === 5 };
      simA.step(inp);
      simB.step(inp);
    }

    expect(simA.state.player).toEqual(simB.state.player);
    expect(simA.state.passedRingIds).toContain("ring-1");
    expect(simA.state.score).toBeGreaterThan(0);

    simA.restart(42, true);
    expect(simA.state.score).toBe(0);
    expect(simA.state.hull).toBe(3);
    expect(simA.state.passedRingIds).toEqual([]);
    expect(simA.state.player.y).toBe(level.spawn.y);
  });
});
