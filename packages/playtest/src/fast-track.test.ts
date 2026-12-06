import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluatePromotionGate,
  type BuiltArtifact,
  type PlaytestProfile,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { PlaywrightPlaytestRunner } from "./runner.js";
import { assessNonBlankCanvasFrame } from "./kernel.js";

function makeFastSmokeGameHtml(opts?: {
  includeHook?: boolean;
  blankCanvas?: boolean;
  blankWhiteCanvas?: boolean;
  darkNocturnalScene?: boolean;
  throwOnBoot?: boolean;
  unhandledRejection?: boolean;
  missingTexture404?: boolean;
  harmlessWarnings?: boolean;
  throwOnInput?: boolean;
  inertStartButton?: boolean;
  requireTouchInput?: boolean;
  logConsoleError?: boolean;
  ignoreSeedZero?: boolean;
}): string {
  const includeHook = opts?.includeHook ?? true;
  const blankCanvas = opts?.blankCanvas ?? false;
  const blankWhiteCanvas = opts?.blankWhiteCanvas ?? false;
  const darkNocturnalScene = opts?.darkNocturnalScene ?? false;
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start { position: fixed; left: 20px; top: 20px; z-index: 10; padding: 10px 16px; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <button id="btn-start">Start</button>
  <script>
    ${opts?.throwOnBoot ? 'throw new Error("Broken tweak runtime crash");' : ""}
    ${opts?.unhandledRejection ? 'Promise.reject(new TypeError("Unhandled spawn hero failure"));' : ""}
    ${opts?.logConsoleError ? 'console.error("Shader uniform binding failed");' : ""}
    ${opts?.missingTexture404 ? 'const missingTex = new Image(); missingTex.src = "/assets/missing-hero.png"; document.body.appendChild(missingTex);' : ""}
    ${opts?.harmlessWarnings ? 'console.warn("THREE.WebGLRenderer: deprecated setting"); void fetch("/assets/bundle.js.map").catch(() => {});' : ""}
    const qs = new URLSearchParams(window.location.search);
    const rawSeed = qs.get("seed");
    const seed = ${
      opts?.ignoreSeedZero
        ? 'Number.parseInt(rawSeed ?? "42", 10) || 42'
        : 'rawSeed !== null && /^-?\\d+$/.test(rawSeed) ? Number.parseInt(rawSeed, 10) : 42'
    };
    const sceneId = qs.get("scene") || "cove-main";
    const state = { phase: "menu", tick: 0, seed, sceneId, playerX: 120, playerY: 180 };
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");
    function draw() {
      ${
        blankCanvas
          ? 'ctx.fillStyle = "#000000"; ctx.fillRect(0, 0, canvas.width, canvas.height);'
          : blankWhiteCanvas
            ? 'ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);'
            : darkNocturnalScene
              ? `ctx.fillStyle = "#040812";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#0a1324";
      ctx.fillRect(0, canvas.height * 0.72, canvas.width, canvas.height * 0.28);
      ctx.fillStyle = "#00f5d4";
      ctx.fillRect(state.playerX, state.playerY, 44, 48);
      ctx.fillStyle = "#ffb703";
      ctx.fillRect(460, 140, 20, 20);`
              : `const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
      grad.addColorStop(0, "#1b4965");
      grad.addColorStop(1, "#f4a261");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#e76f51";
      ctx.fillRect(state.playerX, state.playerY, 64, 42);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(state.playerX + 12, state.playerY + 10, 16, 16);`
      }
    }
    const btnStart = document.getElementById("btn-start");
    let sawTouch = false;
    window.addEventListener("touchstart", () => { sawTouch = true; }, { passive: true });
    ${opts?.inertStartButton ? "" : `btnStart.addEventListener("click", () => {
      ${opts?.throwOnInput ? 'throw new Error("Crash on start click");' : ""}
      state.phase = "playing";
      btnStart.hidden = true;
      state.tick += 1;
      state.playerX += 20;
      draw();
    });`}
    ${opts?.requireTouchInput ? 'btnStart.hidden = true; state.phase = "playing";' : ""}
    window.addEventListener("keydown", (e) => {
      if (e.code === "Space") {
        ${opts?.throwOnInput ? 'throw new Error("Crash on smoke key");' : ""}
        ${opts?.inertStartButton ? 'state.phase = "playing";' : ""}
        state.tick += 1;
        state.playerX += 10;
        draw();
      }
    });
    draw();
    ${
      includeHook
        ? `window.__PRESSMAKE__ = {
      isReady: () => true,
      getSnapshot: () => ({
        schemaVersion: 1,
        phase: state.phase,
        sceneId: state.sceneId,
        tick: state.tick,
        seed: state.seed,
        metrics: { playerX: state.playerX, playerY: state.playerY, score: 0, hull: 3, boostCharge: 1, upgradeCount: 0, sawTouch },
        recentEvents: [],
        objects: [{ sceneId: state.sceneId, objectId: "hero", kind: "actor", label: "Hero" }],
      }),
    };`
        : ""
    }
  </script>
</body>
</html>`;
}

async function buildSealedTestArtifact(rootDir: string, html: string): Promise<BuiltArtifact> {
  const outDir = path.join(rootDir, "dist");
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "index.html"), html, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    entry: "index.html",
    servingProfile: "standard-static",
    files: [
      {
        path: "index.html",
        bytes,
        sha256Hex: sha256Hex(html),
        contentType: "text/html; charset=utf-8",
      },
    ],
    totalBytes: bytes,
  });
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir,
    durationMs: 1,
    warnings: [],
  };
}

const STRICT_DUAL_VIEWPORT_PROFILE: PlaytestProfile = {
  engineId: "phaser-2d",
  viewports: [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
  ],
  bootTimeoutMs: 10_000,
  requiresWebGL: false,
  requiresPressMakeHook: true,
  allowSmokePromotion: false,
  mandatoryAssertions: [
    "boot_no_errors",
    "no_horizontal_overflow",
    "seed_and_scene_bound",
    "start_transitions_to_playing",
    "real_input_moves_player",
    "restart_resets_state_cleanly",
  ],
  experienceProbe: {
    action: "Press Space to boost",
    expected: "Hero moves",
    desktop: [{ type: "key", code: "Space", holdMs: 120 }],
    mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
  },
  regressionProbes: [
    {
      action: "Steer right",
      expected: "Hero turns",
      desktop: [{ type: "key", code: "ArrowRight", holdMs: 120 }],
      mobile: [{ type: "tap", at: { x: 0.7, y: 0.5 } }],
    },
  ],
  defaultSeed: 42,
  defaultSceneId: "cove-main",
};

describe("assessNonBlankCanvasFrame", () => {
  it("accepts non-blank rendered frames and rejects uniform blank frames or empty canvas rects", () => {
    const w = 64;
    const h = 64;
    const blankPixels = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      blankPixels[i * 4 + 3] = 255;
    }
    const rect = { x: 0, y: 0, width: w, height: h, backingWidth: w, backingHeight: h };
    const blankRes = assessNonBlankCanvasFrame(
      { width: w, height: h, channels: 4, pixels: blankPixels },
      rect,
      { width: w, height: h },
    );
    expect(blankRes.nonBlank).toBe(false);
    expect(blankRes.distinctColorBins).toBe(1);

    // Draw a visible colored square inside the canvas
    const richPixels = new Uint8Array(blankPixels);
    for (let y = 16; y < 40; y++) {
      for (let x = 16; x < 40; x++) {
        const idx = (y * w + x) * 4;
        richPixels[idx] = 230;
        richPixels[idx + 1] = 110;
        richPixels[idx + 2] = 80;
      }
    }
    const richRes = assessNonBlankCanvasFrame(
      { width: w, height: h, channels: 4, pixels: richPixels },
      rect,
      { width: w, height: h },
    );
    expect(richRes.nonBlank).toBe(true);
    expect(richRes.distinctColorBins).toBeGreaterThanOrEqual(2);

    // Rejects missing or zero-size canvas rects
    expect(
      assessNonBlankCanvasFrame({ width: w, height: h, channels: 4, pixels: richPixels }, null, {
        width: w,
        height: h,
      }).nonBlank,
    ).toBe(false);
    expect(
      assessNonBlankCanvasFrame(
        { width: w, height: h, channels: 4, pixels: richPixels },
        { x: 0, y: 0, width: 0, height: h, backingWidth: w, backingHeight: h },
        { width: w, height: h },
      ).nonBlank,
    ).toBe(false);
  });
});

describe("PlaywrightPlaytestRunner fastSmoke mode", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("runs single primary viewport fast smoke, emits boot_smoke_only + fast_tweak metadata, and passes authorized promotion gate", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-fast-smoke-ok-"));
    tempDirs.push(root);
    const artifact = await buildSealedTestArtifact(root, makeFastSmokeGameHtml());
    const evidenceDir = path.join(root, "cas", "evidence", "att-1");
    const runner = new PlaywrightPlaytestRunner();

    const evidence = await runner.run({
      artifact,
      profile: STRICT_DUAL_VIEWPORT_PROFILE,
      seed: 0,
      startSceneId: "cove-main",
      evidenceOutputDir: evidenceDir,
      evidenceBaseDir: path.join(root, "cas"),
      fastSmoke: true,
    });

    expect(evidence.promotable).toBe(true);
    expect(evidence.verificationLevel).toBe("boot_smoke_only");
    expect(evidence.smokePromotionAuthorized).toBe(true);
    expect(evidence.verificationTrack).toBe("fast_tweak");
    expect(evidence.needsFullShipCheck).toBe(true);
    expect(evidence.hookDetected).toBe(true);
    expect(evidence.pageErrors).toEqual([]);
    expect(evidence.consoleErrors).toEqual([]);
    // Primary viewport ONLY (mobile skipped!)
    expect(evidence.environments).toHaveLength(1);
    expect(evidence.environments[0]?.viewportId).toBe("desktop");
    // Exactly 1 PNG frame captured
    expect(evidence.contactSheetPaths).toHaveLength(1);
    expect(evidence.contactSheetPaths[0]).toMatch(/01-desktop-smoke\.png$/);
    expect(evidence.assertions.map((a) => a.id)).toEqual([
      "boot_no_errors",
      "fast_smoke_render",
    ]);
    expect(evidence.assertions.every((a) => a.passed)).toBe(true);

    // Frame PNG and evidence.json exist on disk
    const frameAbs = path.join(root, "cas", evidence.contactSheetPaths[0]!);
    expect((await stat(frameAbs)).size).toBeGreaterThan(100);
    const savedJson = JSON.parse(await readFile(path.join(evidenceDir, "evidence.json"), "utf8"));
    expect(savedJson.verificationTrack).toBe("fast_tweak");
    expect(savedJson.needsFullShipCheck).toBe(true);

    // Strict default gate (allowFastTrackSmoke omitted/false) MUST STILL REJECT!
    expect(
      evaluatePromotionGate(evidence, STRICT_DUAL_VIEWPORT_PROFILE, {
        artifactDigestHex: artifact.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 0,
        startSceneId: "cove-main",
      }).promotable,
    ).toBe(false);

    // Authorized fast-track gate MUST APPROVE!
    expect(
      evaluatePromotionGate(evidence, STRICT_DUAL_VIEWPORT_PROFILE, {
        artifactDigestHex: artifact.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 0,
        startSceneId: "cove-main",
        allowFastTrackSmoke: true,
      }),
    ).toEqual({ promotable: true, reasons: [] });
  }, 30_000);

  it("rejects broken tweaks: pageError, unwaived console.error, blank canvas, missing hook, and seed mismatch", async () => {
    const runner = new PlaywrightPlaytestRunner();
    const cases: Array<{
      name: string;
      html: string;
      seed?: number;
      verify: (ev: Awaited<ReturnType<PlaywrightPlaytestRunner["run"]>>) => void;
    }> = [
      {
        name: "boot pageError",
        html: makeFastSmokeGameHtml({ throwOnBoot: true }),
        verify: (ev) => {
          expect(ev.pageErrors.length).toBeGreaterThan(0);
        },
      },
      {
        name: "smoke input crash",
        html: makeFastSmokeGameHtml({ throwOnInput: true }),
        verify: (ev) => {
          expect(ev.pageErrors.length).toBeGreaterThan(0);
        },
      },
      {
        name: "unwaived console.error",
        html: makeFastSmokeGameHtml({ logConsoleError: true }),
        verify: (ev) => {
          expect(ev.consoleErrors.length).toBeGreaterThan(0);
        },
      },
      {
        name: "blank solid-black canvas",
        html: makeFastSmokeGameHtml({ blankCanvas: true }),
        verify: (ev) => {
          const canvasAssertion = ev.assertions.find((a) => a.id === "fast_smoke_render");
          expect(canvasAssertion?.passed).toBe(false);
          expect(canvasAssertion?.message).toMatch(/BLANK_BLACK/i);
        },
      },
      {
        name: "blank solid-white canvas",
        html: makeFastSmokeGameHtml({ blankWhiteCanvas: true }),
        verify: (ev) => {
          const canvasAssertion = ev.assertions.find((a) => a.id === "fast_smoke_render");
          expect(canvasAssertion?.passed).toBe(false);
          expect(canvasAssertion?.message).toMatch(/BLANK_WHITE/i);
        },
      },
      {
        name: "unhandled promise rejection",
        html: makeFastSmokeGameHtml({ unhandledRejection: true }),
        verify: (ev) => {
          expect(ev.pageErrors.length).toBeGreaterThan(0);
          expect(ev.pageErrors.join("\n")).toContain("Unhandled spawn hero failure");
        },
      },
      {
        name: "missing 404 texture asset",
        html: makeFastSmokeGameHtml({ missingTexture404: true }),
        verify: (ev) => {
          expect(ev.consoleErrors.join("\n")).toContain("/assets/missing-hero.png");
        },
      },
      {
        name: "inert Start button with a working keyboard shortcut",
        html: makeFastSmokeGameHtml({ inertStartButton: true }),
        verify: (ev) => {
          const bootAssertion = ev.assertions.find((a) => a.id === "boot_no_errors");
          expect(bootAssertion?.passed).toBe(false);
          expect(bootAssertion?.message).toMatch(/did not transition game out of 'menu'/i);
        },
      },
      {
        name: "missing __PRESSMAKE__ hook",
        html: makeFastSmokeGameHtml({ includeHook: false }),
        verify: (ev) => {
          expect(ev.hookDetected).toBe(false);
        },
      },
      {
        name: "seed=0 mismatch",
        html: makeFastSmokeGameHtml({ ignoreSeedZero: true }),
        seed: 0,
        verify: (ev) => {
          const bootAssertion = ev.assertions.find((a) => a.id === "boot_no_errors");
          expect(bootAssertion?.passed).toBe(false);
          expect(bootAssertion?.message).toMatch(/Seed\/scene mismatch/);
        },
      },
    ];

    for (const c of cases) {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-fast-smoke-fail-"));
      tempDirs.push(root);
      const artifact = await buildSealedTestArtifact(root, c.html);
      const evidenceDir = path.join(root, "evidence");
      const ev = await runner.run({
        artifact,
        profile: STRICT_DUAL_VIEWPORT_PROFILE,
        seed: c.seed ?? 42,
        startSceneId: "cove-main",
        evidenceOutputDir: evidenceDir,
        fastSmoke: true,
      });
      expect(ev.promotable, c.name).toBe(false);
      expect(ev.verificationLevel, c.name).toBe("failed");
      expect(ev.verificationTrack, c.name).toBe("fast_tweak");
      expect(ev.needsFullShipCheck, c.name).toBe(true);
      c.verify(ev);
    }
  }, 60_000);

  it("selects mobile viewport and dispatches real CDP touch events for 9:16 portrait templates (gate-rush)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-fast-smoke-portrait-"));
    tempDirs.push(root);
    const html = makeFastSmokeGameHtml({ requireTouchInput: true }).replace(
      'window.addEventListener("touchstart", () => { sawTouch = true; }, { passive: true });',
      'window.addEventListener("touchstart", () => { sawTouch = true; state.tick += 1; }, { passive: true });',
    );
    const artifact = await buildSealedTestArtifact(root, html);
    const evidenceDir = path.join(root, "cas", "evidence", "att-portrait");
    const portraitProfile: PlaytestProfile = {
      ...STRICT_DUAL_VIEWPORT_PROFILE,
      skeletonId: "gate-rush",
    };
    const runner = new PlaywrightPlaytestRunner();
    const evidence = await runner.run({
      artifact,
      profile: portraitProfile,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: evidenceDir,
      evidenceBaseDir: path.join(root, "cas"),
      fastSmoke: true,
    });
    expect(evidence.promotable).toBe(true);
    expect(evidence.environments).toHaveLength(1);
    expect(evidence.environments[0]?.viewportId).toBe("mobile");
    expect(evidence.environments[0]?.viewportWidth).toBe(390);
    expect(evidence.environments[0]?.viewportHeight).toBe(844);
    expect(evidence.contactSheetPaths[0]).toMatch(/01-mobile-smoke\.png$/);
    // Real touchstart incremented state.tick from 0 -> 1!
    expect(evidence.assertions.find((a) => a.id === "boot_no_errors")?.tick).toBeGreaterThanOrEqual(1);
    expect(
      evaluatePromotionGate(evidence, portraitProfile, {
        artifactDigestHex: artifact.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "cove-main",
        allowFastTrackSmoke: true,
      }),
    ).toEqual({ promotable: true, reasons: [] });
  }, 30_000);

  it("100% passes dark-scene nocturnal games with harmless warnings and .map probes (zero false positives)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-fast-smoke-dark-"));
    tempDirs.push(root);
    const artifact = await buildSealedTestArtifact(
      root,
      makeFastSmokeGameHtml({ darkNocturnalScene: true, harmlessWarnings: true }),
    );
    const runner = new PlaywrightPlaytestRunner();
    const evidence = await runner.run({
      artifact,
      profile: STRICT_DUAL_VIEWPORT_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(root, "evidence"),
      fastSmoke: true,
    });
    expect(evidence.promotable).toBe(true);
    expect(evidence.pageErrors).toEqual([]);
    expect(evidence.consoleErrors).toEqual([]);
    const render = evidence.assertions.find((a) => a.id === "fast_smoke_render");
    expect(render?.passed).toBe(true);
    expect(render?.message).toContain("valid dark scene");
  }, 30_000);
});
