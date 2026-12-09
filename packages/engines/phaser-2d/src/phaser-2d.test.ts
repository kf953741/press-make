import { mkdtemp, readFile, rm, truncate, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeTrackedSourceDigest, sha256FileStreaming } from "@pressmake/protocol/node";
import { AssetsManifestSchema, BuiltArtifactSchema, GameConfigSchema, isValidBase32Digest } from "@pressmake/protocol";
import { Phaser2DEngineAdapter } from "./adapter.js";
import {
  COMBAT_FEEL_2D_PROFILES,
  createCombatFeel2D,
  synthesizeCombatFeel2DBuffers,
} from "./combat-feel-2d.js";
import {
  SunlitCoveSim,
  type CoveLevelData,
  type SunlitTuningValues,
} from "../templates/sunlit-cove/src/game/sim.js";
import {
  CozyGardenSim,
  type CozyGardenTuningValues,
} from "../templates/cozy-garden/src/game/sim.js";
import { NeonAudio } from "../templates/neon-survivor/src/game/audio.js";
import { NeonSurvivorSim, type SurvivorTuningValues } from "../templates/neon-survivor/src/game/sim.js";
import { DashAudio, PixelDashAudio } from "../templates/pixel-dash/src/game/audio.js";
import { PixelDashSim, type DashTuningValues } from "../templates/pixel-dash/src/game/sim.js";
import {
  hitTestProjectedObjects,
  initDormantPreviewBridge,
  isLocalPreviewBridgeHost,
  sanitizeWhitelistedTuningPatch,
  validateBridgeHandshake,
} from "../templates/sunlit-cove/src/game/previewBridge.js";

import { NeonSurvivorScene } from "../templates/neon-survivor/src/game/phaserScene.js";
import { PixelDashScene } from "../templates/pixel-dash/src/game/phaserScene.js";

vi.mock("phaser", () => ({ default: { Scene: class {} } }));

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

    const bigPath = path.join(workspaceDir, "assets", "..large.glb");
    await writeFile(bigPath, "glTF");
    await truncate(bigPath, 65 * 1024 * 1024);
    const bigBuilt = await adapter.build(workspaceDir, path.join(tmpRoot, "out-large"), { timeoutMs: 30_000 });
    expect(bigBuilt.builtFromSourceRev).toBe(await computeTrackedSourceDigest(workspaceDir));
    expect(bigBuilt.manifest.files.find((file) => file.path === "assets/..large.glb")).toMatchObject(
      await sha256FileStreaming(bigPath),
    );
    await rm(bigPath);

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

  it.each([550, 720])("accepts a live retry when the scene becomes ready at %ims", async (readyAtMs) => {
    vi.useFakeTimers();
    const started = Date.now();
    const meta = {
      protocolVersion: 1,
      nonce: "deadbeef0123456789abcdef01234567",
      parentOrigin: "pressmake://workbench",
    };
    const parent = {};
    const previewWindow = Object.assign(new EventTarget(), {
      parent,
      location: new URL("http://127.0.0.1:45678/?pm_bridge=1"),
      innerWidth: 800,
      innerHeight: 450,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
    vi.stubGlobal("window", previewWindow);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => meta }));
    const sim = {
      state: { sceneId: "cove-main", seed: 42, phase: "menu", tick: 0, score: 0,
        passedRingIds: [], hull: 3, maxHull: 3, boostCharge: 1 },
      level: { rings: [] },
      getTuning: () => ({ turnRate: 3.1 }),
    } as unknown as SunlitCoveSim;
    const clearInputs = vi.fn();
    const suspendAudio = vi.fn();
    const dispose = initDormantPreviewBridge({
      sim,
      specs: [],
      isReady: () => Date.now() - started >= readyAtMs,
      projectObjects: () => [],
      setSelectedObjectId: vi.fn(),
      clearInputs,
      suspendAudio,
      restartRun: vi.fn(),
    });
    const postConnect = (port: object, origin = meta.parentOrigin, nonce = meta.nonce, source = parent) => {
      previewWindow.dispatchEvent(Object.assign(new Event("message"), {
        origin,
        source,
        data: { type: "pm:bridge:connect", nonce, protocolVersion: 1 },
        ports: [port],
      }));
    };
    const makePort = () => ({
      onmessage: null as ((event: { data: object }) => void) | null,
      start: vi.fn(),
      close: vi.fn(),
      postMessage: vi.fn(),
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      const timedOut = makePort();
      postConnect(timedOut);
      await vi.advanceTimersByTimeAsync(500);
      expect(timedOut.postMessage).not.toHaveBeenCalled();

      // The parent has closed its end. A ready announcement can be sent here,
      // but it cannot be received by that attempt.
      await vi.advanceTimersByTimeAsync(99);
      if (readyAtMs < 599) {
        expect(timedOut.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "pm:bridge:ready" }));
      }
      const retry = makePort();
      postConnect(retry);
      await vi.advanceTimersByTimeAsync(200);
      expect(timedOut.close).toHaveBeenCalledOnce();
      expect(retry.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "pm:bridge:ready",
        nonce: meta.nonce,
      }));
      expect(retry.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "pm:bridge:projection" }));

      const rejected = makePort();
      postConnect(rejected, "http://127.0.0.1:45678");
      postConnect(rejected, meta.parentOrigin, "wrong-nonce");
      postConnect(rejected, meta.parentOrigin, meta.nonce, {});
      expect(rejected.start).not.toHaveBeenCalled();
      expect(retry.close).not.toHaveBeenCalled();

      retry.onmessage?.({ data: { type: "pm:bridge:teardown", reqId: "teardown" } });
      expect(retry.postMessage).toHaveBeenCalledWith({ type: "pm:bridge:torn_down", reqId: "teardown" });
      expect(retry.close).toHaveBeenCalledOnce();
      expect(clearInputs).toHaveBeenCalledOnce();
      expect(suspendAudio).toHaveBeenCalledOnce();
      postConnect(rejected);
      expect(rejected.start).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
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

  it("scaffolds, validates, builds, and runs deterministic sandbox-pointer sim + clean restart for cozy-garden", async () => {
    const adapter = new Phaser2DEngineAdapter();
    const workspaceDir = path.join(tmpRoot, "cozy-work");
    const outDir = path.join(tmpRoot, "cozy-out");

    await adapter.scaffold(workspaceDir, "cozy-garden", "My Cozy Garden");

    const profile = adapter.playtestProfile({
      projectId: "proj-cozy",
      name: "My Cozy Garden",
      engineId: "phaser-2d",
      skeletonId: "cozy-garden",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    expect(profile.defaultSceneId).toBe("garden-glade");
    expect(profile.gameplayMode).toBe("sandbox-pointer");
    expect(profile.defaultSeed).toBe(42);

    const rawCfg = JSON.parse(await readFile(path.join(workspaceDir, "src/config.json"), "utf8")) as Record<string, unknown>;
    const parsedCfg = GameConfigSchema.parse(rawCfg);
    expect(parsedCfg.playtestMode).toBe("sandbox-pointer");
    expect(rawCfg.defaultSeed).toBe(42);
    expect(parsedCfg.specs.map((s) => s.key)).toEqual(expect.arrayContaining(["brushRadius", "flowerDensity", "windStrength", "sunWarmth"]));

    const manifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(workspaceDir, "src/assets.manifest.json"), "utf8")),
    );
    for (const slot of manifest.slots) {
      const absAsset = path.join(workspaceDir, slot.adoptedPath);
      const digest = await sha256FileStreaming(absAsset);
      expect(digest.sha256Hex).toBe(slot.adoptedHash);
      const pngBuf = await readFile(absAsset);
      expect(pngBuf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (slot.expectedWidth && slot.expectedHeight) {
        expect(pngBuf.readUInt32BE(16)).toBe(slot.expectedWidth);
        expect(pngBuf.readUInt32BE(20)).toBe(slot.expectedHeight);
      }
    }

    const validation = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
    expect(validation.issues).toEqual([]);

    const built = await adapter.build(workspaceDir, outDir, { timeoutMs: 30_000 });
    BuiltArtifactSchema.parse(built);
    expect(isValidBase32Digest(built.artifactDigestLabel)).toBe(true);
    expect(built.manifest.files.map((f) => f.path)).toEqual([
      "assets/garden-tile.png",
      "assets/main.js",
      "assets/style.css",
      "assets/title-backdrop.png",
      "index.html",
    ]);
    const builtAgain = await adapter.build(workspaceDir, path.join(tmpRoot, "cozy-out-2"), { timeoutMs: 30_000 });
    expect(builtAgain.artifactDigestHex).toBe(built.artifactDigestHex);

    // Deterministic sandbox painting + clean restart
    const sim = new CozyGardenSim(parsedCfg.values as unknown as CozyGardenTuningValues, 42);
    const baselineFlowers = sim.state.flowerCount;
    expect(sim.state.wallCount).toBe(0);
    sim.start();
    const ev1 = sim.beginStroke(600, 360);
    const ev2 = sim.continueStroke(660, 370);
    const ev3 = sim.continueStroke(720, 380);
    sim.endStroke();
    expect([...ev1, ...ev2, ...ev3].map((e) => e.event)).toContain("placed_structure");
    expect(sim.state.recentEvents).toContain("placed_structure");
    expect(sim.state.wallCount).toBeGreaterThanOrEqual(3);
    expect(sim.state.flowerCount).toBeGreaterThan(baselineFlowers);

    sim.setTool("cottage");
    sim.beginStroke(480, 420);
    sim.endStroke();
    expect(sim.state.cottageCount).toBe(2);
    sim.step();
    expect(sim.state.tick).toBe(1);

    sim.restart(42, true);
    expect(sim.state.tick).toBe(0);
    expect(sim.state.phase).toBe("playing");
    expect(sim.state.wallCount).toBe(0);
    expect(sim.state.cottageCount).toBe(1);
    expect(sim.state.flowerCount).toBe(baselineFlowers);
    expect(sim.state.walls).toEqual([]);
  });

  it.each([
    { skeletonId: "blank", title: "Blank Starter" },
    { skeletonId: "neon-survivor", title: "Neon Survivor" },
    { skeletonId: "pixel-dash", title: "Pixel Dash" },
  ])("scaffolds, validates, and builds %s with bundled @pressmake/game-sdk presentation capabilities", async ({ skeletonId, title }) => {
    const adapter = new Phaser2DEngineAdapter();
    const workspaceDir = path.join(tmpRoot, `${skeletonId}-work`);
    const outDir = path.join(tmpRoot, `${skeletonId}-out`);

    await adapter.scaffold(workspaceDir, skeletonId, title);
    if (skeletonId === "blank") {
      const mainPath = path.join(workspaceDir, "src/main.ts");
      const main = await readFile(mainPath, "utf8");
      await writeFile(mainPath, `import { mountUiSkinBundle } from "@pressmake/game-sdk/ui-surface";\nvoid mountUiSkinBundle;\n${main}`);
    }
    const validation = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
    expect(validation.issues).toEqual([]);

    const built = await adapter.build(workspaceDir, outDir, { timeoutMs: 30_000 });
    BuiltArtifactSchema.parse(built);
    expect(isValidBase32Digest(built.artifactDigestLabel)).toBe(true);
    expect(built.manifest.entry).toBe("index.html");

    const bundleJs = await readFile(path.join(outDir, "assets/main.js"), "utf8");
    // AudioDirector + Juice2D + StageDirectEditBridge must survive minification in every upgraded template.
    expect(bundleJs).toContain("pm:bridge:projection");
    expect(bundleJs).toContain("synth:");
    expect(bundleJs).toContain("Unknown feel intensity");

    const rebuilt = await adapter.build(workspaceDir, path.join(tmpRoot, `${skeletonId}-out2`), { timeoutMs: 30_000 });
    expect(rebuilt.artifactDigestHex).toBe(built.artifactDigestHex);
  }, 60_000);

  it("preserves NeonSurvivorSim & PixelDashSim determinism and AudioDirector wrapper compatibility", async () => {
    const neonCfg = JSON.parse(
      await readFile(new URL("../templates/neon-survivor/src/config.json", import.meta.url), "utf8"),
    ) as { values: SurvivorTuningValues };
    const neonA = new NeonSurvivorSim(neonCfg.values, 42);
    const neonB = new NeonSurvivorSim(neonCfg.values, 42);
    neonA.start();
    neonB.start();
    for (let i = 0; i < 90; i++) {
      const inp = { left: false, right: i % 3 === 0, up: i % 5 === 0, down: false, boost: i === 10 };
      neonA.step(inp);
      neonB.step(inp);
    }
    const neonScene = new NeonSurvivorScene(neonA, () => ({ left: false, right: true, up: false, down: false, boost: false }), () => {});
    vi.spyOn(neonScene as unknown as { drawWorld(): void }, "drawWorld").mockImplementation(() => {});
    neonScene.getJuice().hitStop.trigger(110);
    neonScene.update(0, 17);
    expect(neonScene.getJuiceSnapshot()?.hitStop.combatFrozen).toBe(true);
    neonB.step({ left: false, right: true, up: false, down: false, boost: false });
    expect(neonA.state).toEqual(neonB.state);
    neonA.restart(42, true);
    expect(neonA.state.tick).toBe(0);
    expect(neonA.state.score).toBe(0);

    const dashCfg = JSON.parse(
      await readFile(new URL("../templates/pixel-dash/src/config.json", import.meta.url), "utf8"),
    ) as { values: DashTuningValues };
    const dashA = new PixelDashSim(dashCfg.values, 42);
    const dashB = new PixelDashSim(dashCfg.values, 42);
    dashA.start();
    dashB.start();
    for (let i = 0; i < 60; i++) {
      const inp = { left: false, right: true, jump: i === 4, dash: i === 12 };
      dashA.step(inp);
      dashB.step(inp);
    }
    const dashScene = new PixelDashScene(dashA, () => ({ left: false, right: true, jump: false, dash: false }), () => {});
    vi.spyOn(dashScene as unknown as { drawWorld(): void }, "drawWorld").mockImplementation(() => {});
    dashScene.getJuice().hitStop.trigger(110);
    dashScene.update(0, 17);
    expect(dashScene.getJuiceSnapshot()?.hitStop.combatFrozen).toBe(true);
    dashB.step({ left: false, right: true, jump: false, dash: false });
    expect(dashA.state).toEqual(dashB.state);
    dashA.restart(42, true);
    expect(dashA.state.tick).toBe(0);
    expect(dashA.state.score).toBe(0);

    // Audio wrappers stay SSR/headless safe while delegating to AudioDirector
    expect(PixelDashAudio).toBe(DashAudio);
    const neonAudio = new NeonAudio();
    const dashAudio = new DashAudio();
    await neonAudio.unlock();
    await dashAudio.unlock();
    neonAudio.playEvent({ tick: 1, event: "hazard_hit" });
    dashAudio.playEvent({ tick: 1, event: "upgrade_selected" });
    neonAudio.setMuted(true);
    expect(neonAudio.isMuted()).toBe(true);
    expect(neonAudio.getAudioMetrics().busDb.music).toBe(-18);
    expect(dashAudio.getAudioMetrics().limiterThresholdDb).toBe(-3);
    neonAudio.suspendAll();
    dashAudio.suspendAll();
  });

  it("distinguishes first kill / enemy kills from player damage in CombatFeel2D and neon-survivor while respecting reducedMotion", async () => {
    const feel = createCombatFeel2D({ reducedMotion: false });

    // First kill vs normal kill vs player hit profile hierarchy
    expect(COMBAT_FEEL_2D_PROFILES.first_kill.hitStopMs).toBeGreaterThan(
      COMBAT_FEEL_2D_PROFILES.enemy_kill.hitStopMs,
    );
    expect(COMBAT_FEEL_2D_PROFILES.player_hit.hitStopMs).toBeGreaterThan(
      COMBAT_FEEL_2D_PROFILES.first_kill.hitStopMs,
    );
    expect(COMBAT_FEEL_2D_PROFILES.first_kill.edgeFlashAlpha).toBe(0);
    expect(COMBAT_FEEL_2D_PROFILES.player_hit.edgeFlashAlpha).toBeGreaterThan(0.3);

    const firstKill = feel.triggerKill({ x: 120, y: -40 });
    expect(firstKill.isFirstKill).toBe(true);
    expect(firstKill.kind).toBe("first_kill");
    expect(firstKill.secondaryRingRadius).toBeGreaterThan(0);
    expect(feel.getState().edgeFlashAlpha).toBe(0);
    expect(feel.getState().recoilX).toBe(0);

    const secondKill = feel.triggerKill({ x: 80, y: 10, enemyTier: "normal" });
    expect(secondKill.isFirstKill).toBe(false);
    expect(secondKill.kind).toBe("enemy_kill");
    expect(secondKill.secondaryRingRadius).toBe(0);

    // Player hit from attacker on the right (+100, 0) recoils hero/camera toward -X and triggers crimson edge vignette
    const dmg = feel.triggerPlayerHit({ playerX: 0, playerY: 0, sourceX: 100, sourceY: 0 });
    expect(dmg.dirX).toBeCloseTo(-1, 5);
    expect(dmg.dirY).toBeCloseTo(0, 5);
    expect(dmg.edgeFlashAlpha).toBeGreaterThan(0.3);
    expect(feel.getState().recoilX).toBeLessThan(-5);
    expect(feel.getState().edgeFlashAlpha).toBeGreaterThan(0.3);

    // Recoil & edge vignette decay cleanly over time
    for (let i = 0; i < 45; i++) feel.step(1 / 60);
    expect(feel.getState().edgeFlashAlpha).toBe(0);
    expect(Math.abs(feel.getState().recoilX)).toBeLessThan(0.1);

    // Reduced motion disables hit-stop & knockback recoil and softens edge flash
    feel.reset();
    feel.setReducedMotion(true);
    const rmKill = feel.triggerKill({ x: 0, y: 0 });
    expect(rmKill.hitStopMs).toBe(0);
    expect(rmKill.trauma).toBe(0);
    const rmHit = feel.triggerPlayerHit({ playerX: 0, playerY: 0, sourceX: 50, sourceY: 0 });
    expect(rmHit.hitStopMs).toBe(0);
    expect(rmHit.recoilPx).toBe(0);
    expect(rmHit.edgeFlashAlpha).toBeLessThanOrEqual(0.18);
    expect(feel.getState().recoilX).toBe(0);

    // Verify spectral contrast between bright high-frequency kill SFX and dark low-frequency player_hit warning SFX
    const fakeAudioCtx = {
      sampleRate: 22050,
      createBuffer(_ch: number, len: number, sr: number) {
        const data = new Float32Array(len);
        return { duration: len / sr, length: len, sampleRate: sr, numberOfChannels: 1, getChannelData: () => data };
      },
    };
    const zeroCrossingRate = (samples: Float32Array) => {
      let crossings = 0;
      for (let i = 1; i < samples.length; i++) {
        if ((samples[i - 1]! >= 0) !== (samples[i]! >= 0)) crossings += 1;
      }
      return crossings / samples.length;
    };
    const killBufs = synthesizeCombatFeel2DBuffers(fakeAudioCtx, "enemy_kill");
    const firstKillBufs = synthesizeCombatFeel2DBuffers(fakeAudioCtx, "first_kill");
    const hitBufs = synthesizeCombatFeel2DBuffers(fakeAudioCtx, "player_hit");
    expect(killBufs.length).toBeGreaterThanOrEqual(2);
    expect(firstKillBufs.length).toBeGreaterThanOrEqual(2);
    expect(hitBufs.length).toBeGreaterThanOrEqual(2);
    // Kill SFX must have markedly higher frequency content (ZCR) than the low-frequency damage warning thud
    expect(zeroCrossingRate(killBufs[0]!.getChannelData(0))).toBeGreaterThan(
      zeroCrossingRate(hitBufs[0]!.getChannelData(0)) * 2.5,
    );
    expect(zeroCrossingRate(firstKillBufs[0]!.getChannelData(0))).toBeGreaterThan(
      zeroCrossingRate(hitBufs[0]!.getChannelData(0)) * 2.5,
    );

    // Verify NeonSurvivorScene wires first_kill & hazard_hit distinctly without breaking sim determinism
    const neonCfg = JSON.parse(
      await readFile(new URL("../templates/neon-survivor/src/config.json", import.meta.url), "utf8"),
    ) as { values: SurvivorTuningValues };
    const sim = new NeonSurvivorSim(neonCfg.values, 42);
    sim.start();
    const scene = new NeonSurvivorScene(
      sim,
      () => ({ left: false, right: false, up: false, down: false, boost: false }),
      () => {},
    );
    scene.handleJuiceEvents([{ tick: 10, event: "objective_hit" }]);
    expect(scene.getCombatFeelSnapshot()?.firstKillTriggered).toBe(true);
    expect(scene.getCombatFeelSnapshot()?.edgeFlashAlpha).toBe(0);
    expect(scene.getJuice().hitStop.active).toBe(true);

    sim.state.enemies.push({
      id: "enemy-test",
      kind: "swarmer",
      x: sim.state.player.x + 12,
      y: sim.state.player.y,
      hp: 2,
      maxHp: 2,
      speed: 80,
      radius: 14,
      flashTicks: 0,
    });
    scene.handleJuiceEvents([{ tick: 12, event: "hazard_hit" }]);
    expect(scene.getCombatFeelSnapshot()?.edgeFlashAlpha).toBeGreaterThan(0.3);
    expect(scene.getCombatFeelSnapshot()?.recoilX).toBeLessThan(-5);

    const input = { left: false, right: true, up: false, down: false, boost: true };
    const headless = new NeonSurvivorSim(neonCfg.values, 42);
    headless.start();
    headless.state.enemies.push({ ...sim.state.enemies.at(-1)! });
    for (let tick = 0; tick < 120; tick++) {
      scene.stepSimulation(input);
      headless.step(input);
      expect(sim.state).toEqual(headless.state);
    }
  });

  it("bundles the framed Phaser safe-focus shim deterministically and still blocks internal raw shim imports", async () => {
    const adapter = new Phaser2DEngineAdapter();
    const workspaceDir = path.join(tmpRoot, "gate rush work");
    const out1 = path.join(tmpRoot, "gate rush out 1");
    const out2 = path.join(tmpRoot, "gate rush out 2");

    await adapter.scaffold(workspaceDir, "gate-rush", "Gate Rush Focus Test");
    const built1 = await adapter.build(workspaceDir, out1, { timeoutMs: 30_000 });
    const built2 = await adapter.build(workspaceDir, out2, { timeoutMs: 30_000 });
    expect(built2.artifactDigestHex).toBe(built1.artifactDigestHex);

    const bundledJs = await readFile(path.join(out1, "assets/main.js"), "utf8");
    expect(bundledJs).toContain("__pmSafeFocusGuarded");

    // User code MUST NOT be able to import the internal raw Phaser specifier directly.
    const mainPath = path.join(workspaceDir, "src/main.ts");
    const origMain = await readFile(mainPath, "utf8");
    await writeFile(mainPath, `import raw from "__pressmake_raw_phaser__";\nvoid raw;\n${origMain}`, "utf8");
    const badVal = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(badVal.ok).toBe(false);
    expect(badVal.issues).toContainEqual(expect.objectContaining({
      message: expect.stringContaining('Disallowed package import "__pressmake_raw_phaser__"'),
    }));

    // Explicit ESM imports expose the same guard while retaining Phaser's named exports.
    await writeFile(mainPath, `import { CANVAS, Game } from "phaser/dist/phaser.esm.js";\nnew Game({ type: CANVAS });\n`, "utf8");
    const esmOutput = path.join(tmpRoot, "gate rush esm");
    await adapter.build(workspaceDir, esmOutput, { timeoutMs: 30_000 });
    expect(await readFile(path.join(esmOutput, "assets/main.js"), "utf8")).toContain("__pmSafeFocusGuarded");
  });
});
