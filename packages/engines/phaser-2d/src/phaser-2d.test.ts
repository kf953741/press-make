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
import {
  hitTestProjectedObjects,
  isLocalPreviewBridgeHost,
  sanitizeWhitelistedTuningPatch,
  validateBridgeHandshake,
} from "../templates/sunlit-cove/src/game/previewBridge.js";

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

  it("enforces dormant preview bridge security guards, whitelisted tuning clamping, and DPI-independent object picking", () => {
    expect(isLocalPreviewBridgeHost("127.0.0.1")).toBe(true);
    expect(isLocalPreviewBridgeHost("localhost")).toBe(true);
    expect(isLocalPreviewBridgeHost("[::1]")).toBe(true);
    expect(isLocalPreviewBridgeHost("html-classic.itch.zone")).toBe(false);
    expect(isLocalPreviewBridgeHost("127.0.0.1.evil.test")).toBe(false);

    const meta = {
      protocolVersion: 1 as const,
      nonce: "deadbeef0123456789abcdef01234567",
      parentOrigin: "pressmake://workbench",
    };
    const validMsg = { type: "pm:bridge:connect", protocolVersion: 1, nonce: meta.nonce };
    expect(
      validateBridgeHandshake({
        meta,
        origin: "pressmake://workbench",
        sourceMatchesParent: true,
        data: validMsg,
        portsCount: 1,
      }),
    ).toBe(true);
    // Reject wrong origin, wrong nonce, non-parent source, missing port, wrong protocol version
    expect(
      validateBridgeHandshake({
        meta,
        origin: "https://evil.example",
        sourceMatchesParent: true,
        data: validMsg,
        portsCount: 1,
      }),
    ).toBe(false);
    expect(
      validateBridgeHandshake({
        meta,
        origin: "pressmake://workbench",
        sourceMatchesParent: true,
        data: { ...validMsg, nonce: "00000000000000000000000000000000" },
        portsCount: 1,
      }),
    ).toBe(false);
    expect(
      validateBridgeHandshake({
        meta,
        origin: "pressmake://workbench",
        sourceMatchesParent: false,
        data: validMsg,
        portsCount: 1,
      }),
    ).toBe(false);
    expect(
      validateBridgeHandshake({
        meta,
        origin: "pressmake://workbench",
        sourceMatchesParent: true,
        data: validMsg,
        portsCount: 0,
      }),
    ).toBe(false);

    // Reject untrusted non-workbench loopback parentOrigin even if origin matches meta.parentOrigin!
    expect(
      validateBridgeHandshake({
        meta: { ...meta, parentOrigin: "http://localhost:8080" },
        origin: "http://localhost:8080",
        sourceMatchesParent: true,
        data: validMsg,
        portsCount: 1,
      }),
    ).toBe(false);

    const specs = [
      { key: "turnRate", type: "number" as const, min: 1.8, max: 4.8, step: 0.1 },
      { key: "boostMultiplier", type: "number" as const, min: 1.25, max: 2.2, step: 0.05 },
      { key: "reducedMotion", type: "boolean" as const },
    ];
    const clean = sanitizeWhitelistedTuningPatch(
      {
        turnRate: 99,
        boostMultiplier: 0.2,
        reducedMotion: true,
        score: 999999,
        __proto__: { polluted: true },
      },
      specs,
    );
    expect(clean).toEqual({
      turnRate: 4.8,
      boostMultiplier: 1.25,
      reducedMotion: true,
    });
    // Step-grid quantization matches save schema (`4.15` -> `4.2` on step `0.1`)
    expect(sanitizeWhitelistedTuningPatch({ turnRate: 4.15 }, specs)).toEqual({
      turnRate: 4.2,
    });

    const hit = hitTestProjectedObjects(
      [
        {
          objectId: "headwind-zone",
          label: "逆风带",
          kind: "zone",
          worldX: 500,
          worldY: 500,
          screenBounds: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
        },
        {
          objectId: "hero-sailboat",
          label: "主角帆船",
          kind: "player",
          worldX: 500,
          worldY: 500,
          screenBounds: { x: 0.47, y: 0.68, w: 0.06, h: 0.09 },
        },
      ],
      0.5,
      0.72,
    );
    expect(hit?.objectId).toBe("hero-sailboat");
    expect(hitTestProjectedObjects([], 0.5, 0.5)).toBeNull();
    expect(hitTestProjectedObjects([], 1.2, 0.5)).toBeNull();
  });
});
