import { deflateSync } from "node:zlib";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { GameSnapshot, PlaytestProfile, RuntimeEnvironmentInfo } from "@pressmake/protocol";
import { chromiumRenderingArgs } from "./browser.js";
import {
  analyzePngVisualMetrics, assessViewportQuality, collectViewportQuality, computePngMotionDelta, evaluateDeliverableQuality,
  type ViewportQuality,
} from "./quality-gate.js";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodeSyntheticPng(width: number, height: number, pixelFn: (x: number, y: number) => [number, number, number], channels = 4): Buffer {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * channels + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const o = rowStart + 1 + x * channels;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      if (channels === 4) raw[o + 3] = 255;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeRichScenePng(shiftX: number): Buffer {
  return encodeSyntheticPng(96, 54, (x, y) => {
    if (y < 24) {
      // Sky gradient + sun disc
      const t = y / 24;
      return [Math.round(24 + t * 170), Math.round(60 + t * 155), Math.round(135 + t * 115)];
    }
    // Snow/desert terrain waves + hero silhouette shifting horizontally
    const wave = Math.sin((x + shiftX) * 0.25 + y * 0.12) * 28;
    const isHero = Math.abs(x - (48 + shiftX)) < 6 && y >= 28 && y <= 44;
    if (isHero) return [245, 78, 42];
    return [
      Math.max(0, Math.min(255, Math.round(215 + wave))),
      Math.max(0, Math.min(255, Math.round(182 + wave))),
      Math.max(0, Math.min(255, Math.round(138 + wave * 0.7))),
    ];
  });
}

function makeFlatGrayboxPng(): Buffer {
  return encodeSyntheticPng(96, 54, (x, y) => {
    if (x >= 44 && x <= 52 && y >= 24 && y <= 32) return [120, 120, 120];
    return [96, 96, 96];
  });
}

const DIGEST = "a".repeat(64);
const pair = { playingTick: 15, actionTick: 44, playingViewport: "desktop", actionViewport: "desktop", inputExercised: true } as const;
const BLANK_PROFILE: PlaytestProfile = {
  engineId: "three-3d",
  skeletonId: "blank",
  viewports: [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
  ],
  mandatoryAssertions: [],
  gameplayMode: "generic-interactive",
  bootTimeoutMs: 12000,
  requiresWebGL: false,
  requiresPressMakeHook: true,
  defaultSeed: 42,
  defaultSceneId: "main",
};
const environments: RuntimeEnvironmentInfo[] = BLANK_PROFILE.viewports.map(vp => ({
  browserName: "chromium", browserVersion: "136", gpuBackend: "Apple M5 Pro", renderMode: "hardware",
  webgl2Available: true, gameplayCanvasBackend: "webgpu", viewportId: vp.id,
  viewportWidth: vp.width, viewportHeight: vp.height,
}));
const BASE_RUNTIME = {
  rendererBackend: "webgpu", renderMode: "hardware", gpuRenderer: "Apple GPU",
  audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: .12,
  tuningDeltas: { carveSpeed: 6, turnGrip: 20, kiteLift: 3, vfxIntensity: 20, reducedMotion: 2 },
  degraded: false,
  degradedReason: null,
  visibleActorCount: 1,
  activeBoneCount: 36,
  animatedBoneDelta: 0.42,
  footSlipMeters: 0.02,
  surfaceTrailPoints: 34,
  contactEventsCount: 18,
  audioMuted: false,
  audioActiveCues: 4,
  audioWindLevel: 0.26,
  frameTimeP95Ms: 14.2,
  tuningDeltaMagnitude: 0.48,
};

describe("Layer 4 — Deliverable Quality Gate & 5 Degradation Controls", () => {
  it("promotes a high-craft WebGPU/WebGL run with animation, trails, audio, and live tuning to deliverable", () => {
    const res = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      requireHardwareBackend: true,
      requireAudioResponse: true,
      requireTuningSensitivity: true,
      frames: { ...pair,
        playingPng: makeRichScenePng(0),
        actionPng: makeRichScenePng(10),
      },
      runtime: BASE_RUNTIME,
    });
    expect(res.tier).toBe("deliverable");
    expect(res.score0to10).toBeGreaterThanOrEqual(8.5);
    expect(res.rejectionReasons).toEqual([]);
  });

  it("accurately catches and rejects all 5+1 degradation controls (frozen rig, no trails, muted audio, graybox, degraded fallback, dead slider)", () => {
    const richFrames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };

    // Control 1: Frozen skeleton
    const frozenRig = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, animatedBoneDelta: 0 },
    });
    expect(frozenRig.tier).not.toBe("deliverable");
    expect(frozenRig.rejectionReasons.some((r) => r.startsWith("actor_animation_and_contact:"))).toBe(true);

    // Control 2: Surface trails disabled
    const noTrails = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, surfaceTrailPoints: 0 },
    });
    expect(noTrails.tier).not.toBe("deliverable");
    expect(noTrails.rejectionReasons.some((r) => r.startsWith("surface_feedback_and_trails:"))).toBe(true);

    // Control 3: Muted / dead audio
    const deadAudio = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, audioMuted: true, audioActiveCues: 0, audioWindLevel: 0 },
    });
    expect(deadAudio.tier).not.toBe("deliverable");
    expect(deadAudio.rejectionReasons.some((r) => r.startsWith("audio_responsiveness:"))).toBe(true);

    // Control 4: Flat graybox frame
    const graybox = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: { ...pair, playingPng: makeFlatGrayboxPng(), actionPng: makeFlatGrayboxPng() },
      runtime: BASE_RUNTIME,
    });
    expect(graybox.tier).toBe("graybox_rejected");
    expect(graybox.rejectionReasons.some((r) => r.startsWith("visual_non_graybox_variance:"))).toBe(true);

    // Control 5: Forced degraded Canvas2D fallback
    const degraded = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      requireHardwareBackend: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, rendererBackend: "canvas2d", degraded: true, degradedReason: "forced-fallback" },
    });
    expect(degraded.tier).toBe("graybox_rejected");
    expect(degraded.rejectionReasons.some((r) => r.startsWith("runtime_backend_verified:"))).toBe(true);

    // Control 6: Dead disconnected tuning slider
    const deadSlider = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      requireTuningSensitivity: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, tuningDeltas: { ...BASE_RUNTIME.tuningDeltas, kiteLift: 0 } },
    });
    expect(deadSlider.tier).not.toBe("deliverable");
    expect(deadSlider.rejectionReasons.some((r) => r.startsWith("tuning_slider_sensitivity:"))).toBe(true);
  });
});

it("requires distinct same-viewport gameplay ticks and grounded telemetry even when flags are absent", () => {
  const gate = (frames: Parameters<typeof evaluateDeliverableQuality>[0]["frames"], runtime = BASE_RUNTIME) =>
    evaluateDeliverableQuality({ artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "slope-glide-3d", frames, runtime });
  const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };
  expect(gate({ menuPng: frames.playingPng }).tier).toBe("unverified");
  expect(gate({ ...frames, actionTick: pair.playingTick }).tier).toBe("unverified");
  expect(gate({ ...frames, actionViewport: "mobile" }).tier).toBe("unverified");
  expect(gate(frames, { ...BASE_RUNTIME, gpuRenderer: "ANGLE (SwiftShader)" }).tier).toBe("graybox_rejected");
  const missing = evaluateDeliverableQuality({ artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "slope-glide-3d",
    requiresAnimatedRig: false, frames, runtime: { ...BASE_RUNTIME, footSlipMeters: null } });
  expect(missing.tier).toBe("unverified");
});

it("decodes RGB and RGBA identically and rejects mismatched motion captures", () => {
  const solid = () => [85, 190, 22] as [number, number, number];
  const rgb = encodeSyntheticPng(50, 31, solid, 3), rgba = encodeSyntheticPng(50, 31, solid);
  expect(analyzePngVisualMetrics(rgb)).toEqual(analyzePngVisualMetrics(rgba));
  expect(analyzePngVisualMetrics(rgb)).toMatchObject({ distinctColorBins: 1, lumaStdDev: 0 });
  expect(computePngMotionDelta(rgb, rgba)).toBe(0);
  expect(() => computePngMotionDelta(rgb, encodeSyntheticPng(49, 31, solid))).toThrow(/dimensions/);
});

it("supports Blank/custom Three.js 3D projects with attachmentErrorMeters and rejects unverified unknown archetypes", () => {
  const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };
  const { footSlipMeters: _omit, ...vehicleBase } = BASE_RUNTIME;
  const ocean = evaluateDeliverableQuality({
    artifactDigestHex: DIGEST,
    suiteVersion: "2.0.0",
    archetypeId: "ocean-skiff-3d",
    requiresAnimatedRig: true,
    requiresSurfaceTrails: true,
    frames,
    runtime: { ...vehicleBase, attachmentErrorMeters: 0.08 },
  });
  expect(ocean.tier).toBe("deliverable");
  expect(ocean.score0to10).toBe(10);

  const blankProfileAssessment = assessViewportQuality(
    DIGEST,
    "2.0.0",
    {
      ...BLANK_PROFILE,
      viewports: BLANK_PROFILE.viewports.slice(0, 1),
      requireHardware3D: true,
    },
    environments.slice(0, 1),
    [{
      viewport: "desktop",
      frames,
      runtime: {
        ...vehicleBase,
        activeBoneCount: 0,
        animatedBoneDelta: 0,
        surfaceTrailPoints: 18,
        contactEventsCount: 6,
      },
    }],
    true,
  );
  expect(blankProfileAssessment.archetypeId).toBe("custom-3d-runtime");
  expect(blankProfileAssessment.tier).toBe("deliverable");
  expect(blankProfileAssessment.score0to10).toBe(10);

  const unknown = evaluateDeliverableQuality({
    artifactDigestHex: DIGEST,
    suiteVersion: "2.0.0",
    archetypeId: "not-registered",
    frames,
    runtime: BASE_RUNTIME,
  });
  expect(unknown.tier).toBe("unverified");
});

it("requires the same rig, trail, audio, and canvas evidence on every custom viewport", () => {
  const runs: ViewportQuality[] = BLANK_PROFILE.viewports.map(({ id }) => ({
    viewport: id, runtime: BASE_RUNTIME,
    frames: { ...pair, playingViewport: id, actionViewport: id, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) },
  }));
  const assess = (envs = environments, observations = runs, profile = BLANK_PROFILE) =>
    assessViewportQuality(DIGEST, "2", profile, envs, observations, true);
  expect(assess().tier).toBe("deliverable");
  const desktop = runs[0]!, mobile = runs[1]!;
  const { surfaceTrailPoints, contactEventsCount, ...noTrail } = mobile.runtime;
  const missing = assess(environments, [desktop, { ...mobile, runtime: noTrail }]);
  expect(missing.tier).toBe("unverified");
  expect(missing.checks.find(c => c.id === "surface_feedback_and_trails")).toMatchObject({ required: true, passed: false });
  expect(missing.rejectionReasons.join("\n")).toMatch(/mobile: surface_feedback_and_trails/);
  const { footSlipMeters, animatedBoneDelta, activeBoneCount, ...noRig } = mobile.runtime;
  expect(assess(environments, [desktop, { ...mobile, runtime: noRig }]).tier).toBe("unverified");
  const { gameplayCanvasBackend, ...capabilityOnly } = environments[1]!;
  expect(assess([environments[0]!, capabilityOnly]).tier).toBe("unverified");
  expect(assess(environments.slice(0, 1)).tier).toBe("unverified");
  expect(assess([environments[0]!, { ...environments[1]!, gameplayCanvasBackend: "canvas2d" }]).tier).toBe("graybox_rejected");
  expect(assess(environments, [desktop, { ...mobile, frames: { ...mobile.frames, inputExercised: false } }]).tier).toBe("unverified");
  const { audioCueCount, ...noAudio } = mobile.runtime;
  expect(assess(environments, [desktop, { ...mobile, runtime: noAudio }]).tier).toBe("unverified");
  expect(assess(environments, runs, { ...BLANK_PROFILE, archetypeId: "street-racer-3d", skeletonId: "sand-kite-rescue" }))
    .toMatchObject({ archetypeId: "street-racer-3d", tier: "deliverable" });
});

it("enforces the required contact type and checks both metrics when present", () => {
  const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };
  const assess = (archetypeId: string, runtime: Parameters<typeof evaluateDeliverableQuality>[0]["runtime"]) =>
    evaluateDeliverableQuality({ artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId, frames, runtime });
  expect(assess("slope-glide-3d", { ...BASE_RUNTIME, footSlipMeters: null, attachmentErrorMeters: 0.01 }).tier).toBe("unverified");
  expect(assess("ocean-skiff-3d", BASE_RUNTIME).tier).toBe("unverified");
  expect(assess("ocean-skiff-3d", { ...BASE_RUNTIME, attachmentErrorMeters: 0.255 }).tier).toBe("playable_needs_polish");
  expect(assess("ocean-skiff-3d", { ...BASE_RUNTIME, footSlipMeters: 0.145, attachmentErrorMeters: 0.15 }).tier).toBe("playable_needs_polish");
});

it.each([false, true])("collects mid-action audio and captures a playing frame before a short run ends (step=%s)", async hasStep => {
  let tick = 4;
  let requestedFrame = 0;
  let nativeInputHeld = false;
  const nativeInput = vi.fn(async (observe: () => Promise<void>) => {
    nativeInputHeld = true;
    await observe();
    nativeInputHeld = false;
  });
  const actions: Record<string, boolean>[] = [];
  const raf = new Map<number, () => void>();
  const context = createContext({
    __PRESSMAKE__: {
      ...(hasStep ? {
        step(ticks: number, input: Record<string, boolean>) {
          tick += ticks;
          actions.push(input);
        },
      } : {}),
      getSnapshot(): GameSnapshot {
        return {
          schemaVersion: 1, phase: tick < 8 ? "playing" : "cleared",
          tick, seed: 42, sceneId: "main", recentEvents: [], objects: [],
          metrics: {
            audioContextState: "running", audioMuted: false, audioUnlocked: true,
            audioOutputPeak: 0.1, audioPeakDelta: tick === 5 ? 0.21 : 0,
            audioCueCount: tick === 5 ? 12 : 10,
          },
        };
      },
    },
    requestAnimationFrame(callback: () => void) { raf.set(++requestedFrame, callback); return requestedFrame; },
    cancelAnimationFrame(id: number) { raf.delete(id); },
    setTimeout(finish: () => void) {
      if (nativeInputHeld) tick++;
      const callbacks = [...raf.values()];
      raf.clear();
      for (const callback of callbacks) callback();
      finish();
    },
  });
  context.window = context;
  const run = await collectViewportQuality({
    viewport: "desktop", profile: BLANK_PROFILE, seed: 42, withGameplayInput: nativeInput,
    evaluate: async script => runInContext(script, context) as unknown,
    capture: async label => makeRichScenePng(label === "playing" ? 0 : 10),
  });
  if (hasStep) expect(actions[0]).toMatchObject({ right: true, throttle: true, boost: true });
  expect(nativeInput).toHaveBeenCalledTimes(hasStep ? 0 : 1);
  expect(run.frames).toMatchObject({ playingTick: 4, actionTick: 5, inputExercised: true });
  expect(run.frames.actionPng).toBeDefined();
  expect(run.runtime).toMatchObject({ audioCueCount: 2, audioPeakDelta: 0.21 });
});

it("leaves the GPU enabled for a hardware profile even with the fallback flag set", () => {
  vi.stubEnv("PRESSMAKE_DISABLE_WEBGL", "1");
  try {
    expect(chromiumRenderingArgs(false)).toContain("--disable-webgl2");
    expect(chromiumRenderingArgs(false, true)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});
