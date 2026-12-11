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
import { DashAudio, PixelDashAudio } from "../templates/pixel-dash/src/game/audio.js";
import { PixelDashSim, type DashTuningValues } from "../templates/pixel-dash/src/game/sim.js";
import { initDormantPreviewBridge } from "../templates/pixel-dash/src/game/previewBridge.js";
import { PixelDashScene } from "../templates/pixel-dash/src/game/phaserScene.js";

vi.mock("phaser", () => ({ default: { Scene: class {} } }));

describe("@pressmake/engine-phaser-2d — Pixel Dash & Gate Rush scaffold, constrained build, sim.ts propagation & deterministic sim", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-phaser-test-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("scaffolds Pixel Dash, propagates sim.ts edits into digest, rejects non-empty scaffold/escape imports/reserved assets", async () => {
    const adapter = new Phaser2DEngineAdapter();
    const workspaceDir = path.join(tmpRoot, "work");
    const outDir = path.join(tmpRoot, "out");

    await adapter.scaffold(workspaceDir, "pixel-dash", "Pixel Dash");
    // Repeated scaffold into non-empty dir or unknown skeleton MUST fail (P0-7)
    await expect(adapter.scaffold(workspaceDir, "pixel-dash", "Overwrite")).rejects.toThrow(
      /non-empty/,
    );
    await expect(adapter.scaffold(path.join(tmpRoot, "bad"), "../etc", "Bad")).rejects.toThrow(
      /disallowed/,
    );
    // Removed legacy templates MUST fail cleanly with disallowed error
    await expect(adapter.scaffold(path.join(tmpRoot, "removed"), "sunlit-cove", "Removed")).rejects.toThrow(
      /disallowed/,
    );

    const validation = await adapter.validate(workspaceDir, { timeoutMs: 30_000 });
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);

    const built = await adapter.build(workspaceDir, outDir, { timeoutMs: 30_000 });
    BuiltArtifactSchema.parse(built);
    expect(isValidBase32Digest(built.artifactDigestLabel)).toBe(true);
    expect(built.manifest.entry).toBe("index.html");
    const builtPaths = built.manifest.files.map((f) => f.path);
    expect(builtPaths).toContain("assets/main.js");
    expect(builtPaths).toContain("assets/style.css");
    expect(builtPaths).toContain("index.html");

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

  it("gracefully falls back defaultSceneId to main when an older project references a retired skeletonId", () => {
    const adapter = new Phaser2DEngineAdapter();
    const profile = adapter.playtestProfile({
      projectId: "proj-legacy",
      name: "Legacy Cove",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    expect(profile.defaultSceneId).toBe("main");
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
      state: { sceneId: "rooftop-run", seed: 42, phase: "menu", tick: 0, score: 0,
        lanternsCollected: 0, totalLanterns: 12, hull: 3, maxHull: 3 },
      boostCharge: 1,
      getTuning: () => ({ runSpeed: 280 }),
    } as unknown as PixelDashSim;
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

  it.each([
    { skeletonId: "blank", title: "Blank Starter" },
    { skeletonId: "pixel-dash", title: "Pixel Dash" },
    { skeletonId: "gate-rush", title: "Gate Rush" },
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
    expect(bundleJs).toContain("pm:bridge:projection");
    if (skeletonId !== "gate-rush") {
      expect(bundleJs).toContain("synth:");
      expect(bundleJs).toContain("Unknown feel intensity");
    }

    const rebuilt = await adapter.build(workspaceDir, path.join(tmpRoot, `${skeletonId}-out2`), { timeoutMs: 30_000 });
    expect(rebuilt.artifactDigestHex).toBe(built.artifactDigestHex);
  }, 60_000);

  it("preserves PixelDashSim determinism and AudioDirector wrapper compatibility", async () => {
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
    const dashAudio = new DashAudio();
    await dashAudio.unlock();
    dashAudio.playEvent({ tick: 1, event: "upgrade_selected" });
    dashAudio.setMuted(true);
    expect(dashAudio.isMuted()).toBe(true);
    expect(dashAudio.getAudioMetrics().limiterThresholdDb).toBe(-3);
    dashAudio.suspendAll();
  });

  it("distinguishes first kill / enemy kills from player damage in CombatFeel2D while respecting reducedMotion", async () => {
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
