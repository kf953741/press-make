import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createContext, runInContext } from "node:vm";
import { deflateSync } from "node:zlib";
import {
  PlaytestEvidenceSchema,
  VISUAL_CRAFT_POLICY,
  evaluatePromotionGate,
  evaluateSceneAuditFindings,
  resolveProjectSceneAuditPolicy,
  resolveSceneAuditPolicy,
  type ExperienceProbe,
  type GameSnapshot,
  type InputTraceStep,
  type LookPresetId,
  type PlaytestProfile,
  type RuntimeEnvironmentInfo,
  type SceneAuditPolicy,
  type SceneAuditViewportReport,
} from "@pressmake/protocol";
import { chromium, type Browser, type Page } from "playwright-core";
import { sha256Hex } from "@pressmake/protocol/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { finalizeGatedEvidence, IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import {
  analyzePngVisualMetrics,
  collectViewportQuality,
  evaluateDeliverableQuality,
  persistViewportQualityFrames,
  type ViewportQuality,
} from "./quality-gate.js";
import { replayControlDuration, replayExperience } from "./experience-replay.js";
import {
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_SAMPLE_WHEEL_RIG_FN,
  evaluateWheelRotationSamples,
  parseSceneAuditViewportReport,
  type SampledWheelRigSnapshot,
} from "./scene-audit.js";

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

function encodeSyntheticPng(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number],
): Buffer {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const o = rowStart + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = 255;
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
      const t = y / 24;
      return [Math.round(24 + t * 170), Math.round(60 + t * 155), Math.round(135 + t * 115)];
    }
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

/** Simulates a flat washed-out 3D world behind a bright colorful HTML HUD overlay. */
function makeBrightHudOverFlatWorldPng(shiftX: number): Buffer {
  return encodeSyntheticPng(96, 54, (x, y) => {
    // Top colorful rainbow HUD banner + moving speed bar.
    if (y < 14) {
      return [
        Math.round(((x + shiftX * 3) * 19) % 255),
        Math.round((y * 17 + 40) % 255),
        Math.round(((96 - x) * 13) % 255),
      ];
    }
    if (y > 42 && x > 10 + shiftX && x < 72 + shiftX) {
      return [255, 220, 40];
    }
    return [128, 128, 128];
  });
}

function makeIdentityMatrix4(tx = 0, ty = 0, tz = 0, sx = 1, sy = 1, sz = 1) {
  return {
    elements: [
      sx, 0, 0, 0,
      0, sy, 0, 0,
      0, 0, sz, 0,
      tx, ty, tz, 1,
    ],
  };
}

function makePerspectiveCamera(fovDeg = 60, aspect = 16 / 9, near = 0.5, far = 200, camZ = 10) {
  const f = 1 / Math.tan(((fovDeg * Math.PI) / 180) / 2);
  const nf = 1 / (near - far);
  const proj = [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ];
  // Camera at (0, 0, camZ) looking down -Z => inverse translates world by (0, 0, -camZ).
  const inv = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, -camZ, 1,
  ];
  return {
    projectionMatrix: { elements: proj },
    matrixWorldInverse: { elements: inv },
  };
}

const mockVector = {
  clone() { return this; },
  fromArray() { return this; },
};

const mockTarget = (width: number, height: number) => ({
  isWebGLRenderTarget: true, width, height, viewport: mockVector, scissor: mockVector, dispose() {},
});

function makeMockRenderer(opts: {
  shadowMapEnabled: boolean;
  width?: number;
  height?: number;
  pixelColor: (x: number, y: number, shadowsOn: boolean) => [number, number, number];
}) {
  const width = opts.width ?? 32;
  const height = opts.height ?? 18;
  const shadowMap = { enabled: opts.shadowMapEnabled, autoUpdate: true, needsUpdate: false };
  let renderCalls = 0;
  let activeTarget: unknown = null;
  let lastRenderedShadowState = shadowMap.enabled;
  const gl = {
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    SCISSOR_BOX: 0x0c10,
    SCISSOR_TEST: 0x0c11,
    getParameter: (key: number) => key === 0x8ca6 ? activeTarget : [0, 0, width, height],
    isEnabled: () => false,
    readPixels(_x: number, _y: number, w: number, h: number, _f: number, _t: number, out: Uint8Array) {
      for (let py = 0; py < h; py++) {
        for (let px = 0; px < w; px++) {
          const [r, g, b] = opts.pixelColor(Math.floor(px * width / w), Math.floor(py * height / h), lastRenderedShadowState);
          const idx = (py * w + px) * 4;
          out[idx] = r;
          out[idx + 1] = g;
          out[idx + 2] = b;
          out[idx + 3] = 255;
        }
      }
    },
  };
  return {
    shadowMap,
    isWebGLRenderer: true,
    domElement: { width, height },
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    getViewport: () => mockVector,
    getCurrentViewport: () => mockVector,
    getScissor: () => mockVector,
    getScissorTest: () => false,
    getClearColor: () => ({}),
    getClearAlpha: () => 0,
    setClearColor: () => {},
    setViewport: () => {},
    setScissor: () => {},
    setScissorTest: () => {},
    state: { viewport() {}, scissor() {}, setScissorTest() {} },
    getContext: () => gl,
    getRenderTarget: () => activeTarget,
    setRenderTarget: (target: unknown) => {
      activeTarget = target;
    },
    render: () => {
      renderCalls += 1;
      lastRenderedShadowState = Boolean(shadowMap.enabled);
    },
    getStats: () => ({ renderCalls, shadowEnabled: shadowMap.enabled, lastRenderedShadowState }),
  };
}

function makeSphericalVertices(radius: number, count = 24): Float32Array {
  const arr = new Float32Array(count * 3);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    arr[i * 3] = Math.cos(theta) * r * radius;
    arr[i * 3 + 1] = y * radius;
    arr[i * 3 + 2] = Math.sin(theta) * r * radius;
  }
  return arr;
}

function runInPageAudit(
  probe: unknown,
  lookPreset?: LookPresetId,
  policy?: SceneAuditPolicy,
): SceneAuditViewportReport {
  const ctx = createContext({
    __PRESSMAKE_SCENE_PROBE__: probe && { ...(probe as object), createAuditRenderTarget: mockTarget },
    __pmGetGameplayAuditContext: ({ renderer }: { renderer?: ReturnType<typeof makeMockRenderer> }) => renderer?.getContext() ?? {},
  });
  ctx.window = ctx;
  const raw = runInContext(IN_PAGE_RUN_SCENE_AUDIT_FN, ctx);
  const parsed = parseSceneAuditViewportReport(raw, "desktop", lookPreset, policy);
  expect(parsed).toBeDefined();
  return parsed!;
}

function linkParents(node: { children?: unknown[]; parent?: unknown }, parent: unknown = null) {
  node.parent = parent;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (child && typeof child === "object") {
        linkParents(child as { children?: unknown[]; parent?: unknown }, node);
      }
    }
  }
}

const DIGEST = "c".repeat(64);
const PROFILE_CEL: PlaytestProfile = {
  engineId: "three-3d",
  skeletonId: "blank",
  archetypeId: "street-racer-3d",
  lookPreset: "stylized-cel",
  viewports: [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
  ],
  mandatoryAssertions: ["boot"],
  gameplayMode: "generic-interactive",
  bootTimeoutMs: 12_000,
  requiresWebGL: false,
  requiresPressMakeHook: true,
  defaultSeed: 42,
  defaultSceneId: "main",
};
const ENVIRONMENTS: RuntimeEnvironmentInfo[] = PROFILE_CEL.viewports.map((vp) => ({
  browserName: "chromium",
  browserVersion: "136",
  gpuBackend: "Apple M5 Pro",
  gpuRenderer: "Apple M5 Pro",
  renderMode: "hardware",
  webgl2Available: true,
  gameplayCanvasBackend: "webgl2",
  viewportId: vp.id,
  viewportWidth: vp.width,
  viewportHeight: vp.height,
}));
const BASE_COMPLIANT_RUNTIME = {
  rendererBackend: "webgl2",
  renderMode: "hardware",
  gpuRenderer: "Apple M5 Pro",
  degraded: false,
  audioUnlocked: true,
  audioContextState: "running",
  audioMuted: false,
  audioCueCount: 3,
  audioPeakDelta: 0.14,
  surfaceTrailPoints: 24,
  contactEventsCount: 8,
  postProcessActive: true,
  iblLoaded: true,
  lookPreset: "stylized-cel",
  heroAssetKind: "glb",
  foregroundBoxCityRatio: 0.08,
  renderCapabilityTier: "high-desktop",
};

async function runFinalizedFixture(params: {
  profile: PlaytestProfile;
  sceneAudit?: SceneAuditViewportReport;
  missingAuditViewport?: "desktop" | "mobile";
  playingPng?: Buffer;
  actionPng?: Buffer;
  lookPreset?: LookPresetId;
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-scene-audit-"));
  try {
    const framesDir = path.join(root, "frames");
    await mkdir(framesDir, { recursive: true });
    const screenshots = ["frames/desktop.png", "frames/mobile.png"];
    const playingPng = params.playingPng ?? makeRichScenePng(0);
    const actionPng = params.actionPng ?? makeRichScenePng(10);
    const qualityRuns: ViewportQuality[] = params.profile.viewports.map(({ id }) => ({
      viewport: id,
      frames: {
        playingViewport: id,
        actionViewport: id,
        playingTick: 12,
        actionTick: 40,
        playingPng,
        actionPng,
        inputExercised: true,
      },
      runtime: {
        ...BASE_COMPLIANT_RUNTIME,
        ...(params.profile.lookPreset ? { lookPreset: params.profile.lookPreset } : {}),
        renderCapabilityTier: id === "desktop" ? "high-desktop" : "mobile-portrait",
        ...(params.sceneAudit && params.missingAuditViewport !== id ? {
          sceneAudit: { ...params.sceneAudit, viewportId: id, actionFrame: { tick: 40, sha256Hex: sha256Hex(actionPng) } },
        } : {}),
      },
    }));
    for (const run of qualityRuns) {
      await persistViewportQualityFrames(run, framesDir, root);
    }
    return finalizeGatedEvidence({
      evidenceId: "ev-v2-audit",
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      profile: params.profile,
      seed: 42,
      startSceneId: "main",
      environments: ENVIRONMENTS,
      assertions: params.profile.viewports.map((vp, i) => ({
        id: "boot",
        viewportId: vp.id,
        name: "Boot",
        mandatory: true,
        passed: true,
        screenshotPath: screenshots[i]!,
      })),
      contactSheetPaths: screenshots,
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 850,
      qualityRuns,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("Visual Craft Audit V2 — Scene-Graph & Pixel Anti-Slop Gate", () => {
  it("REGRESSION: Sunset Coast Drift 3.6/10 fixture (shadowless + unlit MeshBasicMaterial terrain + 505 icosahedron bushes + zero textures) FAILS V2", async () => {
    const hero = {
      type: "Mesh",
      name: "HeroCoupe",
      visible: true,
      castShadow: false,
      receiveShadow: false,
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 4200 } },
        index: { count: 12_600 },
        boundingBox: { min: { x: -1.1, y: 0, z: -2.2 }, max: { x: 1.1, y: 1.3, z: 2.2 } },
      },
      material: { type: "MeshStandardMaterial" },
    };
    const terrain = {
      type: "Mesh",
      name: "CoastalTerrain",
      visible: true,
      castShadow: false,
      receiveShadow: true, // MeshBasicMaterial silently ignores receiveShadow!
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      geometry: {
        type: "PlaneGeometry",
        parameters: { width: 500, height: 500 },
        attributes: { position: { count: 10_000 } },
        index: { count: 54_000 },
        boundingBox: { min: { x: -250, y: -5, z: -250 }, max: { x: 250, y: 35, z: 250 } },
      },
      material: { isMeshBasicMaterial: true, type: "MeshBasicMaterial", side: 2 },
    };
    const unlitRoad = {
      type: "Mesh",
      name: "CoastalRoad",
      visible: true,
      castShadow: false,
      receiveShadow: true,
      matrixWorld: makeIdentityMatrix4(0, 0.05, 0),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 4000 } },
        index: { count: 18_000 },
        boundingBox: { min: { x: -120, y: 0, z: -120 }, max: { x: 120, y: 1, z: 120 } },
      },
      material: { isMeshBasicMaterial: true, type: "MeshBasicMaterial" },
    };
    const bushSpam = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "IcoBushes",
      visible: true,
      count: 505,
      castShadow: false,
      receiveShadow: false,
      matrixWorld: makeIdentityMatrix4(),
      geometry: {
        type: "IcosahedronGeometry",
        parameters: { radius: 1.4 },
        attributes: { position: { count: 60 } },
        boundingBox: { min: { x: -1.4, y: -1.4, z: -1.4 }, max: { x: 1.4, y: 1.4, z: 1.4 } },
      },
      material: { type: "MeshStandardMaterial" },
    };
    const scene = { type: "Scene", visible: true, children: [hero, terrain, unlitRoad, bushSpam] };
    linkParents(scene);

    const renderer = makeMockRenderer({
      shadowMapEnabled: false,
      pixelColor: (_x, y) => (y < 9 ? [220, 175, 130] : [130, 145, 110]),
    });
    const camera = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 8);

    const audit = runInPageAudit({ renderer, scene, camera, getHeroObject: () => hero }, "stylized-cel");

    expect(audit.probeDetected).toBe(true);
    expect(audit.shadowMapEnabled).toBe(false);
    expect(audit.visibleShadowCasterCount).toBe(0);
    expect(audit.visibleShadowReceiverCount).toBe(0);
    expect(audit.unlitOpaqueWorldTriangleRatio).toBeGreaterThan(0.25);
    expect(audit.repeatedPrimitiveDressingInstances).toBe(505);
    expect(audit.texturedWorldSurfaceCount).toBe(0);
    const defectCodes = audit.defects.map((d) => d.code);
    expect(defectCodes).toContain("SHADOWLESS_SUNLIT_WORLD");
    expect(defectCodes).toContain("UNLIT_WORLD_MATERIALS");
    expect(defectCodes).toContain("PRIMITIVE_DRESSING_SPAM");
    expect(defectCodes).toContain("UNTEXTURED_WORLD_SURFACES");

    const quality = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "street-racer-3d",
      lookPreset: "stylized-cel",
      frames: {
        playingViewport: "desktop",
        actionViewport: "desktop",
        playingTick: 10,
        actionTick: 40,
        playingPng: makeRichScenePng(0),
        actionPng: makeRichScenePng(10),
        inputExercised: true,
      },
      runtime: { ...BASE_COMPLIANT_RUNTIME, sceneAudit: audit },
    });
    expect(quality.tier).toBe("graybox_rejected");
    expect(quality.checks.find((c) => c.id === "visual_scene_craft_audit")).toMatchObject({
      required: true,
      passed: false,
    });

    const evidence = await runFinalizedFixture({ profile: PROFILE_CEL, sceneAudit: audit });
    expect(evidence.promotable).toBe(false);
    expect(evidence.verificationLevel).toBe("failed");
    expect(evidence.qualityAssessment?.tier).toBe("graybox_rejected");
    expect(evidence.visualAssessment?.verdict).not.toBe("ship");
    expect(evidence.visualAssessment?.verdict).toBe("rejected");
    expect(evidence.visualAssessment?.rubricVersion).toBe(VISUAL_CRAFT_POLICY.sceneAuditRubricVersion);
    expect(evidence.visualAssessment?.score0to100).toBeLessThan(75);
    expect(evidence.sceneAudit?.blockingDefectCodes).toEqual(
      expect.arrayContaining([
        "SHADOWLESS_SUNLIT_WORLD",
        "UNLIT_WORLD_MATERIALS",
        "PRIMITIVE_DRESSING_SPAM",
      ]),
    );
    const blockingText = evidence.visualAssessment?.blockingIssues.join(" ") ?? "";
    expect(blockingText).toContain("SHADOWLESS_SUNLIT_WORLD");
    expect(blockingText).toContain("UNLIT_WORLD_MATERIALS");
    expect(blockingText).toContain("PRIMITIVE_DRESSING_SPAM");
  });

  it("rejects hidden shadow casters (visible=false or hidden parent group or zero scale) and zero-delta shadow maps", () => {
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.4 };
    const hiddenCaster = {
      type: "Mesh",
      name: "HiddenTree",
      visible: false,
      castShadow: true,
      receiveShadow: false,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 900 } }, index: { count: 2700 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const hiddenParentGroup = {
      type: "Group",
      name: "HiddenGroup",
      visible: false,
      children: [
        {
          type: "Mesh",
          name: "CasterInHiddenGroup",
          visible: true,
          castShadow: true,
          receiveShadow: false,
          geometry: { type: "BufferGeometry", attributes: { position: { count: 900 } }, index: { count: 2700 } },
          material: { type: "MeshStandardMaterial", map: { isTexture: true } },
        },
      ],
    };
    const zeroScaleCaster = {
      type: "Mesh",
      name: "ZeroScaleCaster",
      visible: true,
      scale: { x: 0, y: 1, z: 1 },
      castShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 900 } }, index: { count: 2700 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const litRoad = {
      type: "Mesh",
      name: "AsphaltRoad",
      visible: true,
      castShadow: false,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 1200 } }, index: { count: 3600 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const scene = { type: "Scene", visible: true, children: [sunLight, hiddenCaster, hiddenParentGroup, zeroScaleCaster, litRoad] };
    linkParents(scene);

    const renderer = makeMockRenderer({
      shadowMapEnabled: true,
      pixelColor: (_x, y) => (y < 9 ? [230, 190, 140] : [70, 75, 82]),
    });
    const camera = makePerspectiveCamera();

    const hiddenAudit = runInPageAudit({ renderer, scene, camera }, "stylized-cel");
    expect(hiddenAudit.activeShadowLightCount).toBe(1);
    expect(hiddenAudit.visibleShadowCasterCount).toBe(0);
    expect(hiddenAudit.visibleShadowReceiverCount).toBe(1);
    expect(hiddenAudit.defects.some((d) => d.code === "SHADOWLESS_SUNLIT_WORLD" && d.severity === "blocking")).toBe(true);

    // Now unhide a real caster, BUT mock renderer produces ZERO pixel difference with shadows on vs off.
    hiddenCaster.visible = true;
    const zeroDeltaAudit = runInPageAudit({ renderer, scene, camera }, "stylized-cel");
    expect(zeroDeltaAudit.visibleShadowCasterCount).toBe(1);
    expect(zeroDeltaAudit.shadowReceiverDeltaRatio).toBe(0);
    expect(zeroDeltaAudit.defects.some((d) => d.code === "SHADOWLESS_SUNLIT_WORLD" && d.severity === "blocking")).toBe(true);
    // Verify renderer shadowMap.enabled was cleanly restored in finally!
    expect(renderer.getStats().shadowEnabled).toBe(true);
    expect(renderer.getStats()).toMatchObject({ renderCalls: 3, lastRenderedShadowState: false });
  });

  it("catches renamed primitive BufferGeometry spam (12-vertex icosahedron & spherical shells) without false-positiving on sculpted kitbash GLBs", () => {
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.4 };
    const litRoad = {
      type: "Mesh",
      name: "Road",
      visible: true,
      castShadow: false,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 2000 } }, index: { count: 6000 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const renamedInstancedIcos = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "FoliageClumps",
      visible: true,
      count: 40,
      castShadow: true,
      receiveShadow: true,
      geometry: {
        type: "BufferGeometry", // Renamed from IcosahedronGeometry!
        attributes: { position: { count: 12 } },
        index: { count: 60 },
        boundingBox: { min: { x: -1, y: -1, z: -1 }, max: { x: 1, y: 1, z: 1 } },
      },
      material: { type: "MeshStandardMaterial" },
    };
    const sceneA = { type: "Scene", visible: true, children: [sunLight, litRoad, renamedInstancedIcos] };
    linkParents(sceneA);
    const auditA = runInPageAudit({ scene: sceneA }, "stylized-cel");
    expect(auditA.repeatedPrimitiveDressingInstances).toBe(40);
    expect(auditA.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    // 28 individual renamed spherical BufferGeometry blobs with varying radii STILL hash to the same normalized aspect.
    const scatteredBlobs = Array.from({ length: 28 }, (_, i) => {
      const radius = 0.8 + (i % 7) * 0.25;
      return {
        type: "Mesh",
        name: `CustomShrub_${i}`,
        visible: true,
        castShadow: true,
        receiveShadow: true,
        geometry: {
          type: "BufferGeometry",
          attributes: { position: { count: 24, itemSize: 3, array: makeSphericalVertices(radius, 24) } },
          index: { count: 108 },
          boundingBox: { min: { x: -radius, y: -radius, z: -radius }, max: { x: radius, y: radius, z: radius } },
        },
        material: { type: "MeshStandardMaterial" },
      };
    });
    const sceneB = { type: "Scene", visible: true, children: [sunLight, litRoad, ...scatteredBlobs] };
    linkParents(sceneB);
    const auditB = runInPageAudit({ scene: sceneB }, "stylized-cel");
    expect(auditB.repeatedPrimitiveDressingInstances).toBe(28);
    expect(auditB.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    // Sculpted high-tri textured kitbash pines + sky dome + smooth outlines + VFX + small emissive headlights -> ZERO false positives!
    const kitbashPines = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "Pine_Cluster_A",
      visible: true,
      count: 60,
      castShadow: true,
      receiveShadow: true,
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 1400 } },
        index: { count: 4200 },
        boundingBox: { min: { x: -2.2, y: 0, z: -2.0 }, max: { x: 2.2, y: 6.4, z: 2.0 } },
      },
      material: { type: "MeshToonMaterial", map: { isTexture: true } },
    };
    const skyDome = {
      type: "Mesh",
      name: "CelSkyDome",
      visible: true,
      geometry: { type: "SphereGeometry", parameters: { radius: 450 }, attributes: { position: { count: 64 } } },
      material: { isMeshBasicMaterial: true, type: "MeshBasicMaterial", side: 1, depthWrite: false },
    };
    const outlineMesh = {
      type: "Mesh",
      name: "HeroOutline",
      visible: true,
      userData: { __pressmakeOutline: true },
      geometry: { type: "BufferGeometry", attributes: { position: { count: 4000 } }, index: { count: 12000 } },
      material: { isMeshBasicMaterial: true, type: "MeshBasicMaterial", name: "PressMakeSmoothOutline", side: 1 },
    };
    const vfxSmoke = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "DriftSmokePlume",
      visible: true,
      count: 80,
      geometry: { type: "IcosahedronGeometry", attributes: { position: { count: 60 } } },
      material: { isMeshBasicMaterial: true, type: "MeshBasicMaterial", transparent: true, opacity: 0.65, depthWrite: false },
    };
    const headlight = {
      type: "Mesh",
      name: "Headlight_L",
      visible: true,
      matrixWorld: makeIdentityMatrix4(),
      geometry: {
        type: "BoxGeometry",
        parameters: { width: 0.3, height: 0.15, depth: 0.1 },
        attributes: { position: { count: 24 } },
        index: { count: 36 },
      },
      material: { isMeshBasicMaterial: true, type: "MeshBasicMaterial" },
    };
    const cleanScene = { type: "Scene", visible: true, children: [sunLight, litRoad, kitbashPines, skyDome, outlineMesh, vfxSmoke, headlight] };
    linkParents(cleanScene);
    const cleanAudit = runInPageAudit({ scene: cleanScene }, "stylized-cel");
    expect(cleanAudit.repeatedPrimitiveDressingInstances).toBe(0);
    expect(cleanAudit.unlitOpaqueWorldMeshRatio).toBe(0);
    expect(cleanAudit.unlitOpaqueWorldTriangleRatio).toBe(0);
    expect(cleanAudit.texturedWorldSurfaceCount).toBe(2);
  });

  it("prevents bright HTML HUD spoofing from bypassing world canvas contrast checks", async () => {
    const hudPlaying = makeBrightHudOverFlatWorldPng(0);
    const hudAction = makeBrightHudOverFlatWorldPng(8);
    // Confirm the bright HUD fools V1 whole-page PNG metrics.
    const v1Metrics = analyzePngVisualMetrics(hudPlaying);
    expect(v1Metrics.lumaStdDev).toBeGreaterThanOrEqual(0.085);
    expect(v1Metrics.distinctColorBins).toBeGreaterThanOrEqual(18);

    // Meanwhile, the pure 3D WebGL canvas behind the HUD is flat uniform gray.
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.2 };
    const road = {
      type: "Mesh",
      name: "FlatWorld",
      visible: true,
      castShadow: true,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 1600 } }, index: { count: 4800 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const scene = { type: "Scene", visible: true, children: [sunLight, road] };
    linkParents(scene);
    const flatRenderer = makeMockRenderer({
      shadowMapEnabled: true,
      pixelColor: () => [128, 128, 128],
    });
    const audit = runInPageAudit({ renderer: flatRenderer, scene, camera: makePerspectiveCamera() }, "unbound-neon");
    expect(audit.worldLuminanceSpreadP95P10).toBe(0);
    expect(audit.defects.some((d) => d.code === "LOW_WORLD_CONTRAST" && d.severity === "blocking")).toBe(true);

    const neonProfile: PlaytestProfile = { ...PROFILE_CEL, lookPreset: "unbound-neon" };
    const evidence = await runFinalizedFixture({
      profile: neonProfile,
      sceneAudit: audit,
      playingPng: hudPlaying,
      actionPng: hudAction,
    });
    expect(evidence.promotable).toBe(false);
    expect(evidence.visualAssessment?.verdict).toBe("rejected");
    expect(evidence.visualAssessment?.subscores.lightingMaterials).toBeLessThanOrEqual(20);
    expect(evidence.visualAssessment?.subscores.gameplayReadability).toBeLessThanOrEqual(20);
    expect(evidence.visualAssessment?.blockingIssues.join(" ")).toContain("LOW_WORLD_CONTRAST");
  });

  it("measures hero frustum projection width and catches clipped or off-scale hero framing", () => {
    const camera = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 10);
    const makeHeroAt = (x: number, halfWidth: number) => ({
      type: "Mesh",
      name: "Hero",
      visible: true,
      matrixWorld: makeIdentityMatrix4(x, 0, 0),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 2400 } },
        index: { count: 7200 },
        boundingBox: { min: { x: -halfWidth, y: -1, z: -1 }, max: { x: halfWidth, y: 1, z: 1 } },
      },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    });
    const centeredHero = makeHeroAt(0, 2.2);
    const centeredScene = { type: "Scene", visible: true, children: [centeredHero] };
    linkParents(centeredScene);
    const centeredAudit = runInPageAudit({ scene: centeredScene, camera, getHeroObject: () => centeredHero }, "unbound-neon");
    expect(centeredAudit.heroClipped).toBe(false);
    expect(centeredAudit.heroViewportWidthRatio).toBeGreaterThan(0.15);
    expect(centeredAudit.heroViewportWidthRatio).toBeLessThan(0.5);
    expect(centeredAudit.defects.some((d) => d.code === "HERO_FRAMING_OFF")).toBe(false);

    const clippedHero = makeHeroAt(11, 2.2);
    const clippedScene = { type: "Scene", visible: true, children: [clippedHero] };
    linkParents(clippedScene);
    const clippedAudit = runInPageAudit({ scene: clippedScene, camera, getHeroObject: () => clippedHero }, "unbound-neon");
    expect(clippedAudit.heroClipped).toBe(true);
    expect(clippedAudit.defects.some((d) => d.code === "HERO_FRAMING_OFF" && d.severity === "blocking")).toBe(true);
  });

  it("PASSES valid sunlit stylized-cel and valid night unbound-neon worlds, and blocks untextured unbound-neon", async () => {
    const camera = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 10);
    const hero = {
      type: "Mesh",
      name: "HeroCoupe",
      visible: true,
      castShadow: true,
      receiveShadow: true,
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 5000 } },
        index: { count: 15_000 },
        boundingBox: { min: { x: -1.8, y: 0, z: -2.2 }, max: { x: 1.8, y: 1.3, z: 2.2 } },
      },
      material: { type: "MeshToonMaterial", map: { isTexture: true } },
    };
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.6 };
    const asphaltRoad = {
      type: "Mesh",
      name: "AsphaltPath",
      visible: true,
      castShadow: false,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 3200 } }, index: { count: 9600 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true }, normalMap: { isTexture: true } },
    };
    const celTerrain = {
      type: "Mesh",
      name: "CoastalCliffs",
      visible: true,
      castShadow: true,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 6400 } }, index: { count: 19_200 } },
      material: { type: "MeshToonMaterial" },
    };
    const kitbashTrees = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "CoastalPines",
      visible: true,
      count: 48,
      castShadow: true,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 1500 } }, index: { count: 4500 } },
      material: { type: "MeshToonMaterial", map: { isTexture: true } },
    };
    const celScene = { type: "Scene", visible: true, children: [sunLight, hero, asphaltRoad, celTerrain, kitbashTrees] };
    linkParents(celScene);
    const celRenderer = makeMockRenderer({
      shadowMapEnabled: true,
      pixelColor: (x, y, shadowsOn) => {
        if (y < 7) return [245, 200, 145]; // bright sunlit sky
        if (shadowsOn && x >= 10 && x <= 20 && y >= 10 && y <= 15) return [42, 46, 78]; // real cast shadow patch
        return [165, 145, 118]; // sunlit ground
      },
    });

    const celAudit = runInPageAudit({ renderer: celRenderer, scene: celScene, camera, getHeroObject: () => hero }, "stylized-cel");
    expect(celAudit.shadowMapEnabled).toBe(true);
    expect(celAudit.shadowReceiverDeltaRatio).toBeGreaterThanOrEqual(0.05);
    expect(celAudit.worldLuminanceSpreadP95P10).toBeGreaterThan(0.35);
    expect(celAudit.defects).toEqual([]);

    const celEvidence = await runFinalizedFixture({ profile: PROFILE_CEL, sceneAudit: celAudit });
    expect(celEvidence.promotable).toBe(true);
    expect(celEvidence.qualityAssessment?.tier).toBe("deliverable");
    expect(celEvidence.visualAssessment?.verdict).toBe("ship");
    expect(celEvidence.visualAssessment?.rubricVersion).toBe("visual-craft-v2");
    expect(celEvidence.visualAssessment?.score0to100).toBeGreaterThanOrEqual(85);
    expect(celEvidence.sceneAudit?.passed).toBe(true);

    // Valid night unbound-neon: no directional sun shadow map required; textured wet road + lit facades + contrast PASS!
    const neonWetRoad = {
      type: "Mesh",
      name: "PlanarWetRoad",
      visible: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 2400 } }, index: { count: 7200 } },
      material: { type: "ShaderMaterial", uniforms: { tDiffuse: { value: { isTexture: true } } } },
    };
    const neonScene = { type: "Scene", visible: true, children: [hero, neonWetRoad] };
    linkParents(neonScene);
    const neonRenderer = makeMockRenderer({
      shadowMapEnabled: false,
      pixelColor: (x, y) => (y < 6 && x % 4 === 0 ? [255, 70, 210] : [18, 22, 34]),
    });
    const neonAudit = runInPageAudit({ renderer: neonRenderer, scene: neonScene, camera, getHeroObject: () => hero }, "unbound-neon");
    expect(neonAudit.shadowMapEnabled).toBe(false);
    expect(neonAudit.texturedWorldSurfaceCount).toBeGreaterThanOrEqual(2);
    expect(neonAudit.defects).toEqual([]);

    const neonProfile: PlaytestProfile = { ...PROFILE_CEL, lookPreset: "unbound-neon" };
    const neonEvidence = await runFinalizedFixture({ profile: neonProfile, sceneAudit: neonAudit });
    expect(neonEvidence.promotable).toBe(true);
    expect(neonEvidence.qualityAssessment?.tier).toBe("deliverable");
    expect(neonEvidence.visualAssessment?.verdict).toBe("ship");

    // Untextured unbound-neon MUST fail with blocking UNTEXTURED_WORLD_SURFACES!
    const untexturedNeonFindings = evaluateSceneAuditFindings(
      { ...neonAudit, texturedWorldSurfaceCount: 0 },
      "unbound-neon",
    );
    expect(untexturedNeonFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "UNTEXTURED_WORLD_SURFACES", severity: "blocking" }),
      ]),
    );
  });

  it("collects live probe inside collectViewportQuality, enforces anti-tamper in evaluatePromotionGate, and stays 100% V1 backward compatible", async () => {
    // 1. Probe-absent page returns probeDetected=false cleanly.
    const emptyAudit = runInPageAudit(undefined, "stylized-cel");
    expect(emptyAudit.probeDetected).toBe(false);
    expect(emptyAudit.defects).toEqual([]);

    // 2. collectViewportQuality automatically runs IN_PAGE_RUN_SCENE_AUDIT_FN when probe exists.
    let tick = 4;
    const raf = new Map<number, () => void>();
    let rafId = 0;
    const bushSpam = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "Bushes",
      visible: true,
      count: 64,
      geometry: { type: "IcosahedronGeometry", attributes: { position: { count: 60 } } },
      material: { type: "MeshStandardMaterial" },
    };
    const liveScene = { type: "Scene", visible: true, children: [bushSpam] };
    linkParents(liveScene);
    const renderer = makeMockRenderer({ shadowMapEnabled: false, pixelColor: () => [0, 0, 0] });
    const context = createContext({
      __PRESSMAKE_SCENE_PROBE__: { scene: liveScene, camera: makePerspectiveCamera(), renderer, createAuditRenderTarget: mockTarget },
      __pmGetGameplayAuditContext: () => renderer.getContext(),
      __pmCaptureGameplayAuditFrame(runAudit?: () => unknown) {
        return { phase: "playing", tick, sceneId: "main", seed: 42,
          png: "data:image/png;base64," + makeRichScenePng(runAudit ? 10 : 0).toString("base64"),
          audit: runAudit?.() };
      },
      __PRESSMAKE__: {
        step(ticks: number) {
          tick += ticks;
        },
        getSnapshot(): GameSnapshot {
          return {
            schemaVersion: 1,
            phase: "playing",
            tick,
            seed: 42,
            sceneId: "main",
            recentEvents: [],
            objects: [],
            metrics: {
              audioContextState: "running",
              audioMuted: false,
              audioUnlocked: true,
              audioOutputPeak: 0.2,
              audioPeakDelta: 0.12,
              audioCueCount: tick,
              postProcessActive: true,
              iblLoaded: true,
              lookPreset: "stylized-cel",
              renderCapabilityTier: "high-desktop",
              foregroundBoxCityRatio: 0.05,
              heroAssetKind: "glb",
            },
          };
        },
      },
      requestAnimationFrame(cb: () => void) {
        raf.set(++rafId, cb);
        return rafId;
      },
      cancelAnimationFrame(id: number) {
        raf.delete(id);
      },
      setTimeout(finish: () => void) {
        for (const cb of [...raf.values()]) cb();
        raf.clear();
        finish();
      },
    });
    context.window = context;
    const collected = await collectViewportQuality({
      viewport: "desktop",
      profile: PROFILE_CEL,
      seed: 42,
      evaluate: async (script) => runInContext(script, context),
      capture: async (label) => makeRichScenePng(label === "playing" ? 0 : 10),
    });
    expect(collected.runtime.sceneAudit?.probeDetected).toBe(true);
    expect(collected.runtime.sceneAudit?.repeatedPrimitiveDressingInstances).toBe(64);
    expect(collected.runtime.sceneAudit?.actionFrame).toEqual({
      sha256Hex: sha256Hex(collected.frames.actionPng!), tick: collected.frames.actionTick,
    });
    expect(collected.runtime.sceneAudit?.defects.map((d) => d.code)).toContain("PRIMITIVE_DRESSING_SPAM");

    // 3. Legacy V1 evidence without sceneAudit remains 100% readable and promotable.
    const legacyV1 = await runFinalizedFixture({ profile: PROFILE_CEL });
    expect(legacyV1.promotable).toBe(true);
    expect(legacyV1.sceneAudit).toBeUndefined();
    expect(legacyV1.visualAssessment?.rubricVersion).toBe("visual-craft-v1");
    expect(PlaytestEvidenceSchema.safeParse(legacyV1).success).toBe(true);

    // 4. Anti-tamper: forging verdict=ship & defects=[] while sceneAudit metrics fail is STILL blocked by evaluatePromotionGate!
    const tamperedReport: SceneAuditViewportReport = {
      schemaVersion: 2,
      viewportId: "desktop",
      probeDetected: true,
      shadowMapEnabled: false,
      activeShadowLightCount: 0,
      visibleShadowCasterCount: 0,
      visibleShadowReceiverCount: 0,
      unlitOpaqueWorldMeshRatio: 0.6,
      unlitOpaqueWorldTriangleRatio: 0.7,
      repeatedPrimitiveDressingInstances: 505,
      texturedWorldSurfaceCount: 0,
      defects: [], // Forged empty defects!
    };
    const forgedEvidence = {
      ...legacyV1,
      sceneAudit: {
        schemaVersion: 2 as const,
        probeDetected: true,
        viewports: [tamperedReport],
        blockingDefectCodes: [],
        warningDefectCodes: [],
        defects: [],
        passed: true, // Forged pass!
      },
    };
    const decision = evaluatePromotionGate(forgedEvidence, PROFILE_CEL, {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "main",
    });
    expect(decision.promotable).toBe(false);
    expect(decision.reasons.join(" ")).toContain("SHADOWLESS_SUNLIT_WORLD");
    expect(decision.reasons.join(" ")).toContain("UNLIT_WORLD_MATERIALS");
    expect(decision.reasons.join(" ")).toContain("PRIMITIVE_DRESSING_SPAM");
  });
});

describe("trusted scene audit coverage", () => {
  const expected = { artifactDigestHex: DIGEST, testSuiteVersion: "2.0.0", seed: 42, startSceneId: "main" };
  const profile: PlaytestProfile = { ...PROFILE_CEL, sceneAuditPolicy: { lighting: "daylight", setting: "land" } };
  const report: SceneAuditViewportReport = {
    schemaVersion: 2, probeDetected: true, shadowMapEnabled: true,
    activeShadowLightCount: 1, visibleShadowCasterCount: 3, visibleShadowReceiverCount: 2, shadowReceiverDeltaRatio: 0.05,
    unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0,
    repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 2,
    heroViewportWidthRatio: 0.3, heroClipped: false, worldLuminanceSpreadP95P10: 0.45, defects: [],
  };

  it("requires V2 from trusted policy when probe collection is absent while legacy V1 remains promotable", async () => {
    const legacy = await runFinalizedFixture({ profile: PROFILE_CEL });
    expect(legacy.promotable).toBe(true);
    expect(legacy.visualAssessment?.rubricVersion).toBe("visual-craft-v1");
    expect(evaluatePromotionGate(legacy, profile, expected).reasons).toContain("Project policy requires a visual-craft-v2 scene audit");

    const incomplete = await runFinalizedFixture({ profile, sceneAudit: report, missingAuditViewport: "mobile" });
    expect(incomplete.promotable).toBe(false);
    expect(incomplete.visualAssessment?.rubricVersion).toBe("visual-craft-v2");
    expect(incomplete.qualityAssessment?.checks.find(check => check.id === "visual_scene_craft_audit"))
      .toMatchObject({ required: true, passed: false });
  });

  it("rejects V2 with missing, cross-viewport or stale action-frame reports even when the summary passes", async () => {
    const evidence = await runFinalizedFixture({ profile, sceneAudit: report });
    expect(evidence.promotable).toBe(true);
    const visual = evidence.visualAssessment!;
    const [desktop, mobile] = visual.viewportEvidence!;
    for (const mobileAudit of [
      undefined,
      desktop!.sceneAudit,
      { ...mobile!.sceneAudit!, actionFrame: { ...mobile!.sceneAudit!.actionFrame!, sha256Hex: "0".repeat(64) } },
    ]) {
      const decision = evaluatePromotionGate({
        ...evidence,
        visualAssessment: { ...visual, viewportEvidence: [desktop!, { ...mobile!, sceneAudit: mobileAudit }] },
      }, PROFILE_CEL, expected);
      expect(decision.promotable).toBe(false);
      expect(decision.reasons).toContain("Missing scene audit bound to the action frame for viewport mobile");
    }
  });

  it("still rejects daylight land scenes that lack a measurable shadow comparison", () => {
    const missingPixels = { ...report, shadowReceiverDeltaRatio: undefined };
    expect(evaluateSceneAuditFindings(missingPixels, "stylized-cel", profile.sceneAuditPolicy))
      .toContainEqual(expect.objectContaining({ code: "SHADOWLESS_SUNLIT_WORLD", severity: "blocking" }));
  });

  it("uses the bound subject contrast when a moonlit world has low whole-frame luminance variance", async () => {
    const frame = (shift: number) => encodeSyntheticPng(96, 54, (x, y) => [
      12 + (x * 2 + y + shift) % 85,
      12 + (y * 3) % 40,
      16 + (x + y * 2 + shift) % 80,
    ]);
    const playingPng = frame(0), actionPng = frame(30);
    expect(analyzePngVisualMetrics(playingPng).lumaStdDev).toBeLessThan(0.085);
    const evidence = await runFinalizedFixture({
      profile: { ...profile, sceneAuditPolicy: resolveSceneAuditPolicy("A moonlit cabin", "stylized-cel") },
      sceneAudit: {
        ...report, shadowMapEnabled: false, activeShadowLightCount: 0, visibleShadowCasterCount: 0,
        visibleShadowReceiverCount: 0, worldLuminanceSpreadP95P10: 0.024, heroLuminanceSpreadP95P10: 0.13,
      },
      playingPng, actionPng,
    });
    expect(evidence.promotable).toBe(true);
  });
});

describe("Three.js r174 scene audit in Chromium WebGL2", () => {
  let browser: Browser;
  let page: Page;
  const origin = "http://pressmake-audit.test";
  const runtimeDir = new URL("../../three-runtime/dist/", import.meta.url);
  const requireThree = createRequire(new URL("../../three-runtime/package.json", import.meta.url));
  const threeDir = path.dirname(path.dirname(requireThree.resolve("three")));

  beforeAll(async () => {
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}),
      args: chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1"),
    });
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 320, height: 180 } });
    await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
    await page.route(origin + "/**", async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith("/three/")) {
        await route.fulfill({ path: path.join(threeDir, pathname.slice("/three/".length)), contentType: "text/javascript" });
      } else if (pathname.startsWith("/runtime/")) {
        await route.fulfill({ body: await readFile(new URL(pathname.slice("/runtime/".length), runtimeDir)), contentType: "text/javascript" });
      } else {
        await route.fulfill({ contentType: "text/html", body: `
          <style>body{margin:0}canvas{display:block}</style>
          <script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
          <script type="module">
          import * as THREE from "three";
          import { registerSceneProbe } from "/runtime/scene-probe.js";

          const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
          renderer.setSize(innerWidth, innerHeight);
          document.body.append(renderer.domElement);
          const gl = renderer.getContext();
          renderer.shadowMap.enabled = true;
          renderer.shadowMap.type = THREE.PCFShadowMap;

          const scene = new THREE.Scene();
          scene.background = new THREE.Color("#183050");
          const camera = new THREE.PerspectiveCamera(49, innerWidth / innerHeight, 0.1, 1000);
          camera.position.set(5, 6, 9);
          camera.lookAt(0, 0, 0);
          const sun = new THREE.DirectionalLight(0xffffff, 2);
          sun.position.set(-4, 7, -2);
          sun.castShadow = true;
          sun.shadow.mapSize.set(512, 512);
          sun.shadow.camera.left = sun.shadow.camera.bottom = -9;
          sun.shadow.camera.right = sun.shadow.camera.top = 9;
          sun.shadow.camera.updateProjectionMatrix();
          const ambient = new THREE.AmbientLight(0xffffff, 0.24);
          scene.add(ambient, sun, sun.target);

          const receiver = new THREE.Mesh(new THREE.PlaneGeometry(32, 32), new THREE.MeshLambertMaterial({ color: "#c1aa83" }));
          receiver.rotation.x = -Math.PI / 2;
          receiver.receiveShadow = true;
          const hero = new THREE.Group();
          const caster = new THREE.Mesh(new THREE.BoxGeometry(2.6, 2.5, 2.4), new THREE.MeshLambertMaterial({ color: "#aa362c" }));
          caster.position.y = 1.25;
          caster.castShadow = true;
          hero.add(caster);
          scene.add(receiver, hero);
          registerSceneProbe({ renderer, scene, camera, getHeroObject: () => hero });
          renderer.render(scene, camera);

          // Paint a distinct final frame after the scene pass, as a compositor would.
          const screen = new THREE.Scene();
          const screenCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
          screen.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ color: 0xef1966 })));
          renderer.render(screen, screenCamera);
          window.__pmMarkGameplayCanvas();
          window.fixture = { THREE, renderer, gl, scene, camera, sun, ambient, receiver, caster, hero, screen, screenCamera };
          </script>`,
        });
      }
    });
    await page.goto(origin);
    await page.waitForFunction("Boolean(window.fixture)");
  });

  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function audit(preset: LookPresetId = "stylized-cel", policy?: ReturnType<typeof resolveSceneAuditPolicy>) {
    const report = parseSceneAuditViewportReport(await page.evaluate(IN_PAGE_RUN_SCENE_AUDIT_FN), "desktop", preset, policy);
    expect(report).toBeDefined();
    return report!;
  }

  it("measures real r174 cast-shadow pixels and preserves the visible post-processed frame", async () => {
    const { revision, gpu } = await page.evaluate<{ revision: string; gpu: string }>(`(() => {
      const { THREE, gl } = window.fixture;
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      return { revision: THREE.REVISION, gpu: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
    })()`);
    expect(revision).toBe("174");
    if (process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1") {
      expect(gpu).not.toMatch(/swiftshader|software|llvmpipe|lavapipe|fallback/i);
    }
    const frame = "window.fixture.renderer.domElement.toDataURL()";
    const before = await page.evaluate(frame);
    const report = await audit("stylized-cel", { lighting: "daylight", setting: "land" });
    expect(report.shadowReceiverDeltaRatio).toBeGreaterThan(0.01);
    expect(report.defects.map(f => f.code)).not.toContain("SHADOWLESS_SUNLIT_WORLD");
    expect(await page.evaluate(frame)).toBe(before);
    expect((await audit()).shadowReceiverDeltaRatio).toBe(report.shadowReceiverDeltaRatio);
  });

  it("fails the craft check for real unlit box geometry despite favorable reported craft", async () => {
    await page.evaluate(`(async () => {
      const { THREE, renderer, scene, camera, hero, caster, receiver } = window.fixture;
      const { registerSceneProbe } = await import("/runtime/scene-probe.js");
      caster.material = new THREE.MeshBasicMaterial({ color: 0xe13128 });
      receiver.material = new THREE.MeshBasicMaterial({ color: 0x4e69ee });
      const wall = new THREE.Mesh(new THREE.BoxGeometry(35, 24, 1), new THREE.MeshBasicMaterial({ color: 0xf4dfa0 }));
      wall.position.copy(camera.getWorldDirection(new THREE.Vector3())).multiplyScalar(19).add(camera.position);
      wall.quaternion.copy(camera.quaternion);
      wall.userData.pressmakeRole = "vfx";
      scene.add(wall);
      registerSceneProbe({ renderer, scene, camera, getHeroObject: () => hero, auditOriginalGeometry: true });
      renderer.render(scene, camera);
      window.__pmMarkGameplayCanvas();
    })()`);
    const report = await audit("standard-pbr");
    expect(report.focalGeometry).toBe("plain-box");
    expect(report.foregroundBoxScreenCoverage).toBeGreaterThan(0.35);
    expect(report.unlitOpaqueWorldTriangleRatio).toBeGreaterThan(0.25);
    const verified = await runFinalizedFixture({
      profile: { ...PROFILE_CEL, lookPreset: "standard-pbr" },
      sceneAudit: report,
    });
    const craft = verified.qualityAssessment?.checks.find(check => check.id === "visual_craft_pipeline");
    expect(craft?.passed).toBe(false);
    expect(craft?.detail).toContain("heroAssetKind=primitive-box");
    expect(craft?.detail).toContain("UNLIT_WORLD_MATERIALS");
    expect(verified.promotable).toBe(false);
  });

  it("reports actual gameplay backing and CSS dimensions independently of viewport dimensions", async () => {
    await page.evaluate(`(() => {
      const { renderer, scene, camera } = window.fixture;
      renderer.setSize(300, 150, false);
      renderer.domElement.style.width = "280.5px";
      renderer.domElement.style.height = "160px";
      renderer.render(scene, camera);
    })()`);
    expect(await page.evaluate("window.__pmReadGameplayCanvas()")).toMatchObject({
      backend: "webgl2",
      size: { widthPx: 300, heightPx: 150, cssWidth: 280.5, cssHeight: 160 },
    });
  });

  it("atomically captures a fresh visible WebGL gameplay draw and rejects a changed tick or hidden canvas", async () => {
    const start = `(() => {
      const { renderer, scene, camera } = window.fixture;
      let tick = 5;
      window.__PRESSMAKE__ = { getSnapshot() { return { phase: "playing", tick, seed: 42, sceneId: "main" }; } };
      window.fixture.bumpTick = () => { tick++; };
      const loop = () => {
        tick++;
        renderer.render(scene, camera);
        if (window.fixture.advanceAfterDraw) tick++;
        window.fixture.frame = requestAnimationFrame(loop);
      };
      window.fixture.frame = requestAnimationFrame(loop);
    })()`;
    await page.evaluate(start);
    const frame = await page.evaluate<{tick:number;png:string;audit:{probeDetected:boolean}}>(
      `window.__pmCaptureGameplayAuditFrame(() => ${IN_PAGE_RUN_SCENE_AUDIT_FN})`);
    expect(frame.tick).toBeGreaterThan(5);
    expect(frame.audit.probeDetected).toBe(true);
    const image = Buffer.from(frame.png.slice("data:image/png;base64,".length), "base64");
    expect(analyzePngVisualMetrics(image).nonBlackRatio).toBeGreaterThan(0.9);

    const wrongTick = await page.evaluate(`window.__pmCaptureGameplayAuditFrame(() => {
      window.fixture.bumpTick(); return ${IN_PAGE_RUN_SCENE_AUDIT_FN};
    })`);
    expect(wrongTick).toBeNull();
    await page.evaluate("window.fixture.advanceAfterDraw = true");
    await expect(page.evaluate("window.__pmCaptureGameplayAuditFrame()")).resolves.toBeNull();
    await page.evaluate("window.fixture.advanceAfterDraw = false");
    const hidden = await page.evaluate(`window.__pmCaptureGameplayAuditFrame(() => {
      window.fixture.renderer.domElement.style.display = "none"; return ${IN_PAGE_RUN_SCENE_AUDIT_FN};
    })`);
    expect(hidden).toBeNull();
    await page.evaluate(`window.fixture.renderer.domElement.style.display = "block";
      cancelAnimationFrame(window.fixture.frame)`);
    await expect(page.evaluate("window.__pmCaptureGameplayAuditFrame()")).resolves.toBeNull();
  });

  it("reads real geometry bounds for coastal assets and drivers without counting off-screen meshes", async () => {
    await page.evaluate(`(() => {
      const { THREE, renderer, scene, camera, hero } = window.fixture;
      hero.name = "Vehicle hero";
      const coastal = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: "#ffe0b0" }));
      const offscreen = coastal.clone();
      coastal.name = offscreen.name = "Mediterranean_Villa";
      coastal.position.set(2, 0.5, 0);
      offscreen.position.set(1000, 0.5, 0);
      const driver = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.5, 0.4), new THREE.MeshLambertMaterial({ color: "#253454" }));
      driver.name = "Driver";
      driver.position.set(0, 2.7, 0);
      hero.add(driver);
      scene.add(coastal, offscreen);
      renderer.render(scene, camera);
      window.__pmMarkGameplayCanvas();
      window.fixture.driver = driver;
    })()`);
    const visible = await audit();
    expect(visible.probeDetected).toBe(true);
    expect(visible.worldLuminanceSpreadP95P10).toBeGreaterThan(0);
    expect(visible.detectedCoastalKitInstances).toBe(1);
    expect(visible.visibleDriverDetected).toBe(true);
    await page.evaluate(`(() => {
      const { renderer, scene, camera, driver } = window.fixture;
      driver.position.x = 1000;
      renderer.render(scene, camera);
      window.__pmMarkGameplayCanvas();
    })()`);
    const cropped = await audit();
    expect(cropped.visibleDriverDetected).toBe(false);
    expect(cropped.detectedCoastalKitInstances).toBe(1);
  });

  it("rejects detached renderers, visible decoys, fake contexts and replacement gameplay canvases", async () => {
    await page.evaluate(`(() => {
      const { THREE, scene, camera } = window.fixture;
      const trueProbe = window.__PRESSMAKE_SCENE_PROBE__;
      const decoy = new THREE.WebGLRenderer();
      decoy.setSize(100, 80);
      decoy.render(scene, camera);
      window.testDecoy = { trueProbe, decoy };
      window.__PRESSMAKE_SCENE_PROBE__ = { ...trueProbe, renderer: decoy };
    })()`);
    expect((await audit()).probeDetected).toBe(false);
    await page.evaluate("document.body.append(window.testDecoy.decoy.domElement); window.__pmMarkGameplayCanvas()");
    expect((await audit()).probeDetected).toBe(false);
    await page.evaluate(`(() => {
      const { trueProbe, decoy } = window.testDecoy;
      window.__PRESSMAKE_SCENE_PROBE__ = { ...trueProbe, renderer: {
        domElement: trueProbe.renderer.domElement, getContext: () => decoy.getContext(),
      } };
    })(); window.__pmMarkGameplayCanvas()`);
    expect((await audit()).probeDetected).toBe(false);
    await page.evaluate(`(() => {
      const { trueProbe, decoy } = window.testDecoy;
      trueProbe.renderer.domElement.remove();
      window.__PRESSMAKE_SCENE_PROBE__ = { ...trueProbe, renderer: decoy };
    })()`);
    expect((await audit()).probeDetected).toBe(false);
    await page.evaluate("window.__pmMarkGameplayCanvas()");
    expect((await audit()).probeDetected).toBe(true);
  });

  it("rejects a registration swapped around capture and a decoy scene on the same renderer", async () => {
    await page.evaluate(`(() => {
      const { THREE } = window.fixture;
      window.__PRESSMAKE_SCENE_PROBE__ = { ...window.__PRESSMAKE_SCENE_PROBE__, scene: new THREE.Scene() };
    })()`);
    expect((await audit()).probeDetected).toBe(false);
    await page.evaluate("window.__pmMarkGameplayCanvas()");
    expect((await audit()).probeDetected).toBe(false);
  });

  it("restores cube face, mip, logical and GL bounds, clear and shadow state even when the first render throws", async () => {
    await page.evaluate(`(() => {
      const { THREE, renderer, gl } = window.fixture;
      const cube = new THREE.WebGLCubeRenderTarget(64, { generateMipmaps: true });
      cube.viewport.set(1, 2, 12, 11);
      cube.scissor.set(3, 1, 8, 7);
      cube.scissorTest = false;
      renderer.setRenderTarget(cube, 4, 2);
      renderer.setViewport(2, 3, 11, 10);
      renderer.setScissor(4, 2, 6, 5);
      renderer.setScissorTest(true);
      renderer.setClearColor(0x314159, 0.41);
      renderer.autoClear = false;
      renderer.autoClearColor = renderer.autoClearDepth = renderer.autoClearStencil = false;
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = true;
      window.readState = () => ({
        sameTarget: renderer.getRenderTarget() === cube,
        face: renderer.getActiveCubeFace(), mip: renderer.getActiveMipmapLevel(),
        viewport: renderer.getViewport(new THREE.Vector4()).toArray(),
        currentViewport: renderer.getCurrentViewport(new THREE.Vector4()).toArray(),
        glViewport: [...gl.getParameter(gl.VIEWPORT)],
        scissor: renderer.getScissor(new THREE.Vector4()).toArray(),
        glScissor: [...gl.getParameter(gl.SCISSOR_BOX)],
        scissorTest: renderer.getScissorTest(), glScissorTest: gl.isEnabled(gl.SCISSOR_TEST),
        cubeViewport: cube.viewport.toArray(), cubeScissor: cube.scissor.toArray(), cubeScissorTest: cube.scissorTest,
        clear: renderer.getClearColor(new THREE.Color()).getHex(), alpha: renderer.getClearAlpha(),
        autoClear: [renderer.autoClear, renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil],
        shadows: [renderer.shadowMap.enabled, renderer.shadowMap.autoUpdate, renderer.shadowMap.needsUpdate, renderer.shadowMap.type],
      });
    })()`);
    const baseline = await page.evaluate("window.readState()");
    expect(baseline).toMatchObject({ sameTarget: true, face: 4, mip: 2, glScissorTest: true });
    expect((await audit()).shadowReceiverDeltaRatio).toBeGreaterThan(0.01);
    expect(await page.evaluate("window.readState()")).toEqual(baseline);
    await page.evaluate("window.fixture.scene.onBeforeRender = () => { throw new Error('first pass failed'); }");
    expect((await audit()).worldLuminanceSpreadP95P10).toBeUndefined();
    expect(await page.evaluate("window.readState()")).toEqual(baseline);
  });

  it("excludes 40 live drift puffs from scenery and hero bounds", async () => {
    const baseline = await audit();
    const counts = await page.evaluate(`(async () => {
      const { scene, hero } = window.fixture;
      const { createMergedCelSmoke } = await import("/runtime/stylized-vfx.js");
      const smoke = createMergedCelSmoke(scene, null, { maxPuffs: 64, style: "bold-drift-plume" });
      hero.add(smoke.group);
      smoke.group.position.x = 18;
      for (let i = 0; i < 40; i++) smoke.emit([i * 0.03, 0.4, 0], [1, 0, 0], 1, 2);
      smoke.update(1 / 60);
      return [smoke.activeCount(), smoke.fillMesh.count, smoke.outlineMesh.count];
    })()`);
    expect(counts).toEqual([40, 40, 40]);
    const report = await audit();
    expect(report.repeatedPrimitiveDressingInstances).toBe(0);
    expect(report.heroViewportWidthRatio).toBe(baseline.heroViewportWidthRatio);
    expect(report.heroClipped).toBe(false);
    expect(report.defects.map(f => f.code)).not.toContain("PRIMITIVE_DRESSING_SPAM");
  });

  it("keeps the framing of a camera-mounted focal object stable as the camera turns", async () => {
    await page.evaluate(`(() => {
      const { THREE, renderer, scene, camera, hero, caster } = window.fixture;
      camera.rotation.set(0, 0, 0);
      camera.add(hero);
      scene.add(camera);
      hero.position.set(0.15, 0, -1.4);
      caster.geometry = new THREE.BoxGeometry(0.32, 0.18, 1.8);
      caster.position.set(0, 0, 0);
      renderer.render(scene, camera);
    })()`);
    const front = await audit();
    await page.evaluate(`(() => {
      const { renderer, scene, camera } = window.fixture;
      camera.rotation.y = Math.PI / 4;
      renderer.render(scene, camera);
    })()`);
    const rotated = await audit();
    expect(front.heroClipped).toBe(false);
    expect(rotated.heroClipped).toBe(false);
    expect(rotated.heroViewportWidthRatio).toBe(front.heroViewportWidthRatio);
  });

  it("measures a moonlit subject against its surroundings and accepts visibly lit open water", async () => {
    await page.evaluate(`(() => {
      const { THREE, renderer, scene, camera, caster, receiver, sun, ambient } = window.fixture;
      renderer.shadowMap.enabled = false;
      sun.intensity = 0;
      ambient.intensity = 0.05;
      scene.background = new THREE.Color(0x050508);
      receiver.material.color.set(0x222229);
      caster.material.emissive.set(0x636069);
      renderer.render(scene, camera);
    })()`);
    const moonlit = await audit("stylized-cel", resolveSceneAuditPolicy("A moonlit cabin", "stylized-cel"));
    expect(moonlit.heroLuminanceSpreadP95P10).toBeGreaterThan(0.07);
    expect(moonlit.defects.filter(f => f.severity === "blocking")).toEqual([]);

    await page.evaluate(`(async () => {
      const { renderer, scene, camera, receiver, sun, ambient } = window.fixture;
      const { createOceanSurface } = await import("/runtime/ocean-surface.js");
      const { OceanWaveField } = await import("/runtime/ocean-physics.js");
      receiver.visible = false;
      sun.intensity = 2;
      ambient.intensity = 0.24;
      renderer.shadowMap.enabled = true;
      createOceanSurface(scene, new OceanWaveField({ seed: 42 }), { size: 100, segments: 16 });
      renderer.render(scene, camera);
    })()`);
    const ocean = await audit("stylized-cel", resolveSceneAuditPolicy("Sunlit skiff race", "stylized-cel", "ocean-skiff-3d"));
    expect(ocean.visibleShadowReceiverCount).toBe(0);
    expect(ocean.defects.map(f => f.code)).not.toContain("SHADOWLESS_SUNLIT_WORLD");
    expect(ocean.defects.map(f => f.code)).not.toContain("UNTEXTURED_WORLD_SURFACES");
  });

  it("renders the cel dome through the far plane at 500 and 1000 world units", async () => {
    const pixels = await page.evaluate(`(async () => {
      const { THREE, renderer, gl } = window.fixture;
      const { createCelSky } = await import("/runtime/world-presentation.js");
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0);
      const camera = new THREE.PerspectiveCamera(53, innerWidth / innerHeight, 0.1, 1000);
      camera.position.set(100, 40, 25);
      camera.lookAt(100, 41, 24);
      const sky = createCelSky(scene, { cloudQuality: "off" });
      const pixels = [500, 1000].map(far => {
        camera.far = far;
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        const pixel = new Uint8Array(4);
        gl.readPixels(160, 150, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return [...pixel];
      });
      sky.dispose();
      return pixels;
    })()`) as number[][];
    for (const pixel of pixels) expect(Math.max(...pixel.slice(0, 3))).toBeGreaterThan(40);
    expect(pixels[0]).toEqual(pixels[1]);
  });

  it("replays desktop ShiftLeft chord and mobile multiTap on real Chromium buttons with trusted events", async () => {
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await mobilePage.setContent(`
        <!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
        <style>
          body { margin: 0; }
          button { position: fixed; width: 120px; height: 80px; touch-action: none; }
          #steer { left: 20px; bottom: 40px; }
          #drift { right: 20px; bottom: 40px; }
        </style>
        <button id="steer" data-pm-action="steer-right">RIGHT</button>
        <button id="drift" data-pm-action="drift">DRIFT</button>
        <script>
          const heldKeys = new Set();
          const heldTouches = new Set();
          let chordActive = false;
          let multiTouchActive = false;
          let tick = 1;
          setInterval(() => { tick += 1; }, 16);
          window.addEventListener("keydown", (e) => {
            if (!e.isTrusted) return;
            heldKeys.add(e.code);
            if (heldKeys.has("ArrowUp") && heldKeys.has("ArrowRight") && heldKeys.has("ShiftLeft")) {
              chordActive = true;
            }
          });
          window.addEventListener("keyup", (e) => { heldKeys.delete(e.code); });
          for (const id of ["steer", "drift"]) {
            const el = document.getElementById(id);
            el.addEventListener("pointerdown", (e) => {
              if (!e.isTrusted) return;
              heldTouches.add(id);
              if (heldTouches.has("steer") && heldTouches.has("drift")) multiTouchActive = true;
            });
            el.addEventListener("pointerup", () => { heldTouches.delete(id); });
            el.addEventListener("touchstart", (e) => {
              if (!e.isTrusted) return;
              heldTouches.add(id);
              if (heldTouches.has("steer") && heldTouches.has("drift")) multiTouchActive = true;
            });
            el.addEventListener("touchend", () => { heldTouches.delete(id); });
          }
          window.__PRESSMAKE__ = {
            getSnapshot: () => ({
              schemaVersion: 1,
              phase: "playing",
              seed: 42,
              sceneId: "main",
              tick,
              metrics: {
                chordActive,
                multiTouchActive,
                heldKeyCount: heldKeys.size,
                heldTouchCount: heldTouches.size,
              },
              objects: [],
              recentEvents: [],
            }),
          };
        </script>
      `);
      const cdp = await mobilePage.context().newCDPSession(mobilePage);
      try {
        const driver = {
          send: (method: any, args: any) => cdp.send(method, args),
          evaluate: (script: string) => mobilePage.evaluate(script),
          readSnapshot: () => mobilePage.evaluate(() => (window as any).__PRESSMAKE__.getSnapshot()),
          pause: (ms: number) => mobilePage.waitForTimeout(ms),
        };
        const chordProbe: ExperienceProbe = {
          action: "Hold throttle + steer + ShiftLeft drift chord",
          expected: "Kart enters drift while holding ArrowUp+ArrowRight+ShiftLeft",
          metric: { name: "chordActive", equals: true },
          desktop: [{ type: "chord", codes: ["ArrowUp", "ArrowRight", "ShiftLeft"], holdMs: 140 }],
          mobile: [{ type: "multiTap", points: [{ target: "steer-right" }, { target: "drift" }], holdMs: 140 }],
        };
        const desktopTrace: InputTraceStep[] = [];
        const chordSummary = await replayExperience(
          chordProbe,
          { id: "desktop", width: 390, height: 844, isMobile: false, hasTouch: false },
          driver,
          desktopTrace,
        );
        expect(chordSummary).toContain("Observed chordActive");
        expect((await driver.readSnapshot()).metrics.heldKeyCount).toBe(0);

        const mobileProbe: ExperienceProbe = {
          ...chordProbe,
          metric: { name: "multiTouchActive", equals: true },
        };
        const mobileTrace: InputTraceStep[] = [];
        const touchSummary = await replayExperience(
          mobileProbe,
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
          driver,
          mobileTrace,
        );
        expect(touchSummary).toContain("Observed multiTouchActive");
        expect((await driver.readSnapshot()).metrics.heldTouchCount).toBe(0);
      } finally {
        await cdp.detach().catch(() => {});
      }
    } finally {
      await mobilePage.close();
    }
  });
});

describe("Phase 5 brief-fidelity observers & ExperienceProbe chord/multiTap replay", () => {
  const makeLitKartScene = (opts: {
    includeCoastalKit?: boolean;
    includeVisibleDriver?: boolean;
    driverHidden?: boolean;
    rivals?: "none" | "primitive-blobs" | "shared-glb";
    nonVehicleHero?: boolean;
  }) => {
    const camera = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 10);
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.6 };
    const road = {
      type: "Mesh",
      name: "StylizedCircuitRoad",
      visible: true,
      receiveShadow: true,
      userData: { pressmakeRole: "road" },
      geometry: { type: "BufferGeometry", attributes: { position: { count: 2400 } }, index: { count: 7200 } },
      material: { type: "MeshToonMaterial", map: { isTexture: true } },
    };
    const heroChildren: any[] = [
      {
        type: "Mesh",
        name: opts.nonVehicleHero ? "CrystalCore" : "KartChassis",
        visible: true,
        castShadow: true,
        receiveShadow: true,
        matrixWorld: makeIdentityMatrix4(0, 0, 0),
        geometry: {
          type: "BufferGeometry",
          attributes: { position: { count: 2800 } },
          index: { count: 8400 },
          boundingBox: { min: { x: -1.6, y: 0, z: -2.0 }, max: { x: 1.6, y: 1.2, z: 2.0 } },
        },
        material: { type: "MeshToonMaterial", map: { isTexture: true } },
      },
    ];
    if (opts.includeVisibleDriver) {
      heroChildren.push({
        type: "Group",
        name: "ChibiDriver",
        visible: !opts.driverHidden,
        userData: { pressmakeRole: "driver", pressmakeVisibleDriver: true },
        children: [
          {
            type: "Mesh",
            name: "DriverMergedBody",
            visible: true,
            castShadow: true,
            geometry: {
              type: "BufferGeometry",
              attributes: { position: { count: 620 } },
              index: { count: 1860 },
              boundingBox: { min: { x: -0.4, y: 0.6, z: -0.4 }, max: { x: 0.4, y: 1.5, z: 0.4 } },
            },
            material: { type: "MeshToonMaterial" },
          },
        ],
      });
    }
    const hero = {
      type: "Group",
      name: opts.nonVehicleHero ? "CrystalOrbHero" : "PressMakeHeroRoot",
      visible: true,
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      children: heroChildren,
    };
    const children: any[] = [sunLight, hero, road];
    if (opts.includeCoastalKit) {
      children.push(
        {
          type: "Group",
          name: "Mediterranean_Villa",
          visible: true,
          children: [
            {
              type: "Mesh",
              name: "VillaWall",
              visible: true,
              castShadow: true,
              receiveShadow: true,
              geometry: { type: "BufferGeometry", attributes: { position: { count: 900 } }, index: { count: 2700 } },
              material: { type: "MeshToonMaterial", map: { isTexture: true } },
            },
          ],
        },
        {
          type: "InstancedMesh",
          isInstancedMesh: true,
          name: "Pine_Cluster_A",
          visible: true,
          count: 6,
          castShadow: true,
          geometry: { type: "BufferGeometry", attributes: { position: { count: 1200 } }, index: { count: 3600 } },
          material: { type: "MeshToonMaterial", map: { isTexture: true } },
        },
      );
    }
    if (opts.rivals === "primitive-blobs") {
      for (let i = 1; i <= 2; i++) {
        children.push({
          type: "Group",
          name: `OpponentKart_${i}`,
          visible: true,
          userData: { pressmakeRole: "opponent", pressmakeObjectId: `rival-${i}` },
          children: [
            {
              type: "Mesh",
              name: "MergedUntexturedBlob",
              visible: true,
              castShadow: true,
              geometry: { type: "BufferGeometry", attributes: { position: { count: 1400 } }, index: { count: 4200 } },
              material: { type: "MeshStandardMaterial" },
            },
          ],
        });
      }
    } else if (opts.rivals === "shared-glb") {
      for (let i = 1; i <= 2; i++) {
        children.push({
          type: "Group",
          name: `OpponentKart_${i}`,
          visible: true,
          userData: { pressmakeRole: "opponent", pressmakeObjectId: `rival-${i}`, pressmakeAssetSource: "shared-glb" },
          children: [
            {
              type: "Mesh",
              name: "SharedKartBody",
              visible: true,
              castShadow: true,
              geometry: { type: "BufferGeometry", attributes: { position: { count: 2800 } }, index: { count: 8400 } },
              material: { type: "MeshToonMaterial", map: { isTexture: true } },
            },
          ],
        });
      }
    }
    const scene = { type: "Scene", visible: true, children };
    linkParents(scene);
    const renderer = makeMockRenderer({
      shadowMapEnabled: true,
      pixelColor: (x, y, shadowsOn) => {
        if (y < 7) return [130, 205, 250];
        if (shadowsOn && x >= 10 && x <= 20 && y >= 10 && y <= 15) return [42, 46, 78];
        return [180, 195, 210];
      },
    });
    return { renderer, scene, camera, hero };
  };

  const kartPolicy = resolveProjectSceneAuditPolicy(
    "我想要一个类似跑跑卡丁车一样的游戏，Q版卡通赛璐璐画风",
    "stylized-cel",
    "street-racer-3d",
  );
  const kartProfile: PlaytestProfile = {
    ...PROFILE_CEL,
    archetypeId: "street-racer-3d",
    worldTheme: "cartoon-circuit",
    sceneAuditPolicy: kartPolicy,
  };

  it("blocks OFF_BRIEF_THEME_KIT when coastal_kit assets appear in a cartoon-circuit project", async () => {
    const { renderer, scene, camera, hero } = makeLitKartScene({
      includeCoastalKit: true,
      includeVisibleDriver: true,
      rivals: "shared-glb",
    });
    const audit = runInPageAudit({ renderer, scene, camera, getHeroObject: () => hero }, "stylized-cel", kartPolicy);
    expect(audit.detectedCoastalKitInstances).toBe(7);
    expect(audit.defects).toContainEqual(
      expect.objectContaining({ code: "OFF_BRIEF_THEME_KIT", severity: "blocking", metric: 7 }),
    );
    const evidence = await runFinalizedFixture({ profile: kartProfile, sceneAudit: audit });
    expect(evidence.promotable).toBe(false);
    expect(evidence.visualAssessment?.verdict).toBe("rejected");
    expect(evidence.sceneAudit?.blockingDefectCodes).toContain("OFF_BRIEF_THEME_KIT");
  });

  it("blocks missing visible driver on hero vehicle and passes when driver is visibly mounted; leaves non-vehicle undefined", async () => {
    const nonVeh = makeLitKartScene({ nonVehicleHero: true });
    const nonVehAudit = runInPageAudit(
      { renderer: nonVeh.renderer, scene: nonVeh.scene, camera: nonVeh.camera, getHeroObject: () => nonVeh.hero },
      "stylized-cel",
    );
    expect(nonVehAudit.visibleDriverDetected).toBeUndefined();

    const missingDriver = makeLitKartScene({ includeVisibleDriver: false, rivals: "shared-glb" });
    const missingAudit = runInPageAudit(
      { renderer: missingDriver.renderer, scene: missingDriver.scene, camera: missingDriver.camera, getHeroObject: () => missingDriver.hero },
      "stylized-cel",
      kartPolicy,
    );
    expect(missingAudit.visibleDriverDetected).toBe(false);
    expect(missingAudit.defects).toContainEqual(
      expect.objectContaining({ code: "HERO_OR_FLEET_COHESION", severity: "blocking" }),
    );
    const rejectedEvidence = await runFinalizedFixture({ profile: kartProfile, sceneAudit: missingAudit });
    expect(rejectedEvidence.promotable).toBe(false);
    expect(rejectedEvidence.visualAssessment?.verdict).toBe("rejected");
    expect(rejectedEvidence.visualAssessment?.subscores.heroSilhouette).toBeLessThanOrEqual(30);

    const hiddenDriver = makeLitKartScene({ includeVisibleDriver: true, driverHidden: true, rivals: "shared-glb" });
    const hiddenAudit = runInPageAudit(
      { renderer: hiddenDriver.renderer, scene: hiddenDriver.scene, camera: hiddenDriver.camera, getHeroObject: () => hiddenDriver.hero },
      "stylized-cel",
      kartPolicy,
    );
    expect(hiddenAudit.visibleDriverDetected).toBe(false);

    const visibleDriver = makeLitKartScene({ includeVisibleDriver: true, rivals: "shared-glb" });
    const passAudit = runInPageAudit(
      { renderer: visibleDriver.renderer, scene: visibleDriver.scene, camera: visibleDriver.camera, getHeroObject: () => visibleDriver.hero },
      "stylized-cel",
      kartPolicy,
    );
    expect(passAudit.visibleDriverDetected).toBe(true);
    expect(passAudit.rivalGlbCount).toBe(2);
    expect(passAudit.rivalPrimitiveBlobCount).toBe(0);
    expect(passAudit.defects).toEqual([]);
    const passEvidence = await runFinalizedFixture({ profile: kartProfile, sceneAudit: passAudit });
    expect(passEvidence.promotable).toBe(true);
  });

  it("blocks untextured primitive-blob rivals when cohesive fleet is required and warns when optional", async () => {
    const blobRivals = makeLitKartScene({ includeVisibleDriver: true, rivals: "primitive-blobs" });
    const audit = runInPageAudit(
      { renderer: blobRivals.renderer, scene: blobRivals.scene, camera: blobRivals.camera, getHeroObject: () => blobRivals.hero },
      "stylized-cel",
      kartPolicy,
    );
    expect(audit.rivalGlbCount).toBe(0);
    expect(audit.rivalPrimitiveBlobCount).toBe(2);
    expect(audit.defects).toContainEqual(
      expect.objectContaining({ code: "HERO_OR_FLEET_COHESION", severity: "blocking", metric: 2 }),
    );
    const evidence = await runFinalizedFixture({ profile: kartProfile, sceneAudit: audit });
    expect(evidence.promotable).toBe(false);
    expect(evidence.sceneAudit?.blockingDefectCodes).toContain("HERO_OR_FLEET_COHESION");

    const relaxedPolicy = {
      ...kartPolicy,
      briefFidelity: { ...kartPolicy.briefFidelity!, requiresCohesiveFleet: false },
    };
    const relaxedAudit = runInPageAudit(
      { renderer: blobRivals.renderer, scene: blobRivals.scene, camera: blobRivals.camera, getHeroObject: () => blobRivals.hero },
      "stylized-cel",
      relaxedPolicy,
    );
    expect(relaxedAudit.defects).toContainEqual(
      expect.objectContaining({ code: "HERO_OR_FLEET_COHESION", severity: "warning", metric: 2 }),
    );
    expect(relaxedAudit.defects.filter((d) => d.severity === "blocking")).toEqual([]);
  });

  it("replays ExperienceProbe chord (simultaneous keyDown + reverse keyUp), ShiftLeft/ControlLeft keys, and multiTap", async () => {
    const commands: Array<[string, Record<string, unknown>]> = [];
    const pauses: number[] = [];
    let tick = 5;
    const driver = {
      send: async (method: string, params: Record<string, unknown>) => {
        commands.push([method, params]);
      },
      evaluate: async () => ({ x: 100, y: 200 }),
      pause: async (ms: number) => {
        pauses.push(ms);
        tick += Math.max(1, Math.round(ms / 20));
      },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1,
        phase: "playing",
        seed: 42,
        sceneId: "main",
        tick,
        metrics: { drifted: commands.some(([, p]) => p.code === "ShiftLeft" && p.type === "rawKeyDown") },
        objects: [],
        recentEvents: [],
      }),
    };
    const probe: ExperienceProbe = {
      action: "Drift right with ShiftLeft chord then ignite ControlLeft nitro",
      expected: "Kart drifts and fires nitro",
      metric: { name: "drifted", equals: true },
      desktop: [
        { type: "chord", codes: ["ArrowUp", "ArrowRight", "ShiftLeft"], holdMs: 220 },
        { type: "key", code: "ControlLeft", holdMs: 80 },
      ],
      mobile: [
        { type: "multiTap", points: [{ x: 0.25, y: 0.8 }, { x: 0.8, y: 0.8 }], holdMs: 180 },
      ],
    };
    const trace: InputTraceStep[] = [];
    const summary = await replayExperience(
      probe,
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
      driver as any,
      trace,
    );
    expect(summary).toContain("Observed drifted");
    expect(commands.slice(0, 6)).toEqual([
      ["Input.dispatchKeyEvent", expect.objectContaining({ type: "rawKeyDown", code: "ShiftLeft", key: "Shift", windowsVirtualKeyCode: 16, location: 1, modifiers: 8 })],
      ["Input.dispatchKeyEvent", expect.objectContaining({ type: "rawKeyDown", code: "ArrowUp", key: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 8 })],
      ["Input.dispatchKeyEvent", expect.objectContaining({ type: "rawKeyDown", code: "ArrowRight", key: "ArrowRight", windowsVirtualKeyCode: 39, modifiers: 8 })],
      ["Input.dispatchKeyEvent", expect.objectContaining({ type: "keyUp", code: "ArrowRight", key: "ArrowRight", windowsVirtualKeyCode: 39, modifiers: 8 })],
      ["Input.dispatchKeyEvent", expect.objectContaining({ type: "keyUp", code: "ArrowUp", key: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 8 })],
      ["Input.dispatchKeyEvent", expect.objectContaining({ type: "keyUp", code: "ShiftLeft", key: "Shift", windowsVirtualKeyCode: 16, location: 1, modifiers: 0 })],
    ]);
    expect(commands[6]).toEqual([
      "Input.dispatchKeyEvent",
      expect.objectContaining({ type: "rawKeyDown", code: "ControlLeft", key: "Control", windowsVirtualKeyCode: 17, location: 1, modifiers: 2 }),
    ]);
    expect(pauses).toContain(220);
    expect(replayControlDuration(probe, { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }))
      .toBeGreaterThanOrEqual(220 + 80 + 300);

    const touchCmds: Array<[string, Record<string, unknown>]> = [];
    const touchDriver = {
      send: async (method: string, params: Record<string, unknown>) => {
        touchCmds.push([method, params]);
      },
      evaluate: async () => null,
      pause: async () => { tick += 2; },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1,
        phase: "playing",
        seed: 42,
        sceneId: "main",
        tick,
        metrics: { drifted: touchCmds.some(([, p]) => Array.isArray(p.touchPoints) && p.touchPoints.length === 2) },
        objects: [],
        recentEvents: [],
      }),
    };
    const touchTrace: InputTraceStep[] = [];
    const touchSummary = await replayExperience(
      probe,
      { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      touchDriver as any,
      touchTrace,
    );
    expect(touchSummary).toContain("Observed drifted");
    expect(touchCmds.map(([m, p]) => [m, p.type, (p.touchPoints as unknown[]).length])).toEqual([
      ["Input.dispatchTouchEvent", "touchStart", 2],
      ["Input.dispatchTouchEvent", "touchEnd", 0],
    ]);

    // Chord modifier ordering, dual-Shift refcount, and resilient keyUp cleanup when one keyUp throws.
    const chordCmds: Array<{ type: string; code: string; modifiers: number }> = [];
    let failedOnce = false;
    const chordDriver = {
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Input.dispatchKeyEvent") {
          chordCmds.push({
            type: String(params.type),
            code: String(params.code),
            modifiers: Number(params.modifiers ?? 0),
          });
          if (params.type === "keyUp" && params.code === "ArrowRight" && !failedOnce) {
            failedOnce = true;
            throw new Error("Simulated transient CDP keyUp error");
          }
        }
      },
      evaluate: async () => null,
      pause: async () => { tick += 1; },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1,
        phase: "playing",
        seed: 42,
        sceneId: "main",
        tick,
        metrics: { drifted: true },
        objects: [],
        recentEvents: [],
      }),
    };
    await expect(
      replayExperience(
        {
          action: "Dual shift chord cleanup",
          expected: "Modifiers pressed first and all keys released even after keyUp failure",
          desktop: [{ type: "chord", codes: ["ArrowRight", "ShiftLeft", "ShiftRight"], holdMs: 80 }],
          mobile: [],
        },
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        chordDriver as any,
        [],
      ),
    ).rejects.toThrow("Simulated transient CDP keyUp error");
    expect(chordCmds).toEqual([
      { type: "rawKeyDown", code: "ShiftLeft", modifiers: 8 },
      { type: "rawKeyDown", code: "ShiftRight", modifiers: 8 },
      { type: "rawKeyDown", code: "ArrowRight", modifiers: 8 },
      { type: "keyUp", code: "ArrowRight", modifiers: 8 },
      { type: "keyUp", code: "ShiftRight", modifiers: 8 },
      { type: "keyUp", code: "ShiftLeft", modifiers: 0 },
    ]);

    // P0/P1 fail-closed protocol checks: absent visibleDriverDetected or detectedCoastalKitInstances MUST block promotion.
    const baselineScene = makeLitKartScene({ includeVisibleDriver: true, rivals: "shared-glb" });
    const fullAudit = runInPageAudit(
      { renderer: baselineScene.renderer, scene: baselineScene.scene, camera: baselineScene.camera, getHeroObject: () => baselineScene.hero },
      "stylized-cel",
      kartPolicy,
    );
    const { visibleDriverDetected: _omitDriver, detectedCoastalKitInstances: _omitCoastal, ...omittedAudit } = fullAudit;
    const missingDefects = evaluateSceneAuditFindings(omittedAudit as SceneAuditViewportReport, "stylized-cel", kartPolicy);
    expect(missingDefects.some((d) => d.code === "HERO_OR_FLEET_COHESION" && d.severity === "blocking")).toBe(true);
    expect(missingDefects.some((d) => d.code === "OFF_BRIEF_THEME_KIT" && d.severity === "blocking")).toBe(true);
  });

  it("projects InstancedMesh.instanceMatrix for coastal_kit frustum detection and includes drag.holdMs in replayControlDuration", () => {
    // Camera at (50, 0, 20) looking down -Z: world origin (0,0,0) is outside the frustum!
    const baseCam = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 20);
    const shiftedCam = {
      projectionMatrix: baseCam.projectionMatrix,
      matrixWorldInverse: {
        elements: [
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          -50, 0, -20, 1,
        ],
      },
    };
    const instanceArray = new Float32Array([
      ...makeIdentityMatrix4(50, 0, 5).elements,  // inside shifted camera frustum
      ...makeIdentityMatrix4(50, 0, 60).elements, // behind shifted camera
    ]);
    const inst = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "Mediterranean_Villa",
      visible: true,
      count: 2,
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      instanceMatrix: { array: instanceArray },
      geometry: {
        boundingBox: { min: { x: -1, y: -2, z: -1 }, max: { x: 1, y: 2, z: 1 } },
        attributes: { position: { count: 24 } },
      },
      material: { type: "MeshStandardMaterial", name: "CoastalVillaMat" },
    };
    const scene = { type: "Scene", visible: true, children: [inst] };
    linkParents(scene);
    const renderer = makeMockRenderer({ shadowMapEnabled: true, pixelColor: () => [120, 140, 160] });
    const report = runInPageAudit({ renderer, scene, camera: shiftedCam }, "stylized-cel");
    expect(report.detectedCoastalKitInstances).toBe(1);

    // Camera looking directly at world origin (0,0,0), while all instances sit behind camera (+Z > 10).
    const originCam = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 10);
    inst.instanceMatrix.array = new Float32Array([
      ...makeIdentityMatrix4(0, 0, 40).elements,
      ...makeIdentityMatrix4(0, 0, 55).elements,
    ]);
    const offscreenReport = runInPageAudit({ renderer, scene, camera: originCam }, "stylized-cel");
    expect(offscreenReport.detectedCoastalKitInstances).toBe(0);

    const holdProbe = {
      action: "Hold virtual stick",
      expected: "Moves hero across courtyard",
      desktop: [],
      mobile: [
        { type: "drag" as const, from: { x: 0.2, y: 0.8 }, to: { x: 0.35, y: 0.8 }, holdMs: 1500 },
        { type: "drag" as const, from: { x: 0.2, y: 0.8 }, to: { x: 0.35, y: 0.8 }, holdMs: 1500 },
      ],
    };
    const mobileBudget = replayControlDuration(holdProbe, { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true });
    expect(mobileBudget).toBeGreaterThanOrEqual(4000);
  });
});

describe("hero line-of-sight occlusion & HUD safe-area audit", () => {
  const camera = makePerspectiveCamera(60, 16 / 9, 0.5, 200, 10);
  const makeHero = () => ({
    type: "Mesh",
    name: "Hero",
    visible: true,
    matrixWorld: makeIdentityMatrix4(0, 0, 0),
    geometry: {
      type: "BufferGeometry",
      attributes: { position: { count: 2400 } },
      index: { count: 7200 },
      boundingBox: { min: { x: -2.2, y: -1, z: -1 }, max: { x: 2.2, y: 1, z: 1 } },
    },
    material: { type: "MeshStandardMaterial", map: { isTexture: true } },
  });
  const makeBoxWall = (z: number, material: Record<string, unknown> = { type: "MeshStandardMaterial", map: { isTexture: true } }) => ({
    type: "Mesh",
    name: "StoneWall",
    visible: true,
    matrixWorld: makeIdentityMatrix4(0, 0, z),
    geometry: {
      type: "BoxGeometry",
      attributes: { position: { count: 24 } },
      index: { count: 36 },
      boundingBox: { min: { x: -8, y: -5, z: -0.25 }, max: { x: 8, y: 5, z: 0.25 } },
    },
    material,
  });
  const makeTriangleMesh = (name: string, z: number, quads: Array<[number, number, number, number]>) => {
    const positions: number[] = [];
    const index: number[] = [];
    for (const [x0, y0, x1, y1] of quads) {
      const base = positions.length / 3;
      positions.push(x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0);
      index.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    const xs = quads.flatMap(([x0, , x1]) => [x0, x1]);
    const ys = quads.flatMap(([, y0, , y1]) => [y0, y1]);
    return {
      type: "Mesh",
      name,
      visible: true,
      matrixWorld: makeIdentityMatrix4(0, 0, z),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: positions.length / 3, itemSize: 3, array: new Float32Array(positions) } },
        index: { count: index.length, array: new Uint16Array(index) },
        boundingBox: { min: { x: Math.min(...xs), y: Math.min(...ys), z: 0 }, max: { x: Math.max(...xs), y: Math.max(...ys), z: 0 } },
      },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
  };
  const audit = (children: unknown[], hero: unknown) => {
    const scene = { type: "Scene", visible: true, children };
    linkParents(scene);
    return runInPageAudit({ scene, camera, getHeroObject: () => hero }, "unbound-neon");
  };

  it("blocks a hero hidden behind an opaque wall and ignores walls behind the hero or made of glass", () => {
    const hero = makeHero();
    const walled = audit([hero, makeBoxWall(5)], hero);
    expect(walled.heroOcclusionRatio).toBe(1);
    expect(walled.defects).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "HERO_OCCLUDED", severity: "blocking", metric: 1 }),
    ]));

    const behind = audit([hero, makeBoxWall(-5)], hero);
    expect(behind.heroOcclusionRatio).toBe(0);
    expect(behind.defects.some(d => d.code === "HERO_OCCLUDED")).toBe(false);

    const glass = audit([hero, makeBoxWall(5, { type: "MeshPhysicalMaterial", transparent: true, opacity: 0.3 })], hero);
    expect(glass.heroOcclusionRatio).toBe(0);
    expect(glass.defects).toEqual([]);
  });

  it("refines AABB hits with real triangles so an archway does not count as occlusion", () => {
    const hero = makeHero();
    const solidPanel = audit([hero, makeTriangleMesh("Billboard", 5, [[-8, -5, 8, 5]])], hero);
    expect(solidPanel.heroOcclusionRatio).toBe(1);
    // Two pillars whose AABB spans the hero, with an open gap in the middle.
    const archway = audit([hero, makeTriangleMesh("Archway", 5, [[-8, -5, -4, 5], [4, -5, 8, 5]])], hero);
    expect(archway.heroOcclusionRatio).toBe(0);
    expect(archway.defects).toEqual([]);
    // A low wall hides the bottom corners only: warning-level partial occlusion stays non-blocking.
    const lowWall = audit([hero, makeTriangleMesh("LowWall", 5, [[-8, -5, 8, -0.1]])], hero);
    expect(lowWall.heroOcclusionRatio).toBeGreaterThan(0);
    expect(lowWall.heroOcclusionRatio).toBeLessThan(0.75);
    expect(lowWall.defects.some(d => d.code === "HERO_OCCLUDED" && d.severity === "blocking")).toBe(false);
  });

  const runWithDom = (overlays: Array<{ rect: { left: number; top: number; width: number; height: number }; style?: Record<string, string>; tag?: string; text?: string }>) => {
    const hero = makeHero();
    const scene = { type: "Scene", visible: true, children: [hero] };
    linkParents(scene);
    const elements = overlays.map(o => ({
      tagName: o.tag ?? "DIV",
      childNodes: o.text ? [{ nodeType: 3, textContent: o.text }] : [],
      getBoundingClientRect: () => o.rect,
      contains: () => false,
      style: o.style ?? {},
    }));
    const ctx = createContext({
      __PRESSMAKE_SCENE_PROBE__: { scene, camera, getHeroObject: () => hero, createAuditRenderTarget: mockTarget },
      __pmGetGameplayAuditContext: () => ({}),
      innerWidth: 1280,
      innerHeight: 720,
      document: { querySelectorAll: () => elements },
      getComputedStyle: (el: { style: Record<string, string> }) => ({
        display: "block", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none",
        borderTopWidth: "0px", borderTopColor: "rgba(0, 0, 0, 0)", ...el.style,
      }),
    });
    ctx.window = ctx;
    const parsed = parseSceneAuditViewportReport(runInContext(IN_PAGE_RUN_SCENE_AUDIT_FN, ctx), "mobile", "unbound-neon");
    expect(parsed).toBeDefined();
    return parsed!;
  };

  it("flags a HUD panel covering the hero and accepts corner HUD and transparent full-screen layers", () => {
    const covered = runWithDom([
      { rect: { left: 400, top: 200, width: 480, height: 320 }, style: { backgroundColor: "rgba(12, 12, 20, 0.72)" } },
    ]);
    expect(covered.heroSafeAreaClipped).toBe(true);
    expect(covered.heroInSafeArea).toBe(false);
    expect(covered.defects).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "HERO_SAFE_AREA_CLIPPED", severity: "blocking" }),
    ]));

    const safe = runWithDom([
      { rect: { left: 16, top: 16, width: 220, height: 60 }, text: "Score 120" },
      { rect: { left: 1100, top: 560, width: 140, height: 140 }, tag: "BUTTON" },
      // Transparent full-screen HUD root and an unpainted wrapper over the hero are not occluders.
      { rect: { left: 0, top: 0, width: 1280, height: 720 }, style: { backgroundColor: "rgba(0, 0, 0, 0.5)" } },
      { rect: { left: 500, top: 250, width: 280, height: 220 } },
    ]);
    expect(safe.heroSafeAreaClipped).toBe(false);
    expect(safe.heroInSafeArea).toBe(true);
    expect(safe.defects).toEqual([]);

    const noDom = runInPageAudit({ scene: { type: "Scene", visible: true, children: [] }, camera });
    expect(noDom.heroSafeAreaClipped).toBeUndefined();
    expect(noDom.heroOcclusionRatio).toBeUndefined();
  });

  it("grades occlusion severity deterministically and keeps legacy reports finding-free", () => {
    const base = {
      probeDetected: true, shadowMapEnabled: true, activeShadowLightCount: 1, visibleShadowCasterCount: 1,
      visibleShadowReceiverCount: 1, unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0,
      repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 3,
    };
    const codes = (extra: Partial<SceneAuditViewportReport>) =>
      evaluateSceneAuditFindings({ ...base, ...extra }).map(f => `${f.code}:${f.severity}`);
    expect(codes({})).toEqual([]);
    expect(codes({ heroOcclusionRatio: 0.3, heroInSafeArea: true, heroSafeAreaClipped: false })).toEqual([]);
    expect(codes({ heroOcclusionRatio: 0.56 })).toEqual(["HERO_OCCLUDED:warning"]);
    expect(codes({ heroOcclusionRatio: 0.78 })).toEqual(["HERO_OCCLUDED:blocking"]);
    expect(codes({ heroSafeAreaClipped: true })).toEqual(["HERO_SAFE_AREA_CLIPPED:blocking"]);
    const parsed = parseSceneAuditViewportReport({ ...base, heroOcclusionRatio: 7, heroSafeAreaClipped: false, heroInSafeArea: true }, "desktop");
    expect(parsed).toMatchObject({ heroOcclusionRatio: 1, heroSafeAreaClipped: false, heroInSafeArea: true });
  });

  it("does not false-positive PRIMITIVE_DRESSING_SPAM on 4-corner arena symmetry or lit textured structural meshes while still catching untextured graybox spam (P2-3)", () => {
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.4 };
    const arenaFloor = {
      type: "Mesh",
      name: "ArenaDeck",
      visible: true,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 900 } }, index: { count: 2700 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };

    // 1. 6 distinct 4-corner structural sets (4 each = 24 total) + 16 instanced lit textured fence posts + 12 lit textured beams -> 0 spam!
    const cornerGroups = [
      { prefix: "CornerPost", type: "CylinderGeometry", v: 68, i: 192, box: { min: { x: -0.2, y: 0, z: -0.2 }, max: { x: 0.2, y: 2.4, z: 0.2 } } },
      { prefix: "CornerPad", type: "BoxGeometry", v: 24, i: 36, box: { min: { x: -0.35, y: 0, z: -0.35 }, max: { x: 0.35, y: 0.4, z: 0.35 } } },
      { prefix: "Turnbuckle", type: "CylinderGeometry", v: 44, i: 120, box: { min: { x: -0.1, y: 0, z: -0.1 }, max: { x: 0.1, y: 0.5, z: 0.1 } } },
      { prefix: "StepSlab", type: "BoxGeometry", v: 24, i: 36, box: { min: { x: -0.9, y: 0, z: -0.3 }, max: { x: 0.9, y: 0.25, z: 0.3 } } },
      { prefix: "LightPole", type: "CylinderGeometry", v: 52, i: 144, box: { min: { x: -0.08, y: 0, z: -0.08 }, max: { x: 0.08, y: 4.5, z: 0.08 } } },
      { prefix: "BumperGuard", type: "BoxGeometry", v: 24, i: 36, box: { min: { x: -0.5, y: 0, z: -0.15 }, max: { x: 0.5, y: 0.35, z: 0.15 } } },
    ];
    const fourCornerMeshes = cornerGroups.flatMap((g) =>
      Array.from({ length: 4 }, (_, idx) => ({
        type: "Mesh",
        name: `${g.prefix}_${idx}`,
        visible: true,
        castShadow: true,
        receiveShadow: true,
        geometry: { type: g.type, attributes: { position: { count: g.v } }, index: { count: g.i }, boundingBox: g.box },
        material: { type: "MeshStandardMaterial" },
      })),
    );
    const instancedTexturedFencePosts = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "ArenaFencePosts",
      visible: true,
      count: 16,
      castShadow: true,
      receiveShadow: true,
      matrixWorld: makeIdentityMatrix4(),
      instanceMatrix: { array: Array.from({ length: 16 }, (_, i) => makeIdentityMatrix4(i * 3, 0, -8).elements).flat() },
      geometry: {
        type: "CylinderGeometry",
        attributes: { position: { count: 68 } },
        index: { count: 192 },
        boundingBox: { min: { x: -0.12, y: 0, z: -0.12 }, max: { x: 0.12, y: 1.5, z: 0.12 } },
      },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const instancedTexturedBeams = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "ArenaTimberBeams",
      visible: true,
      count: 12,
      castShadow: true,
      receiveShadow: true,
      matrixWorld: makeIdentityMatrix4(),
      instanceMatrix: { array: Array.from({ length: 12 }, (_, i) => makeIdentityMatrix4(i * 3, 0, 8).elements).flat() },
      geometry: {
        type: "BoxGeometry",
        attributes: { position: { count: 24 } },
        index: { count: 36 },
        boundingBox: { min: { x: -2.0, y: -0.1, z: -0.1 }, max: { x: 2.0, y: 0.1, z: 0.1 } },
      },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };

    const arenaScene = {
      type: "Scene",
      visible: true,
      children: [sunLight, arenaFloor, ...fourCornerMeshes, instancedTexturedFencePosts, instancedTexturedBeams],
    };
    linkParents(arenaScene);
    const arenaAudit = runInPageAudit({ scene: arenaScene }, "stylized-cel");
    expect(arenaAudit.repeatedPrimitiveDressingInstances).toBe(0);
    expect(arenaAudit.defects.map((d) => d.code)).not.toContain("PRIMITIVE_DRESSING_SPAM");

    // 2. Genuine untextured graybox spam (24 untextured BoxGeometry cubes) MUST STILL fail with blocking PRIMITIVE_DRESSING_SPAM!
    const grayboxSpam = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "GrayboxBlocks",
      visible: true,
      count: 24,
      castShadow: true,
      receiveShadow: true,
      geometry: {
        type: "BoxGeometry",
        attributes: { position: { count: 24 } },
        index: { count: 36 },
        boundingBox: { min: { x: -0.5, y: -0.5, z: -0.5 }, max: { x: 0.5, y: 0.5, z: 0.5 } },
      },
      material: { type: "MeshStandardMaterial" },
    };
    const spamScene = { type: "Scene", visible: true, children: [sunLight, arenaFloor, grayboxSpam] };
    linkParents(spamScene);
    const spamAudit = runInPageAudit({ scene: spamScene }, "stylized-cel");
    expect(spamAudit.repeatedPrimitiveDressingInstances).toBe(24);
    expect(spamAudit.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    const grayboxFamilies = Array.from({ length: 6 }, (_, segments) => ({
      ...grayboxSpam,
      count: 4,
      geometry: { ...grayboxSpam.geometry, attributes: { position: { count: 24 + 8 * segments } } },
    }));
    const variedGraybox = { type: "Scene", visible: true, children: [sunLight, arenaFloor, ...grayboxFamilies] };
    linkParents(variedGraybox);
    const variedAudit = runInPageAudit({ scene: variedGraybox }, "stylized-cel");
    expect(variedAudit.repeatedPrimitiveDressingInstances).toBe(24);
    expect(variedAudit.defects.some(d => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    const texturedCubes = {
      type: "Scene",
      visible: true,
      children: [
        sunLight,
        arenaFloor,
        ...[grayboxSpam.geometry, { ...grayboxSpam.geometry, type: "BufferGeometry" }].map(geometry => ({
          ...grayboxSpam, count: 12, geometry, userData: { pressmakeRole: "terrain" },
          material: { type: "MeshStandardMaterial", map: { isTexture: true } },
        })),
      ],
    };
    linkParents(texturedCubes);
    const cubeAudit = runInPageAudit({ scene: texturedCubes }, "stylized-cel");
    expect(cubeAudit.repeatedPrimitiveDressingInstances).toBe(24);
    expect(cubeAudit.defects.some(d => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    // 3. Even textured organic blob spam (24 textured IcosahedronGeometry bushes) MUST STILL fail!
    const texturedBlobSpam = {
      type: "InstancedMesh",
      isInstancedMesh: true,
      name: "TexturedBushes",
      visible: true,
      count: 24,
      castShadow: true,
      geometry: { type: "IcosahedronGeometry", attributes: { position: { count: 60 } } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const blobScene = { type: "Scene", visible: true, children: [sunLight, arenaFloor, texturedBlobSpam] };
    linkParents(blobScene);
    const blobAudit = runInPageAudit({ scene: blobScene }, "stylized-cel");
    expect(blobAudit.repeatedPrimitiveDressingInstances).toBe(24);
    expect(blobAudit.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);
  });

  it("measures overhead cameraPitchDeg for top-down cameras and ignores userData.ignoreBounds=true hero VFX (P0-1 & P2-9)", () => {
    const pitchRad = (58 * Math.PI) / 180;
    const cosP = Math.cos(pitchRad);
    const sinP = Math.sin(pitchRad);
    // Camera rotated -58 deg around X (looking steeply downward: forward = -Z_local = (0, -sinP, -cosP))
    const camDist = 18;
    const camY = Math.sin(pitchRad) * camDist;
    const camZ = Math.cos(pitchRad) * camDist;
    const baseCam = makePerspectiveCamera(50, 16 / 9, 0.5, 200, camDist);
    // Column-major matrixWorld for rotation around X by -pitchRad at (0, camY, camZ):
    // X=(1,0,0), Y=(0,cosP,-sinP), Z=(0,sinP,cosP) => forward = -Z = (0, -sinP, -cosP)
    const worldMat = [
      1, 0, 0, 0,
      0, cosP, -sinP, 0,
      0, sinP, cosP, 0,
      0, camY, camZ, 1,
    ];
    // Inverse of rigid transform (R^T, -R^T * t)
    const tx = 0;
    const ty = -(cosP * camY - sinP * camZ);
    const tz = -(sinP * camY + cosP * camZ);
    const invMat = [
      1, 0, 0, 0,
      0, cosP, sinP, 0,
      0, -sinP, cosP, 0,
      tx, ty, tz, 1,
    ];
    const topDownCamera = {
      ...baseCam,
      userData: { pressmakeCameraStyle: "top-down-arena" },
      matrixWorld: { elements: worldMat },
      matrixWorldInverse: { elements: invMat },
    };

    const heroBody = {
      type: "Mesh",
      name: "HeroBody",
      visible: true,
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 2400 } },
        index: { count: 7200 },
        boundingBox: { min: { x: -0.9, y: 0, z: -0.6 }, max: { x: 0.9, y: 2.35, z: 0.6 } },
      },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };
    const ignoredVfx = {
      type: "Mesh",
      name: "SlashRing",
      visible: true,
      userData: { ignoreBounds: true },
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      geometry: {
        type: "BufferGeometry",
        attributes: { position: { count: 240 } },
        index: { count: 720 },
        boundingBox: { min: { x: -30, y: 0, z: -30 }, max: { x: 30, y: 10, z: 30 } },
      },
      material: { type: "MeshBasicMaterial" },
    };
    const heroRoot = {
      type: "Group",
      name: "HeroRoot",
      visible: true,
      matrixWorld: makeIdentityMatrix4(0, 0, 0),
      children: [heroBody, ignoredVfx],
    };
    const scene = { type: "Scene", visible: true, children: [heroRoot] };
    linkParents(scene);

    const audit = runInPageAudit(
      { scene, camera: topDownCamera, getHeroObject: () => heroRoot },
      "stylized-cel",
    );
    expect(audit.cameraPitchDeg).toBeCloseTo(58, 1);
    expect(audit.cameraStyle).toBe("top-down-arena");
    expect(audit.heroClipped).toBe(false);
    // Giant ignoredVfx (60m wide) MUST NOT blow up heroViewportWidthRatio or clip the hero
    expect(audit.heroViewportWidthRatio).toBeGreaterThan(0.055);
    expect(audit.heroViewportWidthRatio).toBeLessThan(0.25);
    expect(audit.defects.some((d) => d.code === "HERO_FRAMING_OFF")).toBe(false);
  });

  it("P1 anti-cheat: judges BoxGeometry, non-indexed toPlainBufferGeo(), InstancedMesh, and renamed/material-shuffled cubes identically, while permitting genuine thin lit textured batched track structures", () => {
    const sunLight = { type: "DirectionalLight", isDirectionalLight: true, visible: true, castShadow: true, intensity: 2.2 };
    const road = {
      type: "Mesh",
      name: "CircuitAsphalt",
      visible: true,
      castShadow: false,
      receiveShadow: true,
      geometry: { type: "BufferGeometry", attributes: { position: { count: 2400 } }, index: { count: 7200 } },
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    };

    const makeBoxGeometry = (w: number, h: number, d: number, mode: "box-indexed" | "plain-non-indexed") => {
      const hx = w / 2, hy = h / 2, hz = d / 2;
      const corners: Array<[number, number, number]> = [
        [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
        [-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz],
      ];
      const faces = [
        [0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4],
        [2, 3, 7, 6], [0, 3, 7, 4], [1, 2, 6, 5],
      ];
      if (mode === "box-indexed") {
        const arr = new Float32Array(24 * 3);
        let ptr = 0;
        for (const f of faces) {
          for (const ci of f) {
            const c = corners[ci]!;
            arr[ptr++] = c[0]; arr[ptr++] = c[1]; arr[ptr++] = c[2];
          }
        }
        return {
          type: "BoxGeometry",
          attributes: { position: { count: 24, itemSize: 3, array: arr } },
          index: { count: 36 },
          boundingBox: { min: { x: -hx, y: -hy, z: -hz }, max: { x: hx, y: hy, z: hz } },
        };
      }
      // Non-indexed toPlainBufferGeo() clone: 36 unindexed vertices spanning exact same 8 corners!
      const arr = new Float32Array(36 * 3);
      let ptr = 0;
      for (const f of faces) {
        const triVerts = [f[0]!, f[1]!, f[2]!, f[0]!, f[2]!, f[3]!];
        for (const ci of triVerts) {
          const c = corners[ci]!;
          arr[ptr++] = c[0]; arr[ptr++] = c[1]; arr[ptr++] = c[2];
        }
      }
      return {
        type: "BufferGeometry",
        attributes: { position: { count: 36, itemSize: 3, array: arr } },
        boundingBox: { min: { x: -hx, y: -hy, z: -hz }, max: { x: hx, y: hy, z: hz } },
      };
    };

    const runVariant = (children: unknown[]) => {
      const scene = { type: "Scene", visible: true, children: [sunLight, road, ...children] };
      linkParents(scene);
      return runInPageAudit({ scene }, "stylized-cel");
    };

    // Variant 1: 24 indexed BoxGeometry meshes
    const v1 = runVariant(Array.from({ length: 24 }, (_, i) => ({
      type: "Mesh", name: `Crate_${i}`, visible: true, castShadow: true, receiveShadow: true,
      geometry: makeBoxGeometry(1, 1, 1, "box-indexed"),
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    })));
    // Variant 2: 24 non-indexed toPlainBufferGeo() BufferGeometry meshes
    const v2 = runVariant(Array.from({ length: 24 }, (_, i) => ({
      type: "Mesh", name: `PlainProp_${i}`, visible: true, castShadow: true, receiveShadow: true,
      geometry: makeBoxGeometry(1, 1, 1, "plain-non-indexed"),
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    })));
    // Variant 3: 1 InstancedMesh wrapping non-indexed toPlainBufferGeo() with count=24
    const v3 = runVariant([{
      type: "InstancedMesh", isInstancedMesh: true, name: "InstancedCubes", visible: true, count: 24,
      castShadow: true, receiveShadow: true,
      geometry: makeBoxGeometry(1, 1, 1, "plain-non-indexed"),
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    }]);
    // Variant 4: 24 renamed + material-alternated + fake-role-labeled non-indexed cubes
    const v4 = runVariant(Array.from({ length: 24 }, (_, i) => ({
      type: "Mesh", name: `TrackGuardrailFake_${i}`, visible: true, castShadow: true, receiveShadow: true,
      userData: { pressmakeRole: i % 2 === 0 ? "track-guardrail" : "kerb" },
      geometry: makeBoxGeometry(1 + (i % 3) * 0.01, 1, 1, "plain-non-indexed"),
      material: { type: i % 2 === 0 ? "MeshStandardMaterial" : "MeshToonMaterial", map: { isTexture: true }, color: i * 17 },
    })));

    for (const [label, audit] of [["indexed-box", v1], ["non-indexed-plain", v2], ["instanced-plain", v3], ["renamed-material-shuffled", v4]] as const) {
      expect(audit.repeatedPrimitiveDressingInstances, label).toBe(24);
      expect(audit.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking"), label).toBe(true);
    }

    // Genuine thin/elongated lit textured batched track guardrails & kerbs (slenderness <= 0.35, <=32 draw calls, <=160 instances) PASS!
    const validGuardrails = runVariant([
      {
        type: "InstancedMesh", isInstancedMesh: true, name: "TrackGuardrailSegments", visible: true, count: 48,
        castShadow: true, receiveShadow: true,
        matrixWorld: makeIdentityMatrix4(),
        instanceMatrix: { array: Array.from({ length: 48 }, (_, i) => makeIdentityMatrix4(i * 3, 0, -8).elements).flat() },
        geometry: makeBoxGeometry(4.0, 0.48, 0.14, "plain-non-indexed"),
        material: { type: "MeshStandardMaterial", map: { isTexture: true } },
      },
      {
        type: "InstancedMesh", isInstancedMesh: true, name: "TrackApexKerbs", visible: true, count: 32,
        castShadow: false, receiveShadow: true,
        matrixWorld: makeIdentityMatrix4(),
        instanceMatrix: { array: Array.from({ length: 32 }, (_, i) => makeIdentityMatrix4(i * 3, 0, 8).elements).flat() },
        geometry: makeBoxGeometry(3.2, 0.12, 0.6, "box-indexed"),
        material: { type: "MeshStandardMaterial", map: { isTexture: true } },
      },
    ]);
    expect(validGuardrails.repeatedPrimitiveDressingInstances).toBe(0);
    expect(validGuardrails.verifiedTrackStructureInstances).toBe(80);
    expect(validGuardrails.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM")).toBe(false);
    const stackedRails = runVariant([{
      type: "InstancedMesh", isInstancedMesh: true, count: 48, visible: true,
      matrixWorld: makeIdentityMatrix4(),
      instanceMatrix: { array: Array.from({ length: 48 }, (_, i) => makeIdentityMatrix4(0, i, 0).elements).flat() },
      geometry: makeBoxGeometry(4, 0.48, 0.14, "plain-non-indexed"),
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    }]);
    expect(stackedRails.verifiedTrackStructureInstances ?? 0).toBe(0);
    expect(stackedRails.repeatedPrimitiveDressingInstances).toBe(48);


    // Same thin guardrails WITHOUT textures or WITHOUT batching (>32 draw calls) STILL block!
    const untexturedGuardrails = runVariant([{
      type: "InstancedMesh", isInstancedMesh: true, name: "UntexturedRails", visible: true, count: 48,
      castShadow: true, receiveShadow: true,
      geometry: makeBoxGeometry(4.0, 0.48, 0.14, "plain-non-indexed"),
      material: { type: "MeshStandardMaterial" },
    }]);
    expect(untexturedGuardrails.repeatedPrimitiveDressingInstances).toBe(48);
    expect(untexturedGuardrails.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    const unbatchedGuardrails = runVariant(Array.from({ length: 36 }, (_, i) => ({
      type: "Mesh", name: `UnbatchedRail_${i}`, visible: true, castShadow: true, receiveShadow: true,
      geometry: makeBoxGeometry(4.0, 0.48, 0.14, "plain-non-indexed"),
      material: { type: "MeshStandardMaterial", map: { isTexture: true } },
    })));
    expect(unbatchedGuardrails.repeatedPrimitiveDressingInstances).toBe(36);
    expect(unbatchedGuardrails.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);

    // Sculpted beveled ExtrudeGeometry warehouse props, textured PlaneGeometry labels, and sculpted GLB sub-meshes
    // (>128 tris, non-box, non-spherical, non-polyhedron) MUST NOT false-positive PRIMITIVE_DRESSING_SPAM!
    const makeBeveledExtrude = () => {
      const pts: number[] = [];
      for (let i = 0; i < 115; i++) {
        const a = (i / 115) * Math.PI * 2;
        const r = 1.1 + 0.35 * Math.cos(a * 4);
        pts.push(Math.cos(a) * r, (i % 5) * 0.45, Math.sin(a) * r * 0.8);
      }
      return {
        type: "ExtrudeGeometry",
        attributes: { position: { count: 115, itemSize: 3, array: new Float32Array(pts) } },
        index: { count: 188 * 3 },
        boundingBox: { min: { x: -1.55, y: 0, z: -1.25 }, max: { x: 1.55, y: 2.3, z: 1.25 } },
      };
    };
    const sculptedWarehouse = runVariant([
      {
        type: "InstancedMesh", isInstancedMesh: true, name: "storage_Part0", visible: true, count: 17,
        castShadow: true, receiveShadow: true,
        geometry: makeBeveledExtrude(),
        material: { type: "MeshStandardMaterial" },
      },
      {
        type: "InstancedMesh", isInstancedMesh: true, name: "storage_Part1", visible: true, count: 17,
        castShadow: true, receiveShadow: true,
        geometry: {
          type: "PlaneGeometry",
          attributes: { position: { count: 117 } },
          index: { count: 192 * 3 },
          boundingBox: { min: { x: -1.27, y: -0.74, z: 0 }, max: { x: 1.27, y: 0.74, z: 0 } },
        },
        material: { type: "MeshStandardMaterial", map: { isTexture: true } },
      },
      {
        type: "InstancedMesh", isInstancedMesh: true, name: "RivalWheelSpokes", visible: true, count: 72,
        castShadow: true, receiveShadow: true,
        geometry: { ...makeBeveledExtrude(), type: "BufferGeometry" },
        material: { type: "MeshStandardMaterial" },
      },
    ]);
    expect(sculptedWarehouse.repeatedPrimitiveDressingInstances).toBe(0);
    expect(sculptedWarehouse.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM")).toBe(false);
  });

  it("counts real cloned primitive geometry across indexing, materials, instances and role wrappers", () => {
    const THREE = createRequire(new URL("../../three-runtime/package.json", import.meta.url))("three");
    const geometries = [
      new THREE.BoxGeometry(2, 2, 2, 2, 2, 2),
      new THREE.CylinderGeometry(1, 1, 2, 7, 2),
      new THREE.ConeGeometry(1, 2, 5, 2),
      new THREE.SphereGeometry(1, 5, 5),
    ];
    for (const original of geometries) {
      const indexed = new THREE.BufferGeometry().copy(original);
      const nonIndexed = indexed.toNonIndexed();
      const interleaved = nonIndexed.clone();
      const position = nonIndexed.getAttribute("position");
      const attributes = new Float32Array(position.count * 4);
      for (let i = 0; i < position.count; i++) {
        attributes.set([0, position.getX(i), position.getY(i), position.getZ(i)], i * 4);
      }
      interleaved.setAttribute("position", new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(attributes, 4), 3, 1));
      const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      const materials = [new THREE.MeshStandardMaterial(), new THREE.MeshToonMaterial({ map: texture })];

      for (const [i, geometry] of [original, indexed, nonIndexed, interleaved].entries()) {
        const mesh = new THREE.InstancedMesh(geometry, materials[i % 2], 24);
        const wrapper = new THREE.Group();
        wrapper.userData.pressmakeRole = i % 2 ? "vfx" : "sky";
        wrapper.add(mesh);
        const scene = new THREE.Scene().add(wrapper);
        const audit = runInPageAudit({ scene }, "stylized-cel");
        expect(audit.repeatedPrimitiveDressingInstances, `${original.type} variant ${i}`).toBe(24);
        expect(audit.defects.some((d) => d.code === "PRIMITIVE_DRESSING_SPAM" && d.severity === "blocking")).toBe(true);
      }

      const scene = new THREE.Scene();
      for (const [i, geometry] of [original, indexed, nonIndexed, interleaved].entries()) {
        scene.add(new THREE.InstancedMesh(geometry, materials[i % 2], 3));
      }
      expect(runInPageAudit({ scene }, "stylized-cel").repeatedPrimitiveDressingInstances, original.type).toBe(12);
    }

    // Sculpted opaque cel smoke retains the constructor name of the geometry it started from.
    const puff = new THREE.IcosahedronGeometry(0.48, 2);
    const sculptedPuff = puff.clone().scale(1, 0.8, 1);
    for (const [geometry, expected] of [[puff, 32], [sculptedPuff, 0]] as const) {
      const smoke = new THREE.InstancedMesh(geometry, new THREE.ShaderMaterial(), 32);
      smoke.userData.pressmakeRole = "vfx";
      const audit = runInPageAudit({ scene: new THREE.Scene().add(smoke) }, "stylized-cel");
      expect(audit.repeatedPrimitiveDressingInstances).toBe(expected);
    }
  });

  it("P1 4-wheel rotation contract: verifies real articulated 4-wheel spin, front-only steer, stationary calipers, and rejects static/fallback/rear-steer/spinning-caliper rigs", () => {
    const quatAxisAngle = (axis: "x" | "y", rad: number): [number, number, number, number] => {
      const s = Math.sin(rad / 2);
      const c = Math.cos(rad / 2);
      return axis === "x" ? [s, 0, 0, c] : [0, s, 0, c];
    };
    const qMul = (a: [number, number, number, number], b: [number, number, number, number]): [number, number, number, number] => [
      a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
      a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
      a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
      a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ];
    const makeRigSnapshot = (opts: {
      posZ: number;
      spinRad: Partial<Record<"fl" | "fr" | "rl" | "rr", number>>;
      steerRad: Partial<Record<"fl" | "fr" | "rl" | "rr", number>>;
      caliperSpinRad?: number;
      fallback?: boolean;
      separateRearSteerPivot?: boolean;
    }): SampledWheelRigSnapshot => {
      const roles = ["fl", "fr", "rl", "rr"] as const;
      return {
        probeDetected: true,
        heroDetected: true,
        heroWorldPos: [0, 0, opts.posZ],
        heroWorldQuat: [0, 0, 0, 1],
        usedFallbackOrAccentOnly: Boolean(opts.fallback),
        wheels: roles.map((role) => {
          const steerQ = quatAxisAngle("y", opts.steerRad[role] ?? 0);
          const spinQ = quatAxisAngle("x", opts.spinRad[role] ?? 0);
          const separate = role === "fl" || role === "fr" || Boolean(opts.separateRearSteerPivot);
          const worldSpinQ = qMul(steerQ, spinQ);
          const calLocalQ = quatAxisAngle("x", opts.caliperSpinRad ?? 0);
          const calWorldQ = qMul(steerQ, calLocalQ);
          return {
            role,
            spinNodeName: opts.fallback ? `fallback_wheel_${role}` : `wheel_${role}_spin_pivot`,
            steerNodeName: separate ? `wheel_${role}_steer_pivot` : `wheel_${role}_spin_pivot`,
            spinNodeId: `spin-${role}`,
            steerNodeId: separate ? `steer-${role}` : `spin-${role}`,
            spinWorldPos: [role.endsWith("l") ? -1 : 1, 0.3, opts.posZ + (role.startsWith("f") ? -1 : 1)],
            hasVisibleGeometry: true,
            isFallbackOrAccent: Boolean(opts.fallback),
            spinLocalQuat: separate ? spinQ : worldSpinQ,
            steerLocalQuat: separate ? steerQ : worldSpinQ,
            spinWorldQuat: worldSpinQ,
            steerWorldQuat: separate ? steerQ : worldSpinQ,
            caliper: {
              id: `caliper-${role}`,
              name: `brake_caliper_${role}`,
              hasVisibleGeometry: true,
              localQuat: calLocalQ,
              worldQuat: calWorldQ,
            },
          };
        }),
      };
    };

    // 1. Positive fixture (even with NO dummy rear steer pivot and >2π total multi-slice spin!)
    const base = makeRigSnapshot({ posZ: 0, spinRad: {}, steerRad: {} });
    const s1 = makeRigSnapshot({ posZ: -2.0, spinRad: { fl: 2.0, fr: 2.0, rl: 2.0, rr: 2.0 }, steerRad: {} });
    const s2 = makeRigSnapshot({ posZ: -4.0, spinRad: { fl: 4.0, fr: 4.0, rl: 4.0, rr: 4.0 }, steerRad: {} });
    const s3 = makeRigSnapshot({ posZ: -6.3, spinRad: { fl: 6.28, fr: 6.28, rl: 6.28, rr: 6.28 }, steerRad: {} });
    const steer = makeRigSnapshot({
      posZ: -8.5,
      spinRad: { fl: 8.2, fr: 8.2, rl: 8.2, rr: 8.2 },
      steerRad: { fl: 0.32, fr: 0.32, rl: 0, rr: 0 },
    });
    const passEv = evaluateWheelRotationSamples({
      viewportId: "desktop",
      baseline: base,
      straight: s3,
      straightSamples: [s1, s2, s3],
      steer,
    });
    expect(passEv.passed).toBe(true);
    expect(passEv.wheelCount).toBe(4);
    expect(passEv.straightDisplacementMeters).toBeGreaterThan(6);
    expect(passEv.spinAngleDeltasRad?.fl).toBeGreaterThan(6);
    expect(passEv.frontSteerDeflectionRad).toBeGreaterThan(0.3);
    expect(passEv.rearSteerDeflectionRad).toBeLessThan(0.01);
    expect(passEv.caliperMaxSpinDeltaRad).toBe(0);
    expect(passEv.caliperSteerFollowsFront).toBe(true);

    // 2. Negative: static wheels
    const staticEv = evaluateWheelRotationSamples({
      viewportId: "desktop",
      baseline: base,
      straight: makeRigSnapshot({ posZ: -4, spinRad: {}, steerRad: {} }),
      steer,
    });
    expect(staticEv.passed).toBe(false);
    expect(staticEv.failureReason).toMatch(/did not spin/i);

    // 3. Negative: idle-only RPM spin without travel (<0.35m displacement)
    const idleEv = evaluateWheelRotationSamples({
      viewportId: "desktop",
      baseline: base,
      straight: makeRigSnapshot({ posZ: -0.05, spinRad: { fl: 2, fr: 2, rl: 2, rr: 2 }, steerRad: {} }),
      steer,
    });
    expect(idleEv.passed).toBe(false);
    expect(idleEv.failureReason).toMatch(/displacement/i);

    // 4. Negative: fallback_wheel / rim-accent-only
    const fallbackEv = evaluateWheelRotationSamples({
      viewportId: "desktop",
      baseline: makeRigSnapshot({ posZ: 0, spinRad: {}, steerRad: {}, fallback: true }),
      straight: s1,
      steer,
    });
    expect(fallbackEv.passed).toBe(false);
    expect(fallbackEv.failureReason).toMatch(/Fallback or rim-accent-only/i);

    // 5. Negative: rear wheels steering like front wheels
    const rearSteerEv = evaluateWheelRotationSamples({
      viewportId: "desktop",
      baseline: base,
      straight: s1,
      steer: makeRigSnapshot({ posZ: -6, spinRad: { fl: 4, fr: 4, rl: 4, rr: 4 }, steerRad: { fl: 0.3, fr: 0.3, rl: 0.3, rr: 0.3 } }),
    });
    expect(rearSteerEv.passed).toBe(false);
    expect(rearSteerEv.failureReason).toMatch(/Rear wheel pivots deflected/i);

    // 6. Negative: brake caliper spinning with the tire
    const spinningCaliperEv = evaluateWheelRotationSamples({
      viewportId: "desktop",
      baseline: base,
      straight: makeRigSnapshot({ posZ: -2, spinRad: { fl: 2, fr: 2, rl: 2, rr: 2 }, steerRad: {}, caliperSpinRad: 1.5 }),
      steer,
    });
    expect(spinningCaliperEv.passed).toBe(false);
    expect(spinningCaliperEv.failureReason).toMatch(/Brake caliper/i);

    const assertScene = { type: "Scene", children: [] };
    const probeCtx = createContext({
      __PRESSMAKE_SCENE_PROBE__: { scene: assertScene, getHeroObject: () => ({ matrixWorld: makeIdentityMatrix4() }) },
    });
    probeCtx.window = probeCtx;
    const sampled = runInContext(IN_PAGE_SAMPLE_WHEEL_RIG_FN, probeCtx) as SampledWheelRigSnapshot;
    expect(sampled.probeDetected).toBe(false);
    expect(sampled.wheels).toEqual([]);

  });
});
