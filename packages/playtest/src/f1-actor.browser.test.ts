import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import { PLAYTEST_SUITE_VERSION, type BuiltArtifact, type PlaytestProfile, type ProjectMeta, type RunLimits, type ValidationReport } from "@pressmake/protocol";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { PlaywrightPlaytestRunner } from "./runner.js";

interface CoreTestModule {
  processActorGlbInWorkspace: (opts: Record<string, unknown>) => Promise<{
    outputPath: string;
    contractPath: string;
    processingRoute: string;
    readyForAnimation: boolean;
    metrics: { binPreserved: boolean; dracoCoverage: { fullCoverage: boolean } };
    contract: Record<string, unknown>;
  }>;
}

interface VehicleFixturesModule {
  buildRealisticF1ArticulatedGlb: (opts?: Record<string, unknown>) => Promise<Buffer>;
  buildSingleMeshDiscreteWheelVehicleGlb: (opts?: Record<string, unknown>) => Promise<Buffer>;
  buildFusedWeldedVehicleGlb: (opts?: Record<string, unknown>) => Promise<Buffer>;
  buildWheellessChassisGlb: (opts?: Record<string, unknown>) => Promise<Buffer>;
}

interface StudioHostTestModule {
  initStudioProject: (params: {
    targetDir: string;
    name: string;
    engineId?: string;
    skeletonId?: string;
    initialPrompt?: string;
    playtestSuiteVersion: string;
  }) => Promise<{ project: ProjectMeta; workspaceDir: string; canonicalWorkspaceDir: string }>;
}

interface ThreeEngineTestModule {
  Three3DEngineAdapter: new () => {
    validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport>;
    build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact>;
  };
}

const DEFAULT_LIMITS: RunLimits = { timeoutMs: 60_000, maxOutputBytes: 32 * 1024 * 1024 };

async function loadCoreModule(): Promise<CoreTestModule> {
  return (await import(new URL("../../core/dist/index.js", import.meta.url).href)) as CoreTestModule;
}
async function loadVehicleFixtures(): Promise<VehicleFixturesModule> {
  return (await import(new URL("../../core/dist/vehicle-glb.fixture.js", import.meta.url).href)) as VehicleFixturesModule;
}
async function loadStudioHostModule(): Promise<StudioHostTestModule> {
  return (await import(new URL("../../studio-host/dist/index.js", import.meta.url).href)) as StudioHostTestModule;
}
async function loadThreeEngineModule(): Promise<ThreeEngineTestModule> {
  return (await import(new URL("../../engines/three-3d/dist/index.js", import.meta.url).href)) as ThreeEngineTestModule;
}

const F1_BROWSER_HARNESS_MAIN_TS = /* ts */ `
import * as THREE from "three";
import { loadActorWithContract, type RuntimeActorContract } from "@pressmake/three-runtime/actor-loader";
import {
  createVehicleWheelRigController,
  getRegisteredVehicleWheelRigs,
  type VehicleWheelRigController,
} from "@pressmake/three-runtime/capabilities/action-driving";

interface SampledWheelTransform {
  slot: string;
  isFront: boolean;
  steerLocalY: number;
  spinLocalX: number;
  steerWorldForwardZ: number;
  steerWorldForwardX: number;
  spinWorldUpY: number;
  spinWorldUpZ: number;
  hasCaliper: boolean;
  caliperLocalX: number;
  caliperWorldUpY: number;
  caliperWorldForwardX: number;
}

const canvas = document.createElement("canvas");
canvas.width = 640;
canvas.height = 400;
canvas.style.width = "640px";
canvas.style.height = "400px";
document.body.style.margin = "0";
document.body.style.background = "#0b1220";
document.body.appendChild(canvas);

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  preserveDrawingBuffer: true,
});
renderer.setSize(640, 400, false);
renderer.setClearColor(0x132033, 1);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, 640 / 400, 0.1, 100);
camera.position.set(3.2, 1.55, -3.4);
camera.lookAt(0, 0.55, 0);

const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.5);
const key = new THREE.DirectionalLight(0xfff5e6, 2.4);
key.position.set(5, 8, -4);
const rim = new THREE.DirectionalLight(0x60a5fa, 1.2);
rim.position.set(-4, 4, 5);
scene.add(hemi, key, rim);

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(18, 18),
  new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.78, metalness: 0.1 }),
);
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

let activeActor: ReturnType<typeof loadActorWithContract> | null = null;
let activeController: VehicleWheelRigController | null = null;

function disposeActive(): void {
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
  if (activeActor) {
    scene.remove(activeActor.container);
    activeActor.dispose();
    activeActor = null;
  }
}

function renderAndReadStats(): {
  distinctColorBins: number;
  channelSpread: number;
  pixelDigest: number;
} {
  renderer.render(scene, camera);
  const gl = renderer.getContext();
  const w = canvas.width;
  const h = canvas.height;
  const pixels = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  const bins = new Set<number>();
  let minC = 255;
  let maxC = 0;
  let digest = 2166136261 >>> 0;
  for (let i = 0; i < pixels.length; i += 16) {
    const r = pixels[i]!;
    const g = pixels[i + 1]!;
    const b = pixels[i + 2]!;
    bins.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    if (r < minC) minC = r;
    if (g < minC) minC = g;
    if (b < minC) minC = b;
    if (r > maxC) maxC = r;
    if (g > maxC) maxC = g;
    if (b > maxC) maxC = b;
    digest = Math.imul(digest ^ r ^ (g << 8) ^ (b << 16), 16777619) >>> 0;
  }
  return {
    distinctColorBins: bins.size,
    channelSpread: maxC - minC,
    pixelDigest: digest,
  };
}

function sampleWorldWheelTransforms(): SampledWheelTransform[] {
  const rigs = getRegisteredVehicleWheelRigs();
  const rig = rigs[rigs.length - 1];
  if (!rig) return [];
  scene.updateMatrixWorld(true);
  const q = new THREE.Quaternion();
  const fwd = new THREE.Vector3();
  const up = new THREE.Vector3();
  return rig.wheels.map((w) => {
    w.steerPivot.getWorldQuaternion(q);
    fwd.set(0, 0, -1).applyQuaternion(q);
    const steerWorldForwardX = fwd.x;
    const steerWorldForwardZ = fwd.z;

    w.spinPivot.getWorldQuaternion(q);
    up.set(0, 1, 0).applyQuaternion(q);
    const spinWorldUpY = up.y;
    const spinWorldUpZ = up.z;

    let caliperWorldUpY = 1;
    let caliperWorldForwardX = 0;
    if (w.caliperGroup) {
      w.caliperGroup.getWorldQuaternion(q);
      up.set(0, 1, 0).applyQuaternion(q);
      fwd.set(0, 0, -1).applyQuaternion(q);
      caliperWorldUpY = up.y;
      caliperWorldForwardX = fwd.x;
    }
    return {
      slot: w.slot,
      isFront: w.isFront,
      steerLocalY: w.steerPivot.rotation.y,
      spinLocalX: w.spinPivot.rotation.x,
      steerWorldForwardZ,
      steerWorldForwardX,
      spinWorldUpY,
      spinWorldUpZ,
      hasCaliper: w.caliperGroup !== null,
      caliperLocalX: w.caliperGroup ? w.caliperGroup.rotation.x : 0,
      caliperWorldUpY,
      caliperWorldForwardX,
    };
  });
}

(window as unknown as Record<string, unknown>).__F1_HARNESS__ = {
  async loadScenario(opts: {
    glbUrl: string;
    contractUrl: string;
    wheelMode?: "auto" | "glb-only" | "pbr-replacement";
    attachStationaryCalipers?: boolean;
  }) {
    disposeActive();
    activeActor = loadActorWithContract({
      glbUrl: opts.glbUrl,
      contractUrl: opts.contractUrl,
      draco: true,
      meshopt: true,
    });
    scene.add(activeActor.container);
    const loaded = await activeActor.ready;
    const contract = loaded.contract as RuntimeActorContract | null;
    activeController = createVehicleWheelRigController({
      modelRoot: loaded.root,
      contract,
      wheelMode: opts.wheelMode ?? "auto",
      attachStationaryCalipers: opts.attachStationaryCalipers ?? true,
    });
    const frame = renderAndReadStats();
    return {
      status: loaded.status,
      contractReadyForAnimation: contract?.readyForAnimation ?? null,
      contractRigStatus: contract?.rigStatus ?? null,
      contractWheelCount: contract?.wheelNodes?.length ?? 0,
      wheelMode: activeController.mode,
      articulated: activeController.articulated,
      registryCount: getRegisteredVehicleWheelRigs().length,
      globalRegistryCount: ((window as unknown as { __PRESSMAKE_VEHICLE_WHEEL_RIGS__?: unknown[] }).__PRESSMAKE_VEHICLE_WHEEL_RIGS__ ?? []).length,
      wheels: sampleWorldWheelTransforms(),
      frame,
    };
  },
  step(input: { deltaDistance?: number; steerAngle?: number }) {
    if (!activeController) throw new Error("No active wheel controller");
    const snap = activeController.step(input);
    const frame = renderAndReadStats();
    return { snap, wheels: sampleWorldWheelTransforms(), frame };
  },
  reset() {
    if (!activeController) throw new Error("No active wheel controller");
    const snap = activeController.reset();
    const frame = renderAndReadStats();
    return { snap, wheels: sampleWorldWheelTransforms(), frame };
  },
  dispose() {
    disposeActive();
    return { registryCount: getRegisteredVehicleWheelRigs().length };
  },
};
`;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".webp": "image/webp",
};

async function startStaticDirServer(rootDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      const reqPath = (req.url ?? "/").split("?")[0]!;
      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const abs = path.resolve(rootDir, rel);
      if (!abs.startsWith(rootDir)) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      const bytes = await readFile(abs);
      const ext = path.extname(abs).toLowerCase();
      res.statusCode = 200;
      res.setHeader("Content-Type", MIME_BY_EXT[ext] ?? "application/octet-stream");
      res.end(bytes);
    } catch {
      res.statusCode = 404;
      res.end("Not Found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind static test server");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("Lane C Browser Verification — Offline Draco F1 Fidelity & Real 4-Wheel Articulation", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("decodes Draco JSON-TRS and separated 4-wheel F1 GLBs offline in real Chromium, verifies steer/spin/caliper transforms, PBR replacement wheels, and legacy fused downgrade", async () => {
    const core = await loadCoreModule();
    const fixtures = await loadVehicleFixtures();
    const studioHost = await loadStudioHostModule();
    const threeEngine = await loadThreeEngineModule();

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-f1-browser-"));
    tempDirs.push(root);

    const { canonicalWorkspaceDir } = await studioHost.initStudioProject({
      targetDir: path.join(root, "project"),
      name: "F1 Browser Wheel Audit",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "Formula 1 race car zero-Blender Draco wheel verification",
      playtestSuiteVersion: "lane-c-browser-v1",
    });

    await mkdir(path.join(canonicalWorkspaceDir, "art-source"), { recursive: true });
    await mkdir(path.join(canonicalWorkspaceDir, "assets/models"), { recursive: true });

    // 1. JSON-TRS normalized Draco F1 hero model (shifted/off-height -> BIN preserved)
    const rawTrsF1 = await fixtures.buildRealisticF1ArticulatedGlb({
      targetTriangles: 14_000,
      textureSize: 1024,
      textureFormat: "webp",
      includeTextures: true,
      draco: true,
      scale: 1.5,
      offset: [0.4, -0.25, 0.3],
    });
    await writeFile(path.join(canonicalWorkspaceDir, "art-source/f1_trs_raw.glb"), rawTrsF1);
    const trsRes = await core.processActorGlbInWorkspace({
      workspaceDir: canonicalWorkspaceDir,
      inputRelPath: "art-source/f1_trs_raw.glb",
      outputRelPath: "assets/models/f1-trs.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(trsRes.processingRoute).toBe("json-root-trs");
    expect(trsRes.metrics.binPreserved).toBe(true);
    expect(trsRes.metrics.dracoCoverage.fullCoverage).toBe(true);
    expect(trsRes.readyForAnimation).toBe(true);

    // 2. Single-mesh discrete 4-wheel F1 -> auto-separated zero-Blender into Wheel_FL/FR/RL/RR + Draco
    const rawDiscreteF1 = await fixtures.buildSingleMeshDiscreteWheelVehicleGlb({
      draco: true,
      includeTextures: true,
      includeTangent: true,
      includeVertexColor: true,
    });
    await writeFile(path.join(canonicalWorkspaceDir, "art-source/f1_discrete_raw.glb"), rawDiscreteF1);
    const sepRes = await core.processActorGlbInWorkspace({
      workspaceDir: canonicalWorkspaceDir,
      inputRelPath: "art-source/f1_discrete_raw.glb",
      outputRelPath: "assets/models/f1-separated.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(sepRes.readyForAnimation).toBe(true);
    expect(sepRes.metrics.dracoCoverage.fullCoverage).toBe(true);

    // 3. Clean wheel-less chassis + wheelFit for PBR replacement wheel verification
    const rawChassis = await fixtures.buildWheellessChassisGlb({ draco: true });
    await writeFile(path.join(canonicalWorkspaceDir, "art-source/f1_chassis_raw.glb"), rawChassis);
    const chassisRes = await core.processActorGlbInWorkspace({
      workspaceDir: canonicalWorkspaceDir,
      inputRelPath: "art-source/f1_chassis_raw.glb",
      outputRelPath: "assets/models/f1-chassis.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(chassisRes.readyForAnimation).toBe(false);

    // 4. Welded single-mesh F1 with deliberately buggy legacy sidecar (readyForAnimation: true)
    const rawFused = await fixtures.buildFusedWeldedVehicleGlb({ draco: true });
    await writeFile(path.join(canonicalWorkspaceDir, "art-source/f1_fused_raw.glb"), rawFused);
    const fusedRes = await core.processActorGlbInWorkspace({
      workspaceDir: canonicalWorkspaceDir,
      inputRelPath: "art-source/f1_fused_raw.glb",
      outputRelPath: "assets/models/f1-legacy-fused.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    const buggyLegacySidecar = {
      ...fusedRes.contract,
      readyForAnimation: true,
      rigStatus: "articulated-wheels",
      wheelNodes: ["Stale_Wheel_FL", "Stale_Wheel_FR", "Stale_Wheel_RL", "Stale_Wheel_RR"],
    };
    await writeFile(
      path.join(canonicalWorkspaceDir, "assets/models/f1-legacy-fused.actor.json"),
      JSON.stringify(buggyLegacySidecar, null, 2),
      "utf8",
    );

    await writeFile(path.join(canonicalWorkspaceDir, "src/main.ts"), F1_BROWSER_HARNESS_MAIN_TS, "utf8");

    const adapter = new threeEngine.Three3DEngineAdapter();
    const validation = await adapter.validate(canonicalWorkspaceDir, DEFAULT_LIMITS);
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);

    const distDir = path.join(root, "dist");
    await adapter.build(canonicalWorkspaceDir, distDir, DEFAULT_LIMITS);

    const server = await startStaticDirServer(distDir);
    const resolvedBrowser = await resolveChromiumBinary();
    const browser = await chromium.launch({
      ...(resolvedBrowser.executablePath ? { executablePath: resolvedBrowser.executablePath } : {}),
      headless: true,
      args: chromiumRenderingArgs(true),
    });

    try {
      const context = await browser.newContext({ viewport: { width: 640, height: 400 } });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      const blockedExternalRequests: string[] = [];

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      await page.route("**/*", (route) => {
        const url = route.request().url();
        if (url.startsWith(server.url) || url.startsWith("data:") || url.startsWith("blob:")) {
          return route.continue();
        }
        blockedExternalRequests.push(url);
        return route.abort();
      });

      await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForFunction(() => Boolean((window as unknown as { __F1_HARNESS__?: unknown }).__F1_HARNESS__), {
        timeout: 15_000,
      });

      // Scenario 1: Offline Draco decode + JSON-TRS articulated F1 renders cleanly
      const trsLoaded = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { loadScenario: (o: unknown) => Promise<any> } }).__F1_HARNESS__.loadScenario({
          glbUrl: "./assets/models/f1-trs.glb",
          contractUrl: "./assets/models/f1-trs.actor.json",
          wheelMode: "auto",
          attachStationaryCalipers: true,
        }),
      );
      expect(trsLoaded.status).toBe("loaded");
      expect(trsLoaded.wheelMode).toBe("glb-wheels");
      expect(trsLoaded.articulated).toBe(true);
      expect(trsLoaded.registryCount).toBe(1);
      expect(trsLoaded.globalRegistryCount).toBe(1);
      expect(trsLoaded.frame.distinctColorBins).toBeGreaterThan(8);
      expect(trsLoaded.frame.channelSpread).toBeGreaterThan(25);

      // Scenario 2: Zero-Blender separated 4-wheel F1 real world transforms across straight -> turn -> reverse -> reset
      const sepLoaded = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { loadScenario: (o: unknown) => Promise<any> } }).__F1_HARNESS__.loadScenario({
          glbUrl: "./assets/models/f1-separated.glb",
          contractUrl: "./assets/models/f1-separated.actor.json",
          wheelMode: "auto",
          attachStationaryCalipers: true,
        }),
      );
      expect(sepLoaded.status).toBe("loaded");
      expect(sepLoaded.wheelMode).toBe("glb-wheels");
      expect(sepLoaded.articulated).toBe(true);
      expect(sepLoaded.wheels).toHaveLength(4);

      const straight = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { step: (i: unknown) => any } }).__F1_HARNESS__.step({
          deltaDistance: 1.6,
          steerAngle: 0,
        }),
      );
      for (const w of straight.wheels) {
        expect(Math.abs(w.spinLocalX)).toBeGreaterThan(2.0);
        expect(Math.abs(w.steerLocalY)).toBeLessThan(1e-4);
        expect(w.hasCaliper).toBe(true);
        expect(w.caliperLocalX).toBe(0);
        expect(w.caliperWorldUpY).toBeCloseTo(1, 3);
      }

      const turned = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { step: (i: unknown) => any } }).__F1_HARNESS__.step({
          deltaDistance: 0.7,
          steerAngle: 0.38,
        }),
      );
      for (const w of turned.wheels) {
        if (w.isFront) {
          expect(w.steerLocalY).toBeCloseTo(0.38, 3);
          expect(Math.abs(w.steerWorldForwardX)).toBeGreaterThan(0.32);
          // Front stationary caliper steers with front hub (world forward X shifts) while staying upright (not spinning!)
          expect(Math.abs(w.caliperWorldForwardX)).toBeGreaterThan(0.32);
          expect(w.caliperWorldUpY).toBeCloseTo(1, 3);
        } else {
          expect(Math.abs(w.steerLocalY)).toBeLessThan(1e-4);
          expect(Math.abs(w.steerWorldForwardX)).toBeLessThan(1e-3);
          expect(w.caliperWorldUpY).toBeCloseTo(1, 3);
        }
        expect(w.caliperLocalX).toBe(0);
      }

      const reversed = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { step: (i: unknown) => any } }).__F1_HARNESS__.step({
          deltaDistance: -1.2,
          steerAngle: -0.25,
        }),
      );
      for (let i = 0; i < 4; i++) {
        // Reversing moves negative spinLocalX back toward positive (less negative)
        expect(reversed.wheels[i].spinLocalX).toBeGreaterThan(turned.wheels[i].spinLocalX);
        if (reversed.wheels[i].isFront) {
          expect(reversed.wheels[i].steerLocalY).toBeCloseTo(-0.25, 3);
        } else {
          expect(Math.abs(reversed.wheels[i].steerLocalY)).toBeLessThan(1e-4);
        }
      }

      const resetRes = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { reset: () => any } }).__F1_HARNESS__.reset(),
      );
      for (const w of resetRes.wheels) {
        expect(Math.abs(w.steerLocalY)).toBeLessThan(1e-5);
        expect(Math.abs(w.spinLocalX)).toBeLessThan(1e-5);
        expect(w.caliperWorldUpY).toBeCloseTo(1, 3);
      }

      // Scenario 3: Clean wheel-less chassis + high-detail rounded-shoulder PBR replacement wheels
      const pbrLoaded = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { loadScenario: (o: unknown) => Promise<any> } }).__F1_HARNESS__.loadScenario({
          glbUrl: "./assets/models/f1-chassis.glb",
          contractUrl: "./assets/models/f1-chassis.actor.json",
          wheelMode: "pbr-replacement",
          attachStationaryCalipers: true,
        }),
      );
      expect(pbrLoaded.status).toBe("loaded");
      expect(pbrLoaded.wheelMode).toBe("pbr-replacement");
      expect(pbrLoaded.articulated).toBe(true);
      expect(pbrLoaded.wheels).toHaveLength(4);
      expect(pbrLoaded.frame.distinctColorBins).toBeGreaterThan(8);

      const pbrMoved = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { step: (i: unknown) => any } }).__F1_HARNESS__.step({
          deltaDistance: 0.9,
          steerAngle: 0.42,
        }),
      );
      expect(pbrMoved.frame.pixelDigest).not.toBe(pbrLoaded.frame.pixelDigest);
      for (const w of pbrMoved.wheels) {
        expect(Math.abs(w.spinLocalX)).toBeGreaterThan(1.5);
        expect(w.caliperWorldUpY).toBeCloseTo(1, 3);
        if (w.isFront) {
          expect(Math.abs(w.caliperWorldForwardX)).toBeGreaterThan(0.35);
        } else {
          expect(Math.abs(w.caliperWorldForwardX)).toBeLessThan(1e-3);
        }
      }

      // Scenario 4: Legacy buggy fused sidecar (readyForAnimation: true) degrades honestly
      const legacyLoaded = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { loadScenario: (o: unknown) => Promise<any> } }).__F1_HARNESS__.loadScenario({
          glbUrl: "./assets/models/f1-legacy-fused.glb",
          contractUrl: "./assets/models/f1-legacy-fused.actor.json",
          wheelMode: "auto",
        }),
      );
      expect(legacyLoaded.status).toBe("loaded");
      expect(legacyLoaded.contractReadyForAnimation).toBe(false);
      expect(legacyLoaded.contractRigStatus).toBe("fused-single-mesh");
      expect(legacyLoaded.contractWheelCount).toBe(0);
      expect(legacyLoaded.articulated).toBe(false);
      expect(legacyLoaded.wheelMode).toBe("unmounted");

      const disposed = await page.evaluate(() =>
        (window as unknown as { __F1_HARNESS__: { dispose: () => any } }).__F1_HARNESS__.dispose(),
      );
      expect(disposed.registryCount).toBe(0);

      expect(blockedExternalRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      await context.close();
    } finally {
      await browser.close();
      await server.close();
    }
  }, 180_000);

  it("A+C end-to-end: Lane C createVehicleWheelRigController + __PRESSMAKE_VEHICLE_WHEEL_RIGS__ passes Lane A PlaywrightPlaytestRunner 1.1.0 requiresFourWheelRotation in desktop & mobile", async () => {
    const [coreMod, fixturesMod, studioHostMod, threeEngineMod] = await Promise.all([
      loadCoreModule(),
      loadVehicleFixtures(),
      loadStudioHostModule(),
      loadThreeEngineModule(),
    ]);

    const workRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-ac-wheel-gate-"));
    tempDirs.push(workRoot);

    const projectDir = path.join(workRoot, "f1-ac-project");
    const init = await studioHostMod.initStudioProject({
      targetDir: projectDir,
      name: "F1 AC Wheel Gate",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "3D F1 racing car with articulated four-wheel rig",
      playtestSuiteVersion: PLAYTEST_SUITE_VERSION,
    });

    const modelsDir = path.join(init.workspaceDir, "assets", "models");
    await mkdir(modelsDir, { recursive: true });
    const rawArticulated = await fixturesMod.buildRealisticF1ArticulatedGlb({ includeCalipers: true });
    await writeFile(path.join(modelsDir, "f1-source.glb"), rawArticulated);
    await coreMod.processActorGlbInWorkspace({
      workspaceDir: init.workspaceDir,
      inputRelPath: "assets/models/f1-source.glb",
      outputRelPath: "assets/models/f1-hero.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.25,
      useBlender: false,
      separateDiscreteWheels: true,
    });

    const acMainTs = /* ts */ `
import * as THREE from "three";
import { loadActorWithContract, type RuntimeActorContract } from "@pressmake/three-runtime/actor-loader";
import {
  createVehicleWheelRigController,
  type VehicleWheelRigController,
} from "@pressmake/three-runtime/capabilities/action-driving";

const qs = new URLSearchParams(location.search);
const initialSeed = Number.parseInt(qs.get("seed") ?? "42", 10) || 42;
const sceneId = qs.get("scene") || "circuit";

const style = document.createElement("style");
style.textContent = \`
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #102034; }
  canvas { display: block; width: 100vw; height: 100vh; }
  #btn-start { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 140px; height: 48px; z-index: 20; background: #22d3ee; color: #04131c; border: none; border-radius: 10px; font-weight: 700; }
  #btn-hud-restart { position: fixed; top: 14px; right: 14px; min-width: 78px; height: 38px; z-index: 20; border-radius: 8px; background: #0f172a; color: #f8fafc; border: 1px solid #64748b; }
  .pm-orig-touch { position: fixed; left: 16px; right: 16px; bottom: 20px; display: flex; justify-content: space-between; pointer-events: none; z-index: 18; }
  .pm-orig-touch[hidden] { display: none !important; }
  .touch-btn { pointer-events: auto; min-width: 58px; min-height: 54px; border-radius: 12px; background: #0f172a; color: #f8fafc; border: 1px solid #38bdf8; touch-action: none; font-weight: 700; }
\`;
document.head.appendChild(style);

const canvas = document.createElement("canvas");
(document.getElementById("three-root") ?? document.body).appendChild(canvas);

const btnStart = document.createElement("button");
btnStart.id = "btn-start";
btnStart.type = "button";
btnStart.textContent = "Start";
document.body.appendChild(btnStart);

const btnRestart = document.createElement("button");
btnRestart.id = "btn-hud-restart";
btnRestart.type = "button";
btnRestart.textContent = "Restart";
btnRestart.hidden = true;
document.body.appendChild(btnRestart);

const touchBar = document.createElement("div");
touchBar.id = "touch-controls";
touchBar.className = "pm-orig-touch";
touchBar.hidden = true;
const btnSteerRight = document.createElement("button");
btnSteerRight.id = "touch-right";
btnSteerRight.type = "button";
btnSteerRight.className = "touch-btn";
btnSteerRight.dataset.pmAction = "move-right";
btnSteerRight.textContent = "RIGHT";
const btnGas = document.createElement("button");
btnGas.id = "touch-gas";
btnGas.type = "button";
btnGas.className = "touch-btn";
btnGas.dataset.pmAction = "move-forward";
btnGas.dataset.pmControl = "throttle";
btnGas.textContent = "GAS";
touchBar.append(btnSteerRight, btnGas);
document.body.appendChild(touchBar);

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setSize(window.innerWidth || 1280, window.innerHeight || 720, false);
renderer.setClearColor(0x162b44, 1);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, (window.innerWidth || 1280) / (window.innerHeight || 720), 0.1, 200);
camera.position.set(0, 3.8, 7.5);
scene.add(new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.5));
const key = new THREE.DirectionalLight(0xfff5e6, 2.2);
key.position.set(6, 10, 5);
scene.add(key);

const road = new THREE.Mesh(
  new THREE.PlaneGeometry(40, 260),
  new THREE.MeshStandardMaterial({ color: 0x2a3444, roughness: 0.78 }),
);
road.rotation.x = -Math.PI / 2;
scene.add(road);

const ambientTrackMarkers: THREE.Mesh[] = [];
const curbColors = [0xef4444, 0xf8fafc, 0xf59e0b, 0x10b981, 0x38bdf8, 0xa855f7];
for (let i = 0; i < 16; i++) {
  const matL = new THREE.MeshStandardMaterial({ color: curbColors[i % curbColors.length], roughness: 0.45 });
  const matR = new THREE.MeshStandardMaterial({ color: curbColors[(i + 2) % curbColors.length], roughness: 0.45 });
  const curbL = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.35, 3.2), matL);
  curbL.position.set(-5.8, 0.18, 4 - i * 4.5);
  const curbR = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.35, 3.2), matR);
  curbR.position.set(5.8, 0.18, 4 - i * 4.5);
  scene.add(curbL, curbR);
  const banner = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 1.4, 0.3),
    new THREE.MeshStandardMaterial({ color: curbColors[(i + 3) % curbColors.length], emissive: curbColors[(i + 1) % curbColors.length], emissiveIntensity: 0.25 }),
  );
  banner.position.set((i % 2 === 0 ? -1 : 1) * 4.2, 2.2 + (i % 3) * 0.7, -2 - i * 3.8);
  scene.add(banner);
  ambientTrackMarkers.push(banner);
}
const skySun = new THREE.Mesh(
  new THREE.SphereGeometry(2.2, 20, 16),
  new THREE.MeshBasicMaterial({ color: 0xfde047 }),
);
skySun.position.set(-4.5, 6.2, -32);
scene.add(skySun);

const heroGroup = new THREE.Group();
scene.add(heroGroup);

let wheelController: VehicleWheelRigController | null = null;
let rigReady = false;

const actor = loadActorWithContract({
  glbUrl: "./assets/models/f1-hero.glb",
  contractUrl: "./assets/models/f1-hero.actor.json",
  draco: true,
  meshopt: true,
});
heroGroup.add(actor.container);
void actor.ready.then((loaded) => {
  wheelController = createVehicleWheelRigController({
    modelRoot: loaded.root,
    contract: loaded.contract as RuntimeActorContract | null,
    wheelMode: "auto",
    attachStationaryCalipers: true,
  });
  rigReady = true;
});

(window as unknown as Record<string, unknown>).__PRESSMAKE_SCENE_PROBE__ = {
  scene,
  camera,
  renderer,
  getHeroObject: () => heroGroup,
};

const state = {
  phase: "menu" as "menu" | "playing",
  tick: 0,
  seed: initialSeed,
  sceneId,
  score: 0,
  hull: 3,
  maxHull: 3,
  ringsPassed: 0,
  upgradeCount: 0,
  boostCharge: 1,
  playerX: 160,
  playerY: 220,
  carZ: 0,
  steerRad: 0,
  recentEvents: [] as string[],
};
const input = { gas: false, right: false };

const hasTouch = () =>
  (navigator.maxTouchPoints || 0) > 0 ||
  (typeof window.matchMedia === "function" &&
    (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(any-pointer: coarse)").matches));

const syncTouchVisibility = () => {
  touchBar.hidden = state.phase !== "playing" || !hasTouch();
};

const resetState = () => {
  state.phase = "playing";
  state.tick = 0;
  state.score = 0;
  state.hull = 3;
  state.ringsPassed = 0;
  state.upgradeCount = 0;
  state.boostCharge = 1;
  state.playerX = 160;
  state.playerY = 220;
  state.carZ = 0;
  state.steerRad = 0;
  state.recentEvents = ["game_restart"];
  input.gas = false;
  input.right = false;
  heroGroup.position.set(0, 0, 0);
  wheelController?.reset();
  btnStart.hidden = true;
  btnRestart.hidden = false;
  syncTouchVisibility();
};

btnStart.addEventListener("click", () => {
  state.phase = "playing";
  btnStart.hidden = true;
  btnRestart.hidden = false;
  syncTouchVisibility();
});
btnRestart.addEventListener("click", resetState);

window.addEventListener("keydown", (e) => {
  if (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space") input.gas = true;
  if (e.code === "KeyD" || e.code === "ArrowRight") input.right = true;
});
window.addEventListener("keyup", (e) => {
  if (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space") input.gas = false;
  if (e.code === "KeyD" || e.code === "ArrowRight") input.right = false;
});
const bindHold = (el: HTMLElement, keyName: "gas" | "right") => {
  el.addEventListener("pointerdown", (e) => { e.preventDefault(); input[keyName] = true; });
  el.addEventListener("pointerup", () => { input[keyName] = false; });
  el.addEventListener("pointercancel", () => { input[keyName] = false; });
  el.addEventListener("touchstart", (e) => { e.preventDefault(); input[keyName] = true; }, { passive: false });
  el.addEventListener("touchend", () => { input[keyName] = false; });
};
bindHold(btnGas, "gas");
bindHold(btnSteerRight, "right");

const loop = () => {
  if (state.phase === "playing") {
    state.tick += 1;
    let deltaDist = 0;
    if (input.gas) {
      deltaDist = 0.28;
      state.carZ -= deltaDist;
      state.playerY -= 1.2;
      state.score += 5;
    }
    if (input.right) {
      state.playerX += 3.2;
      state.steerRad = Math.min(0.36, state.steerRad + 0.08);
    } else {
      state.steerRad *= 0.85;
    }
    heroGroup.position.set((state.playerX - 160) * 0.02, 0, state.carZ);
    wheelController?.step({ deltaDistance: deltaDist, steerAngle: state.steerRad });
    for (let i = 0; i < ambientTrackMarkers.length; i++) {
      const m = ambientTrackMarkers[i]!;
      m.position.x = Math.sin(state.tick * 0.14 + i) * 4.5;
      m.rotation.y = state.tick * 0.09 + i * 0.5;
    }
    skySun.position.x = Math.sin(state.tick * 0.08) * 6;
    camera.position.set(heroGroup.position.x, 3.8, heroGroup.position.z + 7.5);
    camera.lookAt(heroGroup.position.x, 0.5, heroGroup.position.z);
  }
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

(window as unknown as Record<string, unknown>).__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => rigReady,
  getSnapshot: () => ({
    schemaVersion: 1,
    phase: state.phase,
    tick: state.tick,
    seed: state.seed,
    sceneId: state.sceneId,
    recentEvents: [...state.recentEvents],
    metrics: {
      score: state.score,
      hull: state.hull,
      maxHull: state.maxHull,
      ringsPassed: state.ringsPassed,
      upgradeCount: state.upgradeCount,
      boostCharge: state.boostCharge,
      playerX: state.playerX,
      playerY: state.playerY,
      carZ: state.carZ,
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 1,
      audioPeakDelta: 0.2,
    },
    objects: [],
  }),
};
`;

    await writeFile(path.join(init.workspaceDir, "src", "main.ts"), acMainTs, "utf8");
    const adapter = new threeEngineMod.Three3DEngineAdapter();
    const validation = await adapter.validate(init.workspaceDir, DEFAULT_LIMITS);
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);

    const outDir = path.join(workRoot, "dist");
    const artifact = await adapter.build(init.workspaceDir, outDir, DEFAULT_LIMITS);

    const profile: PlaytestProfile = {
      engineId: "three-3d",
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 14_000,
      requiresWebGL: false,
      requireHardware3D: false,
      requireAudioResponse: false,
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      enforceDesktopNoTouchControls: true,
      requiresFourWheelRotation: true,
      mandatoryAssertions: [
        "boot_no_errors",
        "seed_and_scene_bound",
        "start_transitions_to_playing",
        "real_input_moves_player",
        "restart_resets_state_cleanly",
        "no_horizontal_overflow",
      ],
      defaultSeed: 42,
      defaultSceneId: "circuit",
    };

    const runner = new PlaywrightPlaytestRunner();
    const ev = await runner.run({
      artifact,
      profile,
      seed: 42,
      startSceneId: "circuit",
      evidenceOutputDir: path.join(workRoot, "evidence"),
      evidenceBaseDir: workRoot,
    });

    expect(ev.testSuiteVersion).toBe("1.1.0");
    expect(ev.promotable, JSON.stringify({ assertions: ev.assertions, wheel: ev.wheelRotationEvidence, quality: ev.qualityAssessment, consoleErrors: ev.consoleErrors, pageErrors: ev.pageErrors })).toBe(true);
    expect(ev.wheelRotationEvidence).toHaveLength(2);
    for (const vpId of ["desktop", "mobile"] as const) {
      const wheelEv = ev.wheelRotationEvidence?.find((w) => w.viewportId === vpId);
      expect(wheelEv).toMatchObject({
        viewportId: vpId,
        wheelCount: 4,
        usedFallbackOrAccentOnly: false,
        passed: true,
      });
      expect(wheelEv!.straightDisplacementMeters).toBeGreaterThanOrEqual(0.35);
      expect(wheelEv!.frontSteerDeflectionRad).toBeGreaterThanOrEqual(0.06);
      expect(wheelEv!.caliperMaxSpinDeltaRad ?? 0).toBeLessThanOrEqual(0.05);
      expect(wheelEv!.caliperSteerFollowsFront).toBe(true);
    }
  }, 180_000);
});
