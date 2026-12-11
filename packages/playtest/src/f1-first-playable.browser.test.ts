import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { deflateSync } from "node:zlib";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  type BuiltArtifact,
  type CodingRunRequest,
  type LiveGrowthEvent,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RuntimeEvent,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";

const FIRST_PLAYABLE_SLO_MS = 60_000;
const SIMULATED_SLOW_3D_MEDIA_MS = 135_000;

interface FirstPlayableTimelineSnapshotLike {
  readonly attemptId: string;
  readonly turnToken?: string;
  readonly projectId: string;
  readonly engineId: string;
  readonly expectedRevision: number;
  readonly sloBudgetMs: number;
  readonly prepareOriginalClock?: {
    readonly submittedAtMs: number;
    readonly startedAtMs?: number;
    readonly finishedAtMs?: number;
    readonly durationMs?: number;
    readonly totalSinceSubmitToCandidateReadyMs?: number;
  };
  readonly agentAcceptedAtMs: number;
  readonly firstCoordinatedEntryWriteOffsetMs: number | null;
  readonly firstCompileStartOffsetMs: number | null;
  readonly firstCompileFinishOffsetMs: number | null;
  readonly firstCompileDurationMs: number | null;
  readonly firstCompileOk: boolean | null;
  readonly candidateReadyOffsetMs: number | null;
  readonly candidateId: string | null;
  readonly candidateArtifactDigestHex: string | null;
  readonly usedFirstEntryFastPath: boolean;
  readonly uncoordinatedWriteBlocked: boolean;
  readonly fencedAtMs: number | null;
  readonly lateFramesBlockedCount: number;
  readonly totalCompilesStarted: number;
  readonly firstPlayableSloMet: boolean | null;
  readonly missStage: string;
}

interface SequencedStudioEventLike {
  readonly seq: number;
  readonly projectId: string | null;
  readonly projectSessionId: string | null;
  readonly attemptId?: string;
  readonly turnToken?: string;
  readonly event: RuntimeEvent | LiveGrowthEvent | { readonly type: string; readonly [key: string]: unknown };
}

interface DraftPreviewLike {
  readonly superseded?: boolean;
  readonly draftGeneration: number;
  readonly baseUrl: string;
  readonly candidateId?: string;
  readonly artifactDigestHex: string;
  readonly bridgeNonce: string;
}

interface StudioHostLike {
  createProject(req: {
    targetDir: string;
    name: string;
    engineId: string;
    skeletonId: string;
    autoBootstrapV1?: boolean;
  }): Promise<{
    projectSessionId: string;
    project: { projectId: string; engineId: string; skeletonId: string };
    pointers: { casVersion: number; previewRev: number | null };
  }>;
  getProjectState(): Promise<{
    projectSessionId: string;
    project: { projectId: string };
    pointers: { casVersion: number; previewRev: number | null };
  }>;
  subscribe(listener: (ev: SequencedStudioEventLike) => void): () => void;
  submitAgentTurn(req: {
    projectId: string;
    projectSessionId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    prompt: string;
    maxAiRepairRounds?: number;
    turnToken?: string;
  }): Promise<{ committed: boolean; cancelled?: boolean; errorMessage?: string }>;
  cancelActiveTurn(): Promise<unknown>;
  startDraftPreview(req: {
    projectId: string;
    projectSessionId: string;
    expectedBaseRevision: number;
    expectedBaseCasVersion: number;
    frameAncestorsOrigin: string;
    candidateId?: string;
    deferActivation: boolean;
  }): Promise<DraftPreviewLike>;
  settleDraftPreview(req: {
    projectId: string;
    projectSessionId: string;
    draftGeneration: number;
    accept: boolean;
  }): Promise<boolean>;
  closeProject(): Promise<void>;
}

interface StudioHostModuleLike {
  StudioHost: new (opts: {
    playtest: unknown;
    codingSessionFactory?: () => {
      adapterKind: string;
      run: (req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) => Promise<unknown>;
      cancel: () => Promise<void>;
      awaitSettled: () => Promise<void>;
      exportSnapshot: () => Promise<SessionSnapshot>;
      restore: () => Promise<void>;
    };
  }) => StudioHostLike;
}

interface AgentTurnHelpersLike {
  registerPrepareOriginalClockSample: (
    projectId: string,
    sample: { submittedAtMs: number; startedAtMs?: number; finishedAtMs?: number; durationMs?: number },
  ) => void;
  getFirstPlayableTimelineByTurnToken: (turnToken: string) => FirstPlayableTimelineSnapshotLike | undefined;
  clearFirstPlayableTimelineHistoryForTest: () => void;
}

interface WatcherHelpersLike {
  computeWallClockPercentiles: (samplesMs: readonly number[]) => {
    readonly count: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly maxMs: number;
  };
}

interface PressMakeSnapshot {
  readonly phase: string;
  readonly tick: number;
  readonly seed?: number;
  readonly metrics: Record<string, number | string | boolean>;
  readonly objects?: ReadonlyArray<{ readonly objectId: string; readonly kind?: string; readonly label?: string }>;
}

async function loadStudioHostModules(): Promise<{
  StudioHost: StudioHostModuleLike["StudioHost"];
  agentTurn: AgentTurnHelpersLike;
  watcher: WatcherHelpersLike;
}> {
  const hostMod = (await import(new URL("../../studio-host/dist/index.js", import.meta.url).href)) as StudioHostModuleLike;
  const agentTurnMod = (await import(
    new URL("../../studio-host/dist/host/turn-helpers/agent-turn.js", import.meta.url).href
  )) as AgentTurnHelpersLike;
  const watcherMod = (await import(
    new URL("../../studio-host/dist/host/turn-helpers/live-growth-watcher.js", import.meta.url).href
  )) as WatcherHelpersLike;
  return {
    StudioHost: hostMod.StudioHost,
    agentTurn: agentTurnMod,
    watcher: watcherMod,
  };
}

function makeMockSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "mock",
    modelId: "mock-first-playable",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4] = rgb[0];
      raw[row + 1 + x * 4 + 1] = rgb[1];
      raw[row + 1 + x * 4 + 2] = rgb[2];
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeStubPlaytestExecutor() {
  const png = makeSolidPng(2, 2, [40, 140, 220]);
  return {
    suiteVersion: "2.0.0",
    async run(params: {
      artifact: BuiltArtifact;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      evidenceOutputDir: string;
    }): Promise<PlaytestEvidence> {
      await mkdir(params.evidenceOutputDir, { recursive: true });
      const shot = path.join(params.evidenceOutputDir, "desktop.png");
      await writeFile(shot, png);
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-fp-${Math.random().toString(36).slice(2, 8)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: shot,
          })),
        ),
        contactSheetPaths: [shot],
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 5,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function computePngLumaStdDev(png: Buffer): number {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const stepX = Math.max(1, Math.floor(width / 80));
  const stepY = Math.max(1, Math.floor(height / 45));
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      sum += luma;
      sumSq += luma * luma;
      count += 1;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return Math.sqrt(Math.max(0, sumSq / count - mean * mean));
}

function computePngDiffRatio(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  if (a.width !== b.width || a.height !== b.height) return 1;
  let changed = 0;
  const total = a.width * a.height;
  for (let i = 0; i < total; i += 1) {
    const ia = i * a.channels;
    const ib = i * b.channels;
    const delta =
      Math.abs((a.pixels[ia] ?? 0) - (b.pixels[ib] ?? 0)) +
      Math.abs((a.pixels[ia + 1] ?? 0) - (b.pixels[ib + 1] ?? 0)) +
      Math.abs((a.pixels[ia + 2] ?? 0) - (b.pixels[ib + 2] ?? 0));
    if (delta > 16) changed += 1;
  }
  return total > 0 ? changed / total : 0;
}

async function waitForCondition<T>(
  predicate: () => T | undefined,
  timeoutMs = 20_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function startStageParentServer(): Promise<{
  origin: string;
  setFrameSrc: (url: string) => void;
  close: () => Promise<void>;
}> {
  let frameSrc = "about:blank";
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b1020;}iframe{border:0;width:1280px;height:720px;display:block;}</style></head>
<body>
  <iframe id="stage" src="${frameSrc}" sandbox="allow-scripts allow-same-origin"></iframe>
</body>
</html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind stage parent server");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    setFrameSrc: (url: string) => {
      frameSrc = url;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function mountDraftInStage(
  page: Page,
  parentServer: { origin: string; setFrameSrc: (url: string) => void },
  draft: DraftPreviewLike,
): Promise<{ frame: Frame; pageErrors: string[]; consoleErrors: string[]; firstCanvasAtMs: number }> {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  parentServer.setFrameSrc(`${draft.baseUrl}/?pm_muted=1`);
  await page.goto(`${parentServer.origin}/`, { waitUntil: "load" });
  const frame = await waitForCondition(
    () => page.frames().find((f) => f.url().startsWith(draft.baseUrl)),
    15_000,
    "stage iframe",
  );
  // This is the same origin, source, nonce and digest check used before
  // activating a deferred candidate in the Workbench.
  await page.evaluate(({ origin, nonce, artifactDigestHex }) => new Promise<void>((resolve, reject) => {
    const target = document.querySelector<HTMLIFrameElement>("#stage")!.contentWindow!;
    const timeout = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      reject(new Error("No digest-bound non-empty candidate frame"));
    }, 10_000);
    function onMessage(event: MessageEvent) {
      if (event.source !== target || event.origin !== origin || event.data?.type !== "pm:preview:frameReady" ||
          event.data.protocolVersion !== 1 || event.data.nonce !== nonce || event.data.artifactDigestHex !== artifactDigestHex) {
        return;
      }
      clearTimeout(timeout);
      window.removeEventListener("message", onMessage);
      resolve();
    }
    window.addEventListener("message", onMessage);
    target.postMessage({ type: "pm:preview:checkFrame", protocolVersion: 1, nonce }, origin);
  }), { origin: new URL(draft.baseUrl).origin, nonce: draft.bridgeNonce, artifactDigestHex: draft.artifactDigestHex });
  const firstCanvasAtMs = performance.now();
  return { frame, pageErrors, consoleErrors, firstCanvasAtMs };
}

async function readPressMakeSnapshot(frame: Frame): Promise<PressMakeSnapshot> {
  return frame.evaluate(() => {
    const hook = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => PressMakeSnapshot } }).__PRESSMAKE__;
    return hook.getSnapshot();
  });
}

/**
 * Minimal first-60s F1 vertical slice following `three-3d-creator/SKILL.md`:
 * - Real chase camera, lit circuit straightaway + red/white curbs + gantry + controllable F1 car
 * - Distinct menu attract sway vs strictly player-controlled playing phase
 * - Real keyboard (W/ArrowUp throttle, A/D/Arrows steer, Space boost) & mobile touchAction ("boost")
 * - Deterministic `onReset(ctx, seed)` restart loop
 */
const F1_FIRST_PLAYABLE_MAIN_TS = `import * as THREE from "three";
import { createOriginalThreeGame, markStageSelectable } from "@pressmake/three-runtime";
import artRecipe from "./art-recipe.json";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  let carGroup: THREE.Group | null = null;
  let speed = 0;
  let distance = 0;
  let steerX = 0;
  let boostActive = false;
  let boostTimer = 0;
  let attractTime = 0;
  const input = { throttle: false, left: false, right: false, boost: false };

  const game = createOriginalThreeGame({
    container: root,
    lookSpec,
    artRecipe,
    config: configData,
    shellOptions: { autoDowngrade: false, lightingPreset: "hero-daylight" },
    title: "Apex Formula Slice",
    controlsHintDesktop: "W/↑ 加速 · A/D 转向 · Space 氮气",
    controlsHintMobile: "按住氮气加速",
    touchActions: [{ id: "boost", label: "氮气", kind: "button", side: "right", accent: true }],
    onInit(ctx) {
      ctx.scene.background = new THREE.Color("#7dd3fc");
      const road = new THREE.Mesh(
        new THREE.BoxGeometry(14, 0.3, 420),
        new THREE.MeshStandardMaterial({ color: "#1e293b", roughness: 0.82, metalness: 0.08 }),
      );
      road.position.set(0, -0.15, -180);
      road.receiveShadow = true;
      ctx.scene.add(road);

      const grass = new THREE.Mesh(
        new THREE.BoxGeometry(90, 0.2, 420),
        new THREE.MeshStandardMaterial({ color: "#2f855a", roughness: 0.95, metalness: 0.02 }),
      );
      grass.position.set(0, -0.22, -180);
      ctx.scene.add(grass);

      for (let i = 0; i < 24; i++) {
        const curbMat = new THREE.MeshStandardMaterial({ color: i % 2 === 0 ? "#ef4444" : "#f8fafc", roughness: 0.7 });
        for (const side of [-1, 1]) {
          const curb = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.16, 8), curbMat);
          curb.position.set(side * 7.2, 0.06, -i * 12);
          ctx.scene.add(curb);
        }
      }

      const gantry = new THREE.Mesh(
        new THREE.BoxGeometry(16, 1.2, 0.8),
        new THREE.MeshStandardMaterial({ color: "#0f172a", roughness: 0.4, metalness: 0.4 }),
      );
      gantry.position.set(0, 5.2, -14);
      ctx.scene.add(gantry);

      const car = new THREE.Group();
      car.name = "f1-car";
      const chassis = new THREE.Mesh(
        new THREE.BoxGeometry(1.5, 0.48, 3.8),
        new THREE.MeshStandardMaterial({ color: "#dc2626", roughness: 0.32, metalness: 0.35 }),
      );
      chassis.position.y = 0.42;
      car.add(chassis);

      const wing = new THREE.Mesh(
        new THREE.BoxGeometry(1.9, 0.18, 0.55),
        new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.35, metalness: 0.25 }),
      );
      wing.position.set(0, 0.82, 1.65);
      car.add(wing);

      const wheelGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.34, 16);
      wheelGeo.rotateZ(Math.PI / 2);
      const wheelMat = new THREE.MeshStandardMaterial({ color: "#111827", roughness: 0.85 });
      for (const [wx, wz] of [[-0.9, -1.2], [0.9, -1.2], [-0.95, 1.2], [0.95, 1.2]] as const) {
        const w = new THREE.Mesh(wheelGeo, wheelMat);
        w.position.set(wx, 0.32, wz);
        car.add(w);
      }

      markStageSelectable(car, { objectId: "f1-car", kind: "player", label: "F1 赛车" });
      ctx.scene.add(car);
      ctx.setFocalObject(car);
      ctx.camera.position.set(0, 3.2, 7.6);
      ctx.camera.lookAt(0, 0.6, -8);
      carGroup = car;
    },
    onTouchAction(id, active) {
      if (id === "boost") {
        input.boost = active;
        input.throttle = active;
      }
    },
    onReset() {
      speed = 0;
      distance = 0;
      steerX = 0;
      boostActive = false;
      boostTimer = 0;
      attractTime = 0;
      input.throttle = false;
      input.left = false;
      input.right = false;
      input.boost = false;
      if (carGroup) {
        carGroup.position.set(0, 0, 0);
        carGroup.rotation.set(0, 0, 0);
      }
    },
    onFixedStep(ctx, dt) {
      if (!carGroup) return;
      if (ctx.phase === "menu") {
        attractTime += dt;
        ctx.camera.position.set(Math.sin(attractTime * 0.6) * 2.2, 3.2, 7.6);
        ctx.camera.lookAt(0, 0.6, -8);
        return;
      }
      if (ctx.phase !== "playing") return;
      if (input.boost) {
        boostTimer = 0.6;
      }
      boostTimer = Math.max(0, boostTimer - dt);
      boostActive = boostTimer > 0;
      const accel = input.throttle || boostActive ? (boostActive ? 54 : 32) : -14;
      speed = Math.max(0, Math.min(boostActive ? 78 : 52, speed + accel * dt));
      distance += speed * dt;
      const steer = Number(input.right) - Number(input.left);
      steerX = Math.max(-5.2, Math.min(5.2, steerX + steer * 8.5 * dt));
      carGroup.position.set(steerX, 0, -distance);
      carGroup.rotation.y = -steer * 0.14;
      ctx.camera.position.set(steerX * 0.72, 3.1, carGroup.position.z + 7.4);
      ctx.camera.lookAt(steerX * 0.5, 0.7, carGroup.position.z - 12);
      ctx.setStatusText(\`\${Math.round(speed * 3.6)} km/h\${boostActive ? " · DRS" : ""}\`);
    },
    getState() {
      return {
        metrics: {
          speed: Math.round(speed * 100) / 100,
          distance: Math.round(distance * 100) / 100,
          steerX: Math.round(steerX * 100) / 100,
          boostActive,
        },
        objects: carGroup
          ? [{ objectId: "f1-car", kind: "player", label: "F1 赛车", object3d: carGroup }]
          : [],
      };
    },
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.code === "KeyW" || ev.code === "ArrowUp") input.throttle = true;
    if (ev.code === "KeyA" || ev.code === "ArrowLeft") input.left = true;
    if (ev.code === "KeyD" || ev.code === "ArrowRight") input.right = true;
    if (ev.code === "Space") {
      ev.preventDefault();
      input.boost = true;
      input.throttle = true;
    }
  });
  window.addEventListener("keyup", (ev) => {
    if (ev.code === "KeyW" || ev.code === "ArrowUp") input.throttle = false;
    if (ev.code === "KeyA" || ev.code === "ArrowLeft") input.left = false;
    if (ev.code === "KeyD" || ev.code === "ArrowRight") input.right = false;
    if (ev.code === "Space") input.boost = false;
  });
}
`;

const NON_RACING_3D_MAIN_TS = `import * as THREE from "three";
import { createOriginalThreeGame, markStageSelectable } from "@pressmake/three-runtime";
import artRecipe from "./art-recipe.json";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  let prism: THREE.Mesh | null = null;
  let energy = 0;
  let angle = 0;
  let turnDir = 0;

  const game = createOriginalThreeGame({
    container: root,
    lookSpec,
    artRecipe,
    config: configData,
    shellOptions: { autoDowngrade: false, lightingPreset: "arena-crisp" },
    title: "Sunlit Prism Vault",
    controlsHintDesktop: "A/D 旋转棱镜 · Space 充能",
    controlsHintMobile: "点按充能",
    touchActions: [{ id: "pulse", label: "充能", kind: "button", side: "right", accent: true }],
    onInit(ctx) {
      ctx.scene.background = new THREE.Color("#e0f2fe");
      const floor = new THREE.Mesh(
        new THREE.CylinderGeometry(6, 6.4, 0.4, 32),
        new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.78 }),
      );
      floor.position.y = -0.2;
      ctx.scene.add(floor);

      const crystal = new THREE.Mesh(
        new THREE.OctahedronGeometry(1.15, 0),
        new THREE.MeshStandardMaterial({ color: "#f59e0b", roughness: 0.25, metalness: 0.35 }),
      );
      crystal.position.set(0, 1.35, 0);
      markStageSelectable(crystal, { objectId: "sun-prism", kind: "player", label: "太阳棱镜" });
      ctx.scene.add(crystal);
      ctx.setFocalObject(crystal);
      ctx.camera.position.set(0, 3.6, 8.2);
      ctx.camera.lookAt(0, 1.1, 0);
      prism = crystal;
    },
    onTouchAction(id, active) {
      if (id === "pulse" && active) energy += 1;
    },
    onReset() {
      energy = 0;
      angle = 0;
      turnDir = 0;
      if (prism) {
        prism.position.set(0, 1.35, 0);
        prism.rotation.set(0, 0, 0);
      }
    },
    onFixedStep(ctx, dt) {
      if (!prism || ctx.phase !== "playing") return;
      angle += turnDir * 2.4 * dt;
      prism.rotation.y = angle;
      prism.position.x = Math.sin(angle) * 1.9;
      prism.position.y = 1.35 + Math.min(1.4, energy * 0.35);
    },
    getState() {
      return {
        metrics: { energy, angle: Math.round(angle * 100) / 100 },
        objects: prism ? [{ objectId: "sun-prism", kind: "player", label: "太阳棱镜", object3d: prism }] : [],
      };
    },
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.code === "ArrowRight" || ev.code === "KeyD") turnDir = 1;
    if (ev.code === "ArrowLeft" || ev.code === "KeyA") turnDir = -1;
    if (ev.code === "Space" && !ev.repeat) {
      ev.preventDefault();
      energy += 1;
    }
  });
  window.addEventListener("keyup", (ev) => {
    if (ev.code === "ArrowRight" || ev.code === "KeyD" || ev.code === "ArrowLeft" || ev.code === "KeyA") {
      turnDir = 0;
    }
  });
}
`;

function waitForTurnOrAbort(waitTurn: Promise<void>, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => resolve();
    void waitTurn.then(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

describe("Lane E: First-60s Playable Vertical Slice on Real Watcher & Chromium Stage", () => {
  let browser: Browser;
  let StudioHostCtor: StudioHostModuleLike["StudioHost"];
  let agentTurnHelpers: AgentTurnHelpersLike;
  let watcherHelpers: WatcherHelpersLike;
  const tempDirs: string[] = [];
  const hosts: StudioHostLike[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    const loaded = await loadStudioHostModules();
    StudioHostCtor = loaded.StudioHost;
    agentTurnHelpers = loaded.agentTurn;
    watcherHelpers = loaded.watcher;
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({
      headless: true,
      args: [
        ...chromiumPlatformArgs(),
        ...chromiumRenderingArgs(true, false),
        ...(process.env.CI === "true" && process.platform === "darwin"
          ? ["--use-gl=angle", "--use-angle=swiftshader"]
          : []),
        "--autoplay-policy=no-user-gesture-required",
      ],
      ...(executablePath ? { executablePath } : {}),
    });
  }, 60_000);

  afterEach(async () => {
    while (timers.length > 0) clearTimeout(timers.pop()!);
    while (hosts.length > 0) {
      const h = hosts.pop()!;
      await h.cancelActiveTurn().catch(() => {});
      await h.closeProject().catch(() => {});
    }
    while (servers.length > 0) {
      await servers.pop()!.close().catch(() => {});
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
    agentTurnHelpers?.clearFirstPlayableTimelineHistoryForTest();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("lights up an interactive F1 3D vertical slice far under 60s while a >120s 3D media job is still pending, changes live state on trusted input, and reports dual clocks", async () => {
    const projectDir = await makeTempDir("pm-e-f1-slice-");
    const turnToken = "f1-first-playable-turn-1";
    const events: SequencedStudioEventLike[] = [];
    const liveUpdated = () =>
      events
        .map((e) => e.event)
        .filter((ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> => ev.type === "live_preview_updated");

    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const host = new StudioHostCtor({
      playtest: makeStubPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          readyResolve();
          await waitForTurnOrAbort(waitTurn, req.signal);
          const aborted = Boolean(req.signal?.aborted);
          return {
            attemptId: req.attemptId,
            disposition: aborted ? "cancelled" : "settled",
            settled: true,
            cancelled: aborted,
            finalText: aborted ? "" : "F1 slice ready.",
            inputTokens: 100,
            outputTokens: 60,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-f1",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    // Clock 1: simulate independent prepare-original window BEFORE project creation / agent acceptance
    const submittedWallMs = Date.now() - 1_450;
    const created = await host.createProject({
      targetDir: projectDir,
      name: "Apex Formula 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    agentTurnHelpers.registerPrepareOriginalClockSample(created.project.projectId, {
      submittedAtMs: submittedWallMs,
      startedAtMs: submittedWallMs + 40,
      finishedAtMs: submittedWallMs + 1_400,
      durationMs: 1_360,
    });

    const snap = await host.getProjectState();
    host.subscribe((ev) => events.push(ev));

    const clock2StartMono = performance.now();
    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "做一个 3D F1 赛车竞速游戏",
      maxAiRepairRounds: 0,
      turnToken,
    });
    await readyPromise;

    // Start a real >120s background 3D model job that stays open while the first playable slice lands
    let slowMediaCompleted = false;
    const slowMediaTimer = setTimeout(() => {
      slowMediaCompleted = true;
      emitRuntimeEvent?.({
        type: "tool_finished",
        attemptId,
        callId: "bg-3d-car-135s",
        toolName: "pressmake_asset",
        ok: true,
        durationMs: SIMULATED_SLOW_3D_MEDIA_MS,
        timestamp: new Date().toISOString(),
      });
    }, SIMULATED_SLOW_3D_MEDIA_MS);
    slowMediaTimer.unref?.();
    timers.push(slowMediaTimer);

    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "bg-3d-car-135s",
      toolName: "pressmake_asset",
      target: "generate_3d_model · art-source/player-car.glb",
      timestamp: new Date().toISOString(),
    });

    // Guard: off-screen module written BEFORE src/main.ts must NOT falsely light up blank's hero-focus placeholder
    await writeFile(path.join(sessionWorkspaceDir, "src", "circuit-meta.ts"), "export const TOTAL_LAPS = 3;\n", "utf8");
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "offscreen-1",
      toolName: "write_file",
      target: "src/circuit-meta.ts",
      timestamp: new Date().toISOString(),
    });
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "offscreen-1",
      toolName: "write_file",
      ok: true,
      durationMs: 6,
      timestamp: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 600));
    expect(liveUpdated()).toHaveLength(0);

    // First coordinated write to src/main.ts lands the minimal runnable F1 vertical slice
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "write-f1-main",
      toolName: "write_file",
      target: "src/main.ts",
      timestamp: new Date().toISOString(),
    });
    await writeFile(path.join(sessionWorkspaceDir, "src", "main.ts"), F1_FIRST_PLAYABLE_MAIN_TS, "utf8");
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "write-f1-main",
      toolName: "write_file",
      ok: true,
      durationMs: 12,
      timestamp: new Date().toISOString(),
    });

    const firstCandidate = await waitForCondition(
      () => liveUpdated().find((ev) => ev.milestoneIndex === 1),
      20_000,
      "F1 first playable candidate",
    );

    const timeline = agentTurnHelpers.getFirstPlayableTimelineByTurnToken(turnToken);
    expect(timeline).toBeDefined();
    expect(timeline!.prepareOriginalClock?.durationMs).toBe(1_360);
    expect(timeline!.firstCoordinatedEntryWriteOffsetMs).not.toBeNull();
    expect(timeline!.firstCompileStartOffsetMs).not.toBeNull();
    expect(timeline!.firstCompileFinishOffsetMs).not.toBeNull();
    expect(timeline!.candidateReadyOffsetMs).not.toBeNull();
    expect(timeline!.candidateReadyOffsetMs!).toBeLessThan(FIRST_PLAYABLE_SLO_MS);
    expect(timeline!.firstPlayableSloMet).toBe(true);
    expect(timeline!.usedFirstEntryFastPath).toBe(true);
    expect(timeline!.totalCompilesStarted).toBe(1);
    expect(timeline!.missStage).toBe("none");

    // Mount candidate onto a real Chromium stage iframe via StudioHost.startDraftPreview
    const parentServer = await startStageParentServer();
    servers.push(parentServer);
    const draft = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: parentServer.origin,
      candidateId: firstCandidate.candidateId,
      deferActivation: true,
    });
    expect(draft.superseded).toBeUndefined();

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      const { frame, pageErrors, consoleErrors, firstCanvasAtMs } = await mountDraftInStage(page, parentServer, draft);
      expect(await host.settleDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        draftGeneration: draft.draftGeneration,
        accept: true,
      })).toBe(true);
      const firstCanvasElapsedMs = Math.round(firstCanvasAtMs - clock2StartMono);
      expect(firstCanvasElapsedMs).toBeLessThan(FIRST_PLAYABLE_SLO_MS);

      // Must boot in live menu attract-mode and NOT be blank template's generic hero-focus placeholder
      const menuSnap = await readPressMakeSnapshot(frame);
      expect(menuSnap.phase).toBe("menu");
      expect(menuSnap.objects?.some((o) => o.objectId === "f1-car")).toBe(true);
      expect(menuSnap.objects?.some((o) => o.objectId === "hero-focus")).toBe(false);

      const menuPng = await page.locator("iframe#stage").screenshot();
      expect(computePngLumaStdDev(menuPng)).toBeGreaterThan(8);

      // Click Start and send REAL trusted keyboard input (throttle + DRS boost + steer)
      await frame.locator("#btn-start").click();
      await frame.waitForFunction(
        () => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => PressMakeSnapshot } }).__PRESSMAKE__.getSnapshot().phase === "playing",
        undefined,
        { timeout: 5_000 },
      );
      await frame.evaluate(() => window.focus());

      const beforeInputSnap = await readPressMakeSnapshot(frame);
      const beforeInputPng = await page.locator("iframe#stage").screenshot();

      await page.keyboard.down("KeyW");
      await page.keyboard.down("Space");
      await page.keyboard.down("ArrowRight");
      await frame.waitForFunction(
        ({ distance, steer }) => {
          const { metrics } = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => PressMakeSnapshot } }).__PRESSMAKE__.getSnapshot();
          return Number(metrics.distance) > distance + 2 && Number(metrics.steerX) > steer + 0.4 && metrics.boostActive === true;
        },
        { distance: Number(beforeInputSnap.metrics.distance), steer: Number(beforeInputSnap.metrics.steerX) },
        { timeout: 5_000 },
      );
      const trustedInputEffectElapsedMs = Math.round(performance.now() - clock2StartMono);
      const afterInputSnap = await readPressMakeSnapshot(frame);
      await page.keyboard.up("ArrowRight");
      await page.keyboard.up("Space");
      await page.keyboard.up("KeyW");
      await frame.evaluate(
        () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
      );

      const afterInputPng = await page.locator("iframe#stage").screenshot();

      expect(trustedInputEffectElapsedMs).toBeLessThan(FIRST_PLAYABLE_SLO_MS);
      expect(Number(afterInputSnap.metrics.speed)).toBeGreaterThan(0);
      expect(Number(afterInputSnap.metrics.distance)).toBeGreaterThan(Number(beforeInputSnap.metrics.distance));
      expect(afterInputSnap.metrics.boostActive).toBe(true);
      expect(afterInputSnap.tick).toBeGreaterThan(beforeInputSnap.tick);
      expect(computePngDiffRatio(beforeInputPng, afterInputPng)).toBeGreaterThan(0.005);

      // Deterministic restart returns to clean zero state and continues advancing ticks
      await frame.locator("#btn-hud-restart").click();
      await page.waitForTimeout(150);
      const afterRestartSnap = await readPressMakeSnapshot(frame);
      expect(afterRestartSnap.phase).toBe("playing");
      expect(Number(afterRestartSnap.metrics.distance)).toBeLessThan(Number(afterInputSnap.metrics.distance));
      expect(afterRestartSnap.metrics.boostActive).toBe(false);

      // Background >120s 3D media job is STILL pending — proving zero black-screen blocking!
      expect(slowMediaCompleted).toBe(false);
      const renderer = await frame.locator("canvas").first().evaluate((element) => {
        const gl = (element as HTMLCanvasElement).getContext("webgl2");
        const info = gl?.getExtension("WEBGL_debug_renderer_info");
        return info ? String(gl!.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
      });
      if (process.env.CI === "true") expect(renderer).toMatch(/swiftshader/i);
      console.info("First playable F1 (ms)", JSON.stringify({
        renderer,
        prepareOriginalFixtureMs: timeline!.prepareOriginalClock!.durationMs,
        entryWrite: timeline!.firstCoordinatedEntryWriteOffsetMs,
        compileStart: timeline!.firstCompileStartOffsetMs,
        compileFinish: timeline!.firstCompileFinishOffsetMs,
        candidateReady: timeline!.candidateReadyOffsetMs,
        firstCanvas: firstCanvasElapsedMs,
        trustedInputEffect: trustedInputEffectElapsedMs,
        pendingMediaFixtureMs: SIMULATED_SLOW_3D_MEDIA_MS,
      }));
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }

    await host.cancelActiveTurn();
    await turnPromise.catch(() => {});
  }, 60_000);

  it("samples non-racing 3D original + 3D template first-playable slices in Chromium and reports P50/P95 wall-clock timings", async () => {
    const sampleReadyOffsets: number[] = [];
    const sampleBrowserInteractiveOffsets: number[] = [];

    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly skeletonId: string;
      readonly writeMain: (orig: string) => string;
      readonly expectedObjectId?: string;
      readonly keyToHold: string;
      readonly verifyMetricDelta: (before: PressMakeSnapshot, after: PressMakeSnapshot) => void;
    }> = [
      {
        label: "non-racing-3d-original",
        skeletonId: "blank",
        writeMain: () => NON_RACING_3D_MAIN_TS,
        expectedObjectId: "sun-prism",
        keyToHold: "ArrowRight",
        verifyMetricDelta: (before, after) => {
          expect(Number(after.metrics.energy)).toBeGreaterThan(Number(before.metrics.energy));
          expect(Number(after.metrics.angle)).not.toBe(Number(before.metrics.angle));
        },
      },
      {
        label: "3d-template-reedlight-post",
        skeletonId: "reedlight-post",
        writeMain: (orig) => `${orig}\nexport const __laneETemplateProbe = 1;\n`,
        keyToHold: "ArrowUp",
        verifyMetricDelta: (before, after) => {
          const dist = Math.hypot(
            Number(after.metrics.playerX) - Number(before.metrics.playerX),
            Number(after.metrics.playerY) - Number(before.metrics.playerY),
          );
          expect(dist).toBeGreaterThan(0.5);
          expect(after.tick).toBeGreaterThan(before.tick);
        },
      },
    ];

    for (const scenario of scenarios) {
      const projectDir = await makeTempDir(`pm-e-${scenario.label}-`);
      const turnToken = `tok-${scenario.label}`;
      const events: SequencedStudioEventLike[] = [];
      let releaseTurn!: () => void;
      const waitTurn = new Promise<void>((r) => {
        releaseTurn = r;
      });
      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((r) => {
        readyResolve = r;
      });
      let sessionWorkspaceDir = "";
      let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
      let attemptId = "";

      const host = new StudioHostCtor({
        playtest: makeStubPlaytestExecutor(),
        codingSessionFactory: () => ({
          adapterKind: "mock",
          async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
            sessionWorkspaceDir = req.workspaceDir;
            emitRuntimeEvent = onEvent;
            attemptId = req.attemptId;
            readyResolve();
            await waitForTurnOrAbort(waitTurn, req.signal);
            const aborted = Boolean(req.signal?.aborted);
            return {
              attemptId: req.attemptId,
              disposition: aborted ? "cancelled" : "settled",
              settled: true,
              cancelled: aborted,
              finalText: aborted ? "" : `${scenario.label} ready.`,
              inputTokens: 80,
              outputTokens: 40,
              costUsd: 0,
              provider: "mock",
              modelId: "mock-sample",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {
            releaseTurn();
          },
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        }),
      });
      hosts.push(host);

      const created = await host.createProject({
        targetDir: projectDir,
        name: scenario.label,
        engineId: "three-3d",
        skeletonId: scenario.skeletonId,
        autoBootstrapV1: false,
      });
      const snap = await host.getProjectState();
      host.subscribe((ev) => events.push(ev));

      const t0 = performance.now();
      const turnPromise = host.submitAgentTurn({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: snap.pointers.casVersion,
        prompt: `Build ${scenario.label}`,
        maxAiRepairRounds: 0,
        turnToken,
      });
      await readyPromise;

      const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
      const origMain = await readFile(mainPath, "utf8");
      emitRuntimeEvent?.({
        type: "tool_started",
        attemptId,
        callId: `write-${scenario.label}`,
        toolName: "edit_file",
        target: "src/main.ts",
        timestamp: new Date().toISOString(),
      });
      await writeFile(mainPath, scenario.writeMain(origMain), "utf8");
      emitRuntimeEvent?.({
        type: "tool_finished",
        attemptId,
        callId: `write-${scenario.label}`,
        toolName: "edit_file",
        ok: true,
        durationMs: 10,
        timestamp: new Date().toISOString(),
      });

      const firstCandidate = await waitForCondition(
        () =>
          events
            .map((e) => e.event)
            .find(
              (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> =>
                ev.type === "live_preview_updated" && ev.milestoneIndex === 1,
            ),
        20_000,
        `${scenario.label} candidate`,
      );

      const timeline = agentTurnHelpers.getFirstPlayableTimelineByTurnToken(turnToken)!;
      expect(timeline.firstPlayableSloMet).toBe(true);
      expect(timeline.candidateReadyOffsetMs!).toBeLessThan(FIRST_PLAYABLE_SLO_MS);
      sampleReadyOffsets.push(timeline.candidateReadyOffsetMs!);

      const parentServer = await startStageParentServer();
      servers.push(parentServer);
      const draft = await host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 0,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: parentServer.origin,
        candidateId: firstCandidate.candidateId,
        deferActivation: true,
      });

      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      try {
        const { frame, pageErrors, consoleErrors, firstCanvasAtMs } = await mountDraftInStage(page, parentServer, draft);
        expect(await host.settleDraftPreview({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          draftGeneration: draft.draftGeneration,
          accept: true,
        })).toBe(true);
        const menuSnap = await readPressMakeSnapshot(frame);
        if (scenario.expectedObjectId) {
          expect(menuSnap.objects?.some((o) => o.objectId === scenario.expectedObjectId)).toBe(true);
        }
        const initialPng = await page.locator("iframe#stage").screenshot();
        expect(computePngLumaStdDev(initialPng)).toBeGreaterThan(6);

        if (menuSnap.phase === "menu") {
          await frame.locator("#btn-start").click();
          await frame.waitForFunction(
            () => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => PressMakeSnapshot } }).__PRESSMAKE__.getSnapshot().phase === "playing",
            undefined,
            { timeout: 5_000 },
          );
        }
        await frame.evaluate(() => window.focus());
        const beforeSnap = await readPressMakeSnapshot(frame);
        await page.keyboard.press("Space");
        await page.keyboard.down(scenario.keyToHold);
        await page.waitForTimeout(300);
        await page.keyboard.up(scenario.keyToHold);
        const afterSnap = await readPressMakeSnapshot(frame);
        scenario.verifyMetricDelta(beforeSnap, afterSnap);

        const elapsedMs = Math.round(performance.now() - t0);
        expect(elapsedMs).toBeLessThan(FIRST_PLAYABLE_SLO_MS);
        sampleBrowserInteractiveOffsets.push(elapsedMs);
        console.info("First playable sample (ms)", JSON.stringify({
          scenario: scenario.label,
          candidateReady: timeline.candidateReadyOffsetMs,
          firstCanvas: Math.round(firstCanvasAtMs - t0),
          trustedInputEffect: elapsedMs,
        }));
        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      } finally {
        await page.close();
      }

      await host.cancelActiveTurn();
      await turnPromise.catch(() => {});
      await host.closeProject();
    }

    const hostStats = watcherHelpers.computeWallClockPercentiles(sampleReadyOffsets);
    const browserStats = watcherHelpers.computeWallClockPercentiles(sampleBrowserInteractiveOffsets);
    expect(hostStats.count).toBe(2);
    expect(hostStats.p95Ms).toBeLessThan(FIRST_PLAYABLE_SLO_MS);
    expect(browserStats.count).toBe(2);
    expect(browserStats.p95Ms).toBeLessThan(FIRST_PLAYABLE_SLO_MS);
    console.info("First playable original/template sample percentiles (ms)", JSON.stringify({
      host: hostStats,
      interactive: browserStats,
    }));
  }, 90_000);

  it("blocks late frames from taking over after turn cancellation or project switching", async () => {
    const projectDirA = await makeTempDir("pm-e-cancel-a-");
    const projectDirB = await makeTempDir("pm-e-cancel-b-");
    const events: SequencedStudioEventLike[] = [];

    let releaseTurn!: () => void;
    let readyResolve!: () => void;
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const resetTurnLatches = () => {
      const ready = new Promise<void>((r) => {
        readyResolve = r;
      });
      const wait = new Promise<void>((r) => {
        releaseTurn = r;
      });
      return { ready, wait };
    };

    let latches = resetTurnLatches();
    const host = new StudioHostCtor({
      playtest: makeStubPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          readyResolve();
          await waitForTurnOrAbort(latches.wait, req.signal);
          return {
            attemptId: req.attemptId,
            disposition: "cancelled",
            settled: true,
            cancelled: true,
            finalText: "",
            inputTokens: 20,
            outputTokens: 0,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-cancel",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    // 1. Start Project A turn, produce candidate #1, then cancel and confirm late writes cannot emit or mount!
    const createdA = await host.createProject({
      targetDir: projectDirA,
      name: "Project A Racing",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    const snapA = await host.getProjectState();
    host.subscribe((ev) => events.push(ev));

    const turnA = host.submitAgentTurn({
      projectId: createdA.project.projectId,
      projectSessionId: createdA.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: snapA.pointers.casVersion,
      prompt: "Build F1 slice A",
      maxAiRepairRounds: 0,
      turnToken: "tok-cancel-a",
    });
    await latches.ready;

    await writeFile(path.join(sessionWorkspaceDir, "src", "main.ts"), F1_FIRST_PLAYABLE_MAIN_TS, "utf8");
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "a-main-1",
      toolName: "write_file",
      ok: true,
      durationMs: 10,
      timestamp: new Date().toISOString(),
    });
    const candA1 = await waitForCondition(
      () =>
        events
          .map((e) => e.event)
          .find(
            (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> =>
              ev.type === "live_preview_updated" && ev.milestoneIndex === 1,
          ),
      15_000,
      "Project A candidate 1",
    );

    const parentServer = await startStageParentServer();
    servers.push(parentServer);
    const scopeA = { projectId: createdA.project.projectId, projectSessionId: createdA.projectSessionId };
    const pendingA = await host.startDraftPreview({
      ...scopeA,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snapA.pointers.casVersion,
      frameAncestorsOrigin: parentServer.origin,
      candidateId: candA1.candidateId,
      deferActivation: true,
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await mountDraftInStage(page, parentServer, pendingA);
    } finally {
      await page.close();
    }

    // A verified frame can still become stale before its activation ACK.
    await host.cancelActiveTurn();
    expect(await host.settleDraftPreview({
      ...scopeA,
      draftGeneration: pendingA.draftGeneration,
      accept: true,
    })).toBe(false);
    await turnA.catch(() => {});
    const countAfterCancel = events.filter((e) => e.event.type === "live_preview_updated").length;
    await writeFile(
      path.join(sessionWorkspaceDir, "src", "main.ts"),
      `${F1_FIRST_PLAYABLE_MAIN_TS}\nexport const __lateFrame = 999;\n`,
      "utf8",
    ).catch(() => {});
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "a-late-write",
      toolName: "write_file",
      ok: true,
      durationMs: 5,
      timestamp: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 400));

    // Zero late live_preview_updated events AND cancelled candidate A1 cannot be mounted
    expect(events.filter((e) => e.event.type === "live_preview_updated")).toHaveLength(countAfterCancel);
    await expect(
      host.startDraftPreview({
        projectId: createdA.project.projectId,
        projectSessionId: createdA.projectSessionId,
        expectedBaseRevision: 0,
        expectedBaseCasVersion: snapA.pointers.casVersion,
        frameAncestorsOrigin: "http://127.0.0.1:1",
        candidateId: candA1.candidateId,
        deferActivation: true,
      }),
    ).rejects.toThrow(/不可用/);

    // 2. Switch to Project B and confirm Project A's candidate/turn can NEVER take over Project B's stage!
    await host.closeProject();
    latches = resetTurnLatches();
    const createdB = await host.createProject({
      targetDir: projectDirB,
      name: "Project B Prism",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    const snapB = await host.getProjectState();
    const turnB = host.submitAgentTurn({
      projectId: createdB.project.projectId,
      projectSessionId: createdB.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: snapB.pointers.casVersion,
      prompt: "Build Prism B",
      maxAiRepairRounds: 0,
      turnToken: "tok-project-b",
    });
    await latches.ready;

    await writeFile(path.join(sessionWorkspaceDir, "src", "main.ts"), NON_RACING_3D_MAIN_TS, "utf8");
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "b-main-1",
      toolName: "write_file",
      ok: true,
      durationMs: 10,
      timestamp: new Date().toISOString(),
    });
    const candB1 = await waitForCondition(
      () =>
        events.find(
          (e) => e.projectId === createdB.project.projectId && e.event.type === "live_preview_updated",
        )?.event as Extract<LiveGrowthEvent, { type: "live_preview_updated" }> | undefined,
      15_000,
      "Project B candidate 1",
    );

    // Attempting to mount Project A's candidate inside Project B session MUST fail
    await expect(
      host.startDraftPreview({
        projectId: createdB.project.projectId,
        projectSessionId: createdB.projectSessionId,
        expectedBaseRevision: 0,
        expectedBaseCasVersion: snapB.pointers.casVersion,
        frameAncestorsOrigin: "http://127.0.0.1:1",
        candidateId: candA1.candidateId,
        deferActivation: true,
      }),
    ).rejects.toThrow(/不可用/);

    // Project B mounts its own prism scene cleanly.
    const draftB = await host.startDraftPreview({
      projectId: createdB.project.projectId,
      projectSessionId: createdB.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snapB.pointers.casVersion,
      frameAncestorsOrigin: parentServer.origin,
      candidateId: candB1.candidateId,
      deferActivation: true,
    });
    const pageB = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      const { frame } = await mountDraftInStage(pageB, parentServer, draftB);
      expect(await host.settleDraftPreview({
        projectId: createdB.project.projectId,
        projectSessionId: createdB.projectSessionId,
        draftGeneration: pendingA.draftGeneration,
        accept: true,
      })).toBe(false);
      expect(await host.settleDraftPreview({
        projectId: createdB.project.projectId,
        projectSessionId: createdB.projectSessionId,
        draftGeneration: draftB.draftGeneration,
        accept: true,
      })).toBe(true);
      const snapOnStage = await readPressMakeSnapshot(frame);
      expect(snapOnStage.objects?.some((o) => o.objectId === "sun-prism")).toBe(true);
      expect(snapOnStage.objects?.some((o) => o.objectId === "f1-car")).toBe(false);
    } finally {
      await pageB.close();
    }

    await host.cancelActiveTurn();
    await turnB.catch(() => {});
  }, 60_000);
});
