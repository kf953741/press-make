import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltArtifact, GameSnapshot } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  computeFirstFeedbackTick,
  didIdleDegradeOrFail,
  doesStrategyOutperformBaseline,
  evaluateMultiStrategyBalance,
  runMultiSeedSimulation,
} from "./simulate.js";

function makeSnap(
  tick: number,
  opts: {
    phase?: GameSnapshot["phase"];
    metrics?: GameSnapshot["metrics"];
    recentEvents?: string[];
    objects?: GameSnapshot["objects"];
  } = {},
): GameSnapshot {
  return {
    schemaVersion: 1,
    phase: opts.phase ?? "playing",
    sceneId: "arena",
    seed: 7,
    tick,
    metrics: opts.metrics ?? { score: 0, hull: 3 },
    recentEvents: opts.recentEvents ?? [],
    objects: opts.objects ?? [],
  };
}

describe("multi-strategy simulation & rhythm/balance diagnostics", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("computes firstFeedbackTick accurately across metrics, events, phase, and object motion", () => {
    const idlePoints = [
      { tick: 1, snapshot: makeSnap(1, { metrics: { score: 0, playerX: 100, elapsedSec: 0.016 } }) },
      { tick: 2, snapshot: makeSnap(2, { metrics: { score: 0, playerX: 100, elapsedSec: 0.032 } }) },
      { tick: 3, snapshot: makeSnap(3, { metrics: { score: 0, playerX: 100, elapsedSec: 0.048 } }) },
      { tick: 4, snapshot: makeSnap(4, { metrics: { score: 0, playerX: 100, elapsedSec: 0.064 } }) },
    ];
    // Pure clock ticking (elapsedSec) must NOT count as feedback before input produces a real response.
    const activeDelayed = [
      { tick: 2, snapshot: makeSnap(2, { metrics: { score: 0, playerX: 100, elapsedSec: 0.032 } }) },
      { tick: 3, snapshot: makeSnap(3, { metrics: { score: 0, playerX: 100, elapsedSec: 0.048 } }) },
      { tick: 4, snapshot: makeSnap(4, { metrics: { score: 10, playerX: 112, elapsedSec: 0.064 } }) },
    ];
    expect(computeFirstFeedbackTick(activeDelayed, idlePoints, idlePoints[0]!.snapshot, 2)).toBe(4);

    // Event-only feedback at tick 3
    const activeEvent = [
      { tick: 2, snapshot: makeSnap(2, { metrics: { score: 0, playerX: 100 } }) },
      { tick: 3, snapshot: makeSnap(3, { metrics: { score: 0, playerX: 100 }, recentEvents: ["boost"] }) },
    ];
    expect(computeFirstFeedbackTick(activeEvent, idlePoints, idlePoints[0]!.snapshot, 2)).toBe(3);

    // Identical active and idle -> null
    expect(computeFirstFeedbackTick(idlePoints, idlePoints, idlePoints[0]!.snapshot, 2)).toBeNull();
  });

  it("detects idle degradation/failure and whether reference outperforms idle and weak", () => {
    const start = makeSnap(1, { metrics: { score: 0, hull: 3 } });
    expect(didIdleDegradeOrFail(start, makeSnap(20, { metrics: { score: 0, hull: 3 } }), [])).toBe(false);
    expect(didIdleDegradeOrFail(start, makeSnap(20, { phase: "failed", metrics: { score: 0, hull: 0 } }), [])).toBe(true);
    expect(didIdleDegradeOrFail(start, makeSnap(20, { metrics: { score: 0, hull: 2 } }), [])).toBe(true);
    expect(
      didIdleDegradeOrFail(start, makeSnap(20, { metrics: { score: 0, hull: 3 }, recentEvents: ["player_damaged"] }), []),
    ).toBe(true);

    const idleOutcome = { finalTick: 20, finalPhase: "failed", score: 0, numericMetrics: { score: 0, hull: 0 } };
    const weakOutcome = { finalTick: 25, finalPhase: "playing", score: 40, numericMetrics: { score: 40, hull: 2 } };
    const refOutcome = { finalTick: 25, finalPhase: "cleared", score: 120, numericMetrics: { score: 120, hull: 3 } };
    const autoWinIdle = { finalTick: 25, finalPhase: "cleared", score: 120, numericMetrics: { score: 120, hull: 3 } };

    expect(doesStrategyOutperformBaseline(refOutcome, idleOutcome)).toBe(true);
    expect(doesStrategyOutperformBaseline(refOutcome, weakOutcome)).toBe(true);
    expect(doesStrategyOutperformBaseline(weakOutcome, idleOutcome)).toBe(true);
    expect(doesStrategyOutperformBaseline(refOutcome, autoWinIdle)).toBe(false);

    const balance = evaluateMultiStrategyBalance({
      strategiesEvaluated: ["reference", "weak", "idle"],
      perSeed: [
        {
          seed: 1, sceneId: "arena", bootOk: true, startOk: true, hookDetected: true, scenarioErrors: [],
          inputDiverged: true, finalTick: 25, finalPhase: "cleared", idleFinalTick: 20, idleFinalPhase: "failed",
          numericMetrics: { score: 120 }, score: 120, pageErrors: [], consoleErrors: [], durationMs: 50,
          firstFeedbackTick: 3, idleDegradedOrFailed: true, referenceOutperformsIdle: true,
          strategies: {
            idle: { strategy: "idle", ...idleOutcome, firstFeedbackTick: null, inputDiverged: false, scenarioErrors: [], durationMs: 20 },
            weak: { strategy: "weak", ...weakOutcome, firstFeedbackTick: 12, inputDiverged: true, scenarioErrors: [], durationMs: 20 },
            reference: { strategy: "reference", ...refOutcome, firstFeedbackTick: 3, inputDiverged: true, scenarioErrors: [], durationMs: 20 },
          },
        },
      ],
    });
    expect(balance).toEqual({
      firstFeedbackTick: 3,
      idleDegradedOrFailed: true,
      referenceOutperformsIdle: true,
      weakBelowReference: true,
      weakOutperformsIdle: true,
      strategiesEvaluated: ["reference", "weak", "idle"],
    });
  });

  async function buildStrategyTestArtifact(mode: "balanced" | "auto-win"): Promise<BuiltArtifact> {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), `pm-sim-strat-${mode}-`));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, "dist");
    await mkdir(distDir, { recursive: true });
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start { position: fixed; left: 16px; top: 16px; padding: 12px 18px; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <button id="btn-start">Start</button>
  <script>
    const qs = new URLSearchParams(window.location.search);
    const seed = Number.parseInt(qs.get("seed") ?? "1", 10);
    const sceneId = qs.get("scene") || "arena";
    const autoWin = ${mode === "auto-win" ? "true" : "false"};
    const state = {
      phase: "menu", tick: 0, seed, sceneId,
      score: 0, hull: 3, playerX: 100, boostCharge: 1, boosts: 0, recentEvents: [],
    };
    const keys = { right: false, space: false };
    const stepMs = 1000 / 30;
    let simulationTime = 0;
    let boostPressed = false;
    document.getElementById("btn-start").addEventListener("click", () => {
      state.phase = "playing";
      state.tick = 1;
      simulationTime = performance.now();
      document.getElementById("btn-start").hidden = true;
      window.__pmSampleNow?.();
    });
    window.addEventListener("keydown", (e) => {
      advanceSimulation();
      if (state.phase !== "playing") return;
      if (e.code === "ArrowRight" || e.code === "KeyD") keys.right = true;
      if (e.code === "Space") {
        keys.space = true;
        boostPressed = true;
      }
    });
    window.addEventListener("keyup", (e) => {
      advanceSimulation();
      if (e.code === "ArrowRight" || e.code === "KeyD") keys.right = false;
      if (e.code === "Space") keys.space = false;
    });
    window.__PRESSMAKE__ = {
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: state.sceneId,
          seed: state.seed,
          tick: state.tick,
          metrics: {
            score: state.score,
            hull: state.hull,
            maxHull: 3,
            ringsPassed: 0,
            upgradeCount: 0,
            boostCharge: state.boostCharge,
            playerX: Math.round(state.playerX * 10) / 10,
            playerY: 180,
            boosts: state.boosts,
          },
          recentEvents: state.recentEvents.slice(-8),
          objects: [{
            sceneId: state.sceneId,
            objectId: "hero",
            label: "Hero",
            kind: "player",
            screenBounds: { x: Math.min(0.9, state.playerX / 800), y: 0.5, w: 0.08, h: 0.08 },
          }],
        };
      },
    };
    function advanceSimulation() {
      const now = performance.now();
      while (state.phase === "playing" && now - simulationTime >= stepMs) {
        simulationTime += stepMs;
        state.tick += 1;
        // The trusted key event can arrive between frames. Publish its gameplay effects
        // on the next simulation tick so the delivery tick remains a valid baseline.
        state.boostCharge = keys.space ? 0.5 : 1;
        if (boostPressed) {
          state.boosts += 1;
          state.recentEvents.push("boost");
          boostPressed = false;
        }
        if (autoWin) {
          state.score += 10;
          if (state.tick >= 6) state.phase = "cleared";
        } else {
          if (keys.right) {
            state.playerX += keys.space ? 12 : 4;
            state.score += keys.space ? 15 : 5;
          } else if (state.tick === 10) {
            state.hull = Math.max(0, state.hull - 1);
            state.recentEvents.push("hazard_damage");
          } else if (state.tick >= 16 && state.score === 0) {
            state.hull = 0;
            state.phase = "failed";
          }
          // Even with immediate reference input, leave ticks 8–10 in playing phase
          // for the same-tick verifier to observe the response before the win screen.
          if (state.score >= 90 && state.tick >= 11) state.phase = "cleared";
        }
        window.__pmSampleNow?.();
      }
    }
    // The browser's display cadence varied between passes on the Mac runner.
    // Advance the actual simulated rules at a fixed rate and publish each exact tick.
    setInterval(advanceSimulation, stepMs / 2);
  </script>
</body>
</html>`;
    const htmlBuf = Buffer.from(html, "utf8");
    await writeFile(path.join(distDir, "index.html"), htmlBuf);
    const hashed = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: [{ path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256Hex(htmlBuf), contentType: "text/html; charset=utf-8" }],
      totalBytes: htmlBuf.byteLength,
    });
    return {
      manifest: hashed.canonicalManifest,
      artifactDigestHex: hashed.artifactDigestHex,
      artifactDigestLabel: hashed.artifactDigestLabel,
      outDir: distDir,
      durationMs: 1,
      warnings: [],
    };
  }

  it("evaluates reference, weak, and idle strategies in Chromium to distinguish balanced games from trivial auto-win games", async () => {
    const balanced = await buildStrategyTestArtifact("balanced");
    const balancedReport = await runMultiSeedSimulation({
      artifact: balanced,
      seeds: [1, 7],
      sceneId: "arena",
      // The idle pass sees its loss after 15 steps at 30 Hz.
      durationMsPerSeed: 900,
      gameplayMode: "action",
      strategies: ["reference", "weak", "idle"],
    });
    expect(balancedReport.ok, JSON.stringify(balancedReport.perSeed, null, 2)).toBe(true);
    expect(balancedReport.firstFeedbackTick).not.toBeNull();
    expect(balancedReport.firstFeedbackTick!).toBeGreaterThanOrEqual(1);
    expect(balancedReport.idleDegradedOrFailed).toBe(true);
    expect(balancedReport.referenceOutperformsIdle).toBe(true);
    expect(balancedReport.balance).toMatchObject({
      idleDegradedOrFailed: true,
      referenceOutperformsIdle: true,
      weakBelowReference: true,
      strategiesEvaluated: ["reference", "weak", "idle"],
    });
    const seed1 = balancedReport.perSeed[0]!;
    expect(seed1.strategies?.idle?.finalPhase).toBe("failed");
    expect(balancedReport.perSeed[1]?.strategies?.idle?.finalPhase).toBe("failed");
    expect(seed1.strategies?.reference?.score!).toBeGreaterThan(seed1.strategies?.weak?.score ?? 0);

    const idleOnly = await runMultiSeedSimulation({
      artifact: balanced,
      seeds: [1], sceneId: "arena", durationMsPerSeed: 350, gameplayMode: "action", strategies: ["idle"],
    });
    expect(idleOnly.ok).toBe(true);
    expect(idleOnly.inputDivergenceRate).toBe(0);
    expect(Object.keys(idleOnly.perSeed[0]?.strategies ?? {})).toEqual(["idle"]);

    const autoWin = await buildStrategyTestArtifact("auto-win");
    const autoWinReport = await runMultiSeedSimulation({
      artifact: autoWin,
      seeds: [1],
      sceneId: "arena",
      durationMsPerSeed: 350,
      gameplayMode: "action",
      strategies: ["reference", "weak", "idle"],
    });
    expect(autoWinReport.perSeed[0]?.strategies?.idle?.finalPhase).toBe("cleared");
    expect(autoWinReport.idleDegradedOrFailed).toBe(false);
    expect(autoWinReport.referenceOutperformsIdle).toBe(false);
    expect(autoWinReport.balance?.idleDegradedOrFailed).toBe(false);
    expect(autoWinReport.balance?.referenceOutperformsIdle).toBe(false);
  }, 60_000);
});
