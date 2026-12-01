import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { analyzePngVisualMetrics, computePngMotionDelta, evaluateDeliverableQuality } from "./quality-gate.js";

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
const pair = { playingTick: 15, actionTick: 44, playingViewport: "desktop", actionViewport: "desktop" } as const;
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
