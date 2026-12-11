import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { deflateSync } from "node:zlib";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  PlaytestEvidenceSchema,
  type BuiltArtifact,
  type CreatorSessionSnapshot,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
} from "@pressmake/protocol";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";
import { PlaywrightPlaytestRunner } from "./runner.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const workbenchDist = createBuiltWorkbenchDistLoader();

async function startBuiltWorkbenchServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    void workbenchDist
      .readAsset(pathname)
      .then((asset) => {
        if (!asset) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        const isHtml = pathname === "/" || pathname === "/index.html";
        res.writeHead(200, {
          "content-type": asset.contentType,
          "content-length": String(asset.body.byteLength),
          ...(isHtml
            ? {
                "content-security-policy":
                  "default-src 'self'; connect-src 'none'; img-src 'self' data: blob:; media-src data: blob:; style-src 'self' 'unsafe-inline'; frame-src http://127.0.0.1:*",
              }
            : {}),
        });
        res.end(asset.body);
      })
      .catch(() => {
        res.writeHead(500);
        res.end("Internal Error");
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind Workbench HTTP server");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

interface StudioHostLike {
  createProject(req: {
    targetDir: string;
    name: string;
    engineId: string;
    skeletonId: string;
    initialPrompt?: string;
    autoBootstrapV1?: boolean;
  }): Promise<StudioProjectSnapshotLike>;
  openProject(req: {
    projectDir: string;
    autoBootstrapV1?: boolean;
  }): Promise<StudioProjectSnapshotLike>;
  closeProject(): Promise<void>;
  ensureV1Bootstrapped(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{ committed: boolean; revision?: { revision: number; artifactDigestHex: string }; errorMessage?: string } | null>;
  getProjectState(): Promise<StudioProjectSnapshotLike>;
  startPreview(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    frameAncestorsOrigin: string;
  }): Promise<PreviewInfoLike>;
  stopPreview(): Promise<void>;
  getCreatorSessionState(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch?: number;
    syncEntities?: unknown[];
  }): Promise<CreatorSessionSnapshot>;
  resolveDeclaredNaturalLanguageEdit(req: {
    projectId: string;
    projectSessionId?: string;
    text: string;
    selectedEntityId?: string | null;
    operationId?: string;
  }): Promise<unknown>;
  dispatchEditCommand(req: {
    projectId: string;
    projectSessionId?: string;
    command: Record<string, unknown>;
  }): Promise<{ result: { status: string; documentRevision: number; operationId: string }; snapshot: CreatorSessionSnapshot }>;
  ackStageRevision(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch: number;
    appliedRevision: number;
    ok: boolean;
    operationId?: string;
    entityId?: string;
    appliedProps?: Record<string, unknown>;
    applyPolicy?: "live" | "next_restart";
  }): Promise<{ accepted: boolean; reason?: string; snapshot: CreatorSessionSnapshot }>;
  undoEditCommand(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch: number;
  }): Promise<{ result: { status: string }; snapshot: CreatorSessionSnapshot; appliedCommand?: unknown }>;
  redoEditCommand(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch: number;
  }): Promise<{ result: { status: string }; snapshot: CreatorSessionSnapshot; appliedCommand?: unknown }>;
  createCreatorCheckpoint(req: {
    projectId: string;
    projectSessionId?: string;
    label?: string;
  }): Promise<{ ok: boolean; checkpointId?: string; snapshot: CreatorSessionSnapshot }>;
  submitManualFileEdit(req: {
    projectId: string;
    projectSessionId?: string;
    expectedRevision: number;
    expectedCasVersion: number;
    edits: Array<{ path: string; content: string }>;
    summary?: string;
  }): Promise<{ committed: boolean; revision?: { revision: number; artifactDigestHex: string }; errorMessage?: string }>;
}

interface StudioProjectSnapshotLike {
  projectSessionId: string;
  project: ProjectMeta;
  workspaceDir: string;
  pointers: { previewRev: number | null; casVersion: number; updatedAt: string };
  revisions: Array<{ revision: number; artifactDigestHex?: string }>;
  config?: { specs: unknown[]; values: Record<string, unknown> } | null;
}

interface PreviewInfoLike {
  projectSessionId: string;
  baseUrl: string;
  origin: string;
  revision: number | null;
  isPrebuiltSample?: boolean;
  isDraft?: boolean;
  candidateId?: string;
  artifactDigestHex: string;
  bridgeNonce: string;
  seed: number;
  sceneId: string;
}

interface LocalEditDiagnosticsLike {
  runtimeUndeclared: number;
  declarationUnsynced: number;
  frameOrProjectInvalidated: number;
  sentenceUnmatched: number;
  ackMismatch: number;
  confirmedLive: number;
  coldProjectionSyncCount: number;
  lastColdProjectionSyncMs: number | null;
  lastPointToLabelMs: number | null;
  lastPointPhases: { cropMs: number | null; frameAndCropMs: number; attachAndSyncMs: number } | null;
}

interface WorkbenchTestApi {
  waitForInit(): Promise<void>;
  syncFromHost(): Promise<unknown>;
  mountPreview(info: Record<string, unknown>, enableBridge?: boolean): Promise<unknown>;
  getLastProjection(): {
    sceneId: string;
    seed: number;
    phase: string;
    tick: number;
    appliedRevision?: number;
    viewport?: { cssWidth: number; cssHeight: number; dpr: number; contentRect?: { x: number; y: number; width: number; height: number } };
    objects: Array<{
      objectId: string;
      label: string;
      kind: string;
      screenBounds?: { x: number; y: number; w: number; h: number };
      worldPos?: { x: number; y: number; z?: number };
      props?: Record<string, unknown>;
    }>;
  } | null;
  getState(): {
    bridgeMode: string;
    currentPreview: PreviewInfoLike | null;
    abState: { active: boolean } | null;
    mobileAspect: boolean;
    streamCount: number;
  };
  setMobileAspect(enabled: boolean): void;
  startAbCompare(revA: number, revB: number): Promise<unknown>;
  exitAbCompare(): Promise<unknown>;
  getStageBoxRect(): { left: number; top: number; width: number; height: number };
}

interface StageGameSnap {
  sceneId: string;
  seed: number;
  phase: string;
  tick: number;
  metrics: Record<string, number | string | boolean>;
  objects: Array<{
    objectId: string;
    screenBounds?: { x: number; y: number; w: number; h: number };
    worldPos?: { x: number; y: number; z?: number };
    props?: Record<string, unknown>;
  }>;
}

interface ComposerTiming {
  submitAt: number | null;
  receipt: { operationId: string; appliedRevision: number; at: number } | null;
  hostCalls: Array<{ method: string; start: number; end: number }>;
  toastChanges: number;
}

type StageFaultMode =
  | null
  | "duplicate_id"
  | "layer_changed"
  | "exact_overlap"
  | "policy_next_restart";

interface StudioHostModuleLike {
  StudioHost: new (opts?: { playtest?: unknown }) => StudioHostLike;
}

async function loadStudioHostModule(): Promise<StudioHostModuleLike> {
  const modUrl = new URL("../../studio-host/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as StudioHostModuleLike;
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

function makeFastSealPlaytestExecutor() {
  return {
    suiteVersion: "1.0.0",
    async run(params: {
      artifact: BuiltArtifact;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      evidenceOutputDir: string;
    }): Promise<PlaytestEvidence> {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(
        params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), makeSolidPng(2, 2, [24, 96, 180]))),
      );
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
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
          [...params.profile.mandatoryAssertions, ...(params.profile.experienceProbe ? ["representative_action_replayed"] : [])].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

function sampleRegionRgb(
  png: Buffer,
  bounds: { x: number; y: number; w: number; h: number },
): { r: number; g: number; b: number } {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const x0 = Math.max(0, Math.floor((bounds.x + bounds.w * 0.3) * width));
  const x1 = Math.min(width - 1, Math.ceil((bounds.x + bounds.w * 0.7) * width));
  const y0 = Math.max(0, Math.floor((bounds.y + bounds.h * 0.3) * height));
  const y1 = Math.min(height - 1, Math.ceil((bounds.y + bounds.h * 0.7) * height));
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * width + x) * channels;
      rSum += pixels[i] ?? 0;
      gSum += pixels[i + 1] ?? 0;
      bSum += pixels[i + 2] ?? 0;
      count += 1;
    }
  }
  if (count === 0) return { r: 0, g: 0, b: 0 };
  return { r: rSum / count, g: gSum / count, b: bSum / count };
}

function countHeroColoredPixels(
  png: Buffer,
  heroBounds: { x: number; y: number; w: number; h: number },
  region: { x: number; y: number; w: number; h: number },
): number {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const target = sampleRegionRgb(png, heroBounds);
  const x0 = Math.max(0, Math.floor(region.x * width));
  const x1 = Math.min(width - 1, Math.ceil((region.x + region.w) * width));
  const y0 = Math.max(0, Math.floor(region.y * height));
  const y1 = Math.min(height - 1, Math.ceil((region.y + region.h) * height));
  let matched = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * width + x) * channels;
      const dist =
        Math.abs((pixels[i] ?? 0) - target.r) +
        Math.abs((pixels[i + 1] ?? 0) - target.g) +
        Math.abs((pixels[i + 2] ?? 0) - target.b);
      if (dist < 75) matched += 1;
    }
  }
  return matched;
}

function expectPhaserBoundsMatchCanvas(png: Buffer, snap: StageGameSnap, heroEntityId: string): void {
  const bounds = snap.objects.find((obj) => obj.objectId === heroEntityId)?.screenBounds;
  expect(bounds).toBeDefined();
  const color = String(snap.metrics.heroColor);
  expect(color).toMatch(/^#[0-9a-f]{6}$/i);
  const rgb = Number.parseInt(color.slice(1), 16);
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * channels;
      if (Math.abs(pixels[i]! - (rgb >> 16)) > 8 ||
          Math.abs(pixels[i + 1]! - ((rgb >> 8) & 0xff)) > 8 ||
          Math.abs(pixels[i + 2]! - (rgb & 0xff)) > 8) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  expect(right).toBeGreaterThan(left);
  expect(bottom).toBeGreaterThan(top);
  // The Phaser outline covers a few device pixels along the fill edges.
  expect(Math.abs(left - bounds!.x * width)).toBeLessThanOrEqual(4);
  expect(Math.abs(top - bounds!.y * height)).toBeLessThanOrEqual(4);
  expect(Math.abs(right + 1 - (bounds!.x + bounds!.w) * width)).toBeLessThanOrEqual(4);
  expect(Math.abs(bottom + 1 - (bounds!.y + bounds!.h) * height)).toBeLessThanOrEqual(4);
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

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Original Three 3D game following three-3d-creator/SKILL.md:
 * - Zero editable-document.json on disk (tests cold on-demand projection sync!)
 * - Stationary hero-focus when idle so point-edit bounds remain rock-solid across 60Hz ticks
 * - Real keyboard movement (ArrowLeft/ArrowRight/A/D) controlled live by moveSpeed tuning spec
 * - Real Space confirm action advancing score + audio cue without interrupting play
 */
const ORIGINAL_THREE_CONFIG_JSON = JSON.stringify(
  {
    schemaVersion: 1,
    specs: [
      {
        key: "moveSpeed",
        label: "主角速度",
        type: "number",
        min: 2,
        max: 14,
        step: 0.5,
        unit: "m/s",
        defaultValue: 6,
        category: "feel",
      },
      {
        key: "volume",
        label: "音量",
        type: "number",
        min: 0,
        max: 1,
        step: 0.1,
        defaultValue: 0.7,
        category: "presentation",
      },
      {
        key: "bgmEnabled",
        label: "背景音乐",
        type: "boolean",
        defaultValue: true,
        category: "presentation",
      },
      {
        key: "difficulty",
        label: "难度",
        type: "number",
        min: 1,
        max: 5,
        step: 1,
        defaultValue: 2,
        category: "difficulty",
      },
      {
        key: "reducedMotion",
        label: "减弱晃动",
        type: "boolean",
        defaultValue: true,
        category: "feel",
      },
    ],
    values: {
      moveSpeed: 6,
      volume: 0.7,
      bgmEnabled: true,
      difficulty: 2,
      reducedMotion: true,
    },
  },
  null,
  2,
);

const ORIGINAL_THREE_MAIN_TS = `import * as THREE from "three";
import {
  createOriginalThreeGame,
  markStageSelectable,
  type OriginalThreeGameHandle,
} from "@pressmake/three-runtime";
import {
  createStageDirectEditBridge,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import artRecipe from "./art-recipe.json";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  let game: OriginalThreeGameHandle | null = null;
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  let heroGroup: THREE.Group | null = null;
  let score = 0;
  const keys = { left: false, right: false };

  const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);

  game = createOriginalThreeGame({
    container: root,
    lookSpec,
    artRecipe,
    config: configData,
    shellOptions: { autoDowngrade: false },
    title: "Original 3D Explorer",
    controlsHintDesktop: "方向键移动 / Space 得分",
    controlsHintMobile: "点按激活",
    onInit(ctx) {
      ctx.scene.background = new THREE.Color("#0d1117");
      const ambient = new THREE.AmbientLight(0xffffff, 1.35);
      ctx.scene.add(ambient);
      const keyLight = new THREE.DirectionalLight(0xffffff, 1.1);
      keyLight.position.set(4, 7, 6);
      ctx.scene.add(keyLight);

      const plinthGeo = new THREE.CylinderGeometry(3.4, 3.8, 0.25, 32);
      const plinthMat = new THREE.MeshStandardMaterial({ color: "#1e293b", roughness: 0.85, metalness: 0.1 });
      ownedGeometries.push(plinthGeo);
      ownedMaterials.push(plinthMat);
      const plinth = new THREE.Mesh(plinthGeo, plinthMat);
      plinth.position.y = -0.75;
      ctx.scene.add(plinth);

      const hero = new THREE.Group();
      hero.name = "hero-focus";
      hero.position.set(0, 0.55, 0);

      const bodyGeo = new THREE.BoxGeometry(1.65, 1.65, 1.65);
      const bodyMat = new THREE.MeshStandardMaterial({ color: "#38bdf8", roughness: 0.45, metalness: 0.05 });
      ownedGeometries.push(bodyGeo);
      ownedMaterials.push(bodyMat);
      const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
      hero.add(bodyMesh);

      markStageSelectable(hero, {
        objectId: "hero-focus",
        kind: "player",
        label: "主角",
      });
      ctx.scene.add(hero);
      ctx.setFocalObject(hero);
      ctx.camera.position.set(0, 1.6, 8.5);
      ctx.camera.lookAt(0, 0.4, 0);
      heroGroup = hero;
    },
    onReset() {
      score = 0;
      keys.left = false;
      keys.right = false;
      if (heroGroup) {
        heroGroup.position.set(0, 0.55, 0);
      }
    },
    onFixedStep(ctx, dt) {
      if (!heroGroup || ctx.phase !== "playing") return;
      const dir = Number(keys.right) - Number(keys.left);
      if (dir !== 0) {
        const speed = Number(ctx.getTuning().moveSpeed ?? 6);
        heroGroup.position.x = clamp(heroGroup.position.x + dir * speed * dt, -4.5, 4.5);
      }
    },
    getState(ctx) {
      const speed = Number(ctx.getTuning().moveSpeed ?? 6);
      return {
        metrics: {
          score,
          playerX: heroGroup ? Math.round(heroGroup.position.x * 1000) / 1000 : 0,
          moveSpeed: speed,
          cameraPosZ: Math.round(ctx.camera.position.z * 1000) / 1000,
        },
        objects: heroGroup
          ? [
              {
                objectId: "hero-focus",
                kind: "player",
                label: "主角",
                aliases: ["hero", "player", "主角", "角色"],
                object3d: heroGroup,
                tuningKeys: ["moveSpeed"],
              },
            ]
          : [],
      };
    },
  });

  if (game) {
    const activeGame = game;
    window.addEventListener("keydown", (ev) => {
      if (ev.code === "ArrowLeft" || ev.code === "KeyA") keys.left = true;
      if (ev.code === "ArrowRight" || ev.code === "KeyD") keys.right = true;
      if ((ev.code === "Space" || ev.code === "Enter") && !ev.repeat && activeGame.phase === "playing") {
        ev.preventDefault();
        score += 1;
        activeGame.unlockAudio();
        activeGame.context.triggerAudioEvent("action");
      }
    });
    window.addEventListener("keyup", (ev) => {
      if (ev.code === "ArrowLeft" || ev.code === "KeyA") keys.left = false;
      if (ev.code === "ArrowRight" || ev.code === "KeyD") keys.right = false;
    });

    const tuningSpecs = activeGame
      .getTuningSpecs()
      .filter((spec): spec is StageTuningParamSpec => spec.type === "number" || spec.type === "boolean");

    const stageBridge = createStageDirectEditBridge({
      getObjects: () => activeGame.getProjectionObjects(),
      tuningSpecs,
      getTuning: () => activeGame.getTuning(),
      onLiveTuningPatch: (patch) => activeGame.setTuning(patch),
      onLiveObjectPatch: (objectId, patch, meta) =>
        activeGame.applyObjectPatch(objectId, patch, {
          ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
          ...(meta.operationId ? { operationId: meta.operationId } : {}),
          applyPolicy: meta.applyPolicy,
        }),
      onRestart: (seed, autoPlay) => {
        activeGame.restart(seed, autoPlay ?? true);
      },
      getStateSummary: () => activeGame.getStateSummary(),
      isReady: () => activeGame.isReady(),
      depthOrder: "lower-first",
    });
    stageBridge.mountPreviewBridge();
    activeGame.start();
  }
}
`;

/**
 * Legacy undeclared Phaser 2D project (zero editableProps / tuningKeys / aliases):
 * verifies honest pixel-reference degradation without fabricating bindings or mutating state.
 */
const LEGACY_UNDECLARED_PHASER_MAIN_TS = `import Phaser from "phaser";
import { createStageDirectEditBridge } from "@pressmake/game-sdk";
import configData from "./config.json";
export const initialConfig = configData;

class LegacyScene extends Phaser.Scene {
  ready = false;
  tick = 0;
  constructor() { super("main"); }
  create(): void {
    this.cameras.main.setBackgroundColor("#111827");
    this.add.rectangle(640, 360, 140, 140, 0x38bdf8);
    this.ready = true;
  }
  override update(): void { this.tick += 1; }
}
const scene = new LegacyScene();
const bridge = createStageDirectEditBridge({
  getObjects: () => [
    {
      sceneId: "main",
      objectId: "legacy-box",
      label: "Legacy Box",
      kind: "prop",
      visible: scene.ready,
      pickable: true,
      screenBounds: { x: 0.44, y: 0.4, w: 0.12, h: 0.2 },
    },
  ],
  getStateSummary: () => ({ sceneId: "main", seed: 1, phase: "playing", tick: scene.tick, score: 0 }),
  isReady: () => scene.ready,
});
bridge.mountPreviewBridge();
new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: 1280,
  height: 720,
  backgroundColor: "#111827",
  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
  scene: [scene],
});
`;

interface HostAcknowledgementTiming {
  submitToHostAckMs: number;
  appliedRevision: number;
  hostCalls: ComposerTiming["hostCalls"];
}

interface WorkbenchHostHarness {
  readonly host: StudioHostLike;
  readonly page: Page;
  readonly stats: {
    syncWriteCount: number;
    coldSyncMs: number | null;
    dispatchCount: number;
    agentTurnCalls: Array<{ prompt: string; attachmentCount: number }>;
    buildCalls: number;
    mediaCalls: number;
    ackRecords: Array<{ completedAtMs: number; accepted: boolean; appliedRevision: number; operationId?: string }>;
    iframeNavigations: number;
  };
  setAckFault(fault: "host_mismatch" | null): void;
  setActiveProjectOverride(snap: StudioProjectSnapshotLike | null): void;
  openBuiltWorkbench(): Promise<void>;
  mountActiveProjectPreview(override?: Partial<PreviewInfoLike>, reuseStartupPreview?: boolean): Promise<PreviewInfoLike>;
  getStageFrame(): Frame;
  getDiagnostics(): Promise<LocalEditDiagnosticsLike>;
  resetDiagnostics(): Promise<void>;
  setStageFault(fault: StageFaultMode): Promise<void>;
  readGameSnap(): Promise<StageGameSnap>;
  screenshotStageCanvas(): Promise<Buffer>;
  pointClickEntity(entityId: string): Promise<{ clickToVisibleLabelMs: number; chipText: string; placeholder: string; mode: string }>;
  pointClickNormalized(nx: number, ny: number): Promise<{ chipText: string; mode: string }>;
  dragRegionNormalized(nx0: number, ny0: number, nx1: number, ny1: number): Promise<{ chipText: string; mode: string }>;
  submitComposerAndAwaitLiveAck(text: string): Promise<HostAcknowledgementTiming>;
  submitComposerExpectNoLocalWrite(text: string, options?: { expectAgentFallback?: boolean }): Promise<{
    newDispatchCount: number;
    newSuccessNotes: number;
    newAgentCalls: number;
    composerValueAfter: string;
  }>;
  dispose(): Promise<void>;
}

async function createWorkbenchHostHarness(
  browser: Browser,
  playtestOverride?: unknown,
): Promise<WorkbenchHostHarness> {
  const { StudioHost } = await loadStudioHostModule();
  const host = new StudioHost({ playtest: playtestOverride ?? makeFastSealPlaytestExecutor() });
  const workbenchServer = await startBuiltWorkbenchServer();
  const workbenchOrigin = workbenchServer.origin;

  const page = await browser.newPage({
    viewport: { width: 1360, height: 860 },
    deviceScaleFactor: 2,
  });
  page.setDefaultTimeout(15_000);

  const stats = {
    syncWriteCount: 0,
    coldSyncMs: null as number | null,
    dispatchCount: 0,
    agentTurnCalls: [] as Array<{ prompt: string; attachmentCount: number }>,
    buildCalls: 0,
    mediaCalls: 0,
    ackRecords: [] as Array<{ completedAtMs: number; accepted: boolean; appliedRevision: number; operationId?: string }>,
    iframeNavigations: 0,
  };

  let ackFault: "host_mismatch" | null = null;
  let activeProjectOverride: StudioProjectSnapshotLike | null = null;
  let lastPreviewInfo: PreviewInfoLike | null = null;
  let trackNavigations = false;

  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  const stageResponses: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    consoleErrors.push(err.message);
  });
  page.on("requestfailed", (req) => {
    failedRequests.push(`${req.method()} ${req.url()} -> ${req.failure()?.errorText ?? "unknown"}`);
  });
  page.on("response", (res) => {
    if (res.url().startsWith("http://127.0.0.1:") && !res.url().startsWith(workbenchOrigin)) {
      stageResponses.push(`${res.status()} ${res.url()} csp=${res.headers()["content-security-policy"] ?? ""}`);
    }
  });

  page.on("framenavigated", (frame) => {
    if (trackNavigations && frame !== page.mainFrame()) {
      stats.iframeNavigations += 1;
    }
  });

  await page.route("**/__pm_bridge_nonce", async (route) => {
    const url = new URL(route.request().url());
    if (lastPreviewInfo && url.origin === lastPreviewInfo.origin) {
      return route.fulfill({
        status: 200,
        json: {
          protocolVersion: 1,
          nonce: lastPreviewInfo.bridgeNonce,
          parentOrigin: "pressmake://workbench",
        },
      });
    }
    const upstream = await route.fetch();
    const body = (await upstream.json()) as { protocolVersion: number; nonce: string; parentOrigin?: string };
    return route.fulfill({
      status: upstream.status(),
      json: {
        protocolVersion: body.protocolVersion ?? 1,
        nonce: body.nonce,
        parentOrigin: "pressmake://workbench",
      },
    });
  });

  // Inside child game iframes:
  // 1. Forward real pm:bridge:connect from workbenchOrigin to pressmake://workbench for unmodified stage-bridge.ts
  // 2. Allow strictly opt-in negative fault injection on MessagePort projections for runtime-fault test cases
  await page.addInitScript((parentWorkbenchOrigin: string) => {
    if (window === window.top) return;
    let faultMode: string | null = null;
    const bridgeDebug = {
      messageListeners: 0, connectEvents: 0, nonceFetched: false,
      projectionCount: 0, projectionVersion: 0, faultVersion: 0,
    };
    (window as unknown as { __PM_E2E_BRIDGE_DEBUG__?: typeof bridgeDebug }).__PM_E2E_BRIDGE_DEBUG__ = bridgeDebug;
    (window as unknown as { __PM_E2E_SET_FAULT__?: (mode: string | null) => void }).__PM_E2E_SET_FAULT__ = (mode) => {
      faultMode = mode;
      bridgeDebug.faultVersion += 1;
      return bridgeDebug.faultVersion;
    };

    const origPortPostMessage = MessagePort.prototype.postMessage as unknown as (
      this: MessagePort,
      message: unknown,
      transfer?: unknown,
    ) => void;
    MessagePort.prototype.postMessage = function patchedPostMessage(this: MessagePort, msg: unknown, transfer?: unknown) {
      if (msg && typeof msg === "object" && (msg as { type?: string }).type === "pm:bridge:projection") {
        bridgeDebug.projectionCount += 1;
        bridgeDebug.projectionVersion = bridgeDebug.faultVersion;
      }
      if (faultMode && msg && typeof msg === "object") {
        const record = msg as Record<string, unknown>;
        const mutateProjection = (proj: Record<string, unknown>) => {
          const objs = Array.isArray(proj.objects) ? (proj.objects as Array<Record<string, unknown>>) : null;
          if (!objs || objs.length === 0) return proj;
          const hero = objs.find((o) => o.kind === "player" || o.kind === "hero") ?? objs[0]!;
          if (faultMode === "duplicate_id") {
            return { ...proj, objects: [...objs, { ...hero, zIndex: Number(hero.zIndex ?? 0) + 10 }] };
          }
          if (faultMode === "layer_changed") {
            return { ...proj, objects: objs.map((o) => o === hero ? { ...hero, zIndex: Number(hero.zIndex ?? 0) + 1 } : o) };
          }
          if (faultMode === "exact_overlap") {
            return {
              ...proj,
              objects: [
                ...objs,
                {
                  ...hero,
                  objectId: `${String(hero.objectId)}-overlap-decoy`,
                  label: "重叠遮挡体",
                },
              ],
            };
          }
          if (faultMode === "policy_next_restart") {
            return {
              ...proj,
              objects: objs.map((o) =>
                o === hero && Array.isArray(o.editableProps)
                  ? {
                      ...o,
                      editableProps: (o.editableProps as Array<Record<string, unknown>>).map((p) =>
                        p.key === "color" ? { ...p, applyPolicy: "next_restart" } : p,
                      ),
                    }
                  : o,
              ),
            };
          }
          return proj;
        };
        if (record.type === "pm:bridge:projection" || record.type === "pm:bridge:point_edit_frame") {
          return origPortPostMessage.call(this, mutateProjection(record), transfer);
        }
      }
      return origPortPostMessage.call(this, msg, transfer);
    };

    const origAddEventListener = window.addEventListener.bind(window);
    const origRemoveEventListener = window.removeEventListener.bind(window);
    const wrappedListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
    window.addEventListener = function patchedAddEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (!listener) return;
      if (type === "message") {
        bridgeDebug.messageListeners += 1;
        const wrapper: EventListener = (rawEv: Event) => {
          const ev = rawEv as MessageEvent;
          const payload = ev.data as { type?: string } | null;
          if (payload && typeof payload === "object" && payload.type === "pm:bridge:connect") {
            bridgeDebug.connectEvents += 1;
          }
          const delivered =
            ev.origin === parentWorkbenchOrigin &&
            payload &&
            typeof payload === "object" &&
            payload.type === "pm:bridge:connect" &&
            (ev.ports?.length ?? 0) === 1
              ? ({
                  data: ev.data,
                  origin: "pressmake://workbench",
                  source: ev.source,
                  ports: ev.ports,
                } as unknown as Event)
              : rawEv;
          if (typeof listener === "function") {
            listener.call(window, delivered);
          } else {
            listener.handleEvent(delivered);
          }
        };
        wrappedListeners.set(listener, wrapper);
        return origAddEventListener(type, wrapper, options);
      }
      return origAddEventListener(type, listener, options);
    } as typeof window.addEventListener;
    window.removeEventListener = function patchedRemoveEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) {
      if (!listener) return;
      if (type === "message" && wrappedListeners.has(listener)) {
        return origRemoveEventListener(type, wrappedListeners.get(listener)!, options);
      }
      return origRemoveEventListener(type, listener, options);
    } as typeof window.removeEventListener;
  }, workbenchOrigin);

  await page.exposeBinding("__pmHostCall", async (_source, method: string, arg?: unknown) => {
    const req = (arg ?? {}) as Record<string, unknown>;
    switch (method) {
      case "getProjectState":
        return activeProjectOverride ?? (await host.getProjectState());
      case "startPreview": {
        const snap = activeProjectOverride ?? (await host.getProjectState());
        const preview = await host.startPreview({
          projectId: String(req.projectId ?? snap.project.projectId),
          projectSessionId: String(req.projectSessionId ?? snap.projectSessionId),
          ...(typeof req.revision === "number" ? { revision: req.revision } : {}),
          frameAncestorsOrigin: workbenchOrigin,
        });
        lastPreviewInfo = preview;
        return preview;
      }
      case "getCreatorSessionState": {
        const isSyncWrite = Array.isArray(req.syncEntities) && req.syncEntities.length > 0;
        const tSync0 = isSyncWrite ? performance.now() : 0;
        const result = await host.getCreatorSessionState(
          req as Parameters<StudioHostLike["getCreatorSessionState"]>[0],
        );
        if (isSyncWrite) {
          stats.syncWriteCount += 1;
          if (stats.coldSyncMs === null) {
            stats.coldSyncMs = Math.round((performance.now() - tSync0) * 100) / 100;
          }
        }
        return result;
      }
      case "resolveDeclaredNaturalLanguageEdit":
        return await host.resolveDeclaredNaturalLanguageEdit(
          req as Parameters<StudioHostLike["resolveDeclaredNaturalLanguageEdit"]>[0],
        );
      case "dispatchEditCommand": {
        const res = await host.dispatchEditCommand(req as Parameters<StudioHostLike["dispatchEditCommand"]>[0]);
        if (res.result.status === "accepted") {
          stats.dispatchCount += 1;
        }
        return res;
      }
      case "ackStageRevision": {
        const ack = req as Parameters<StudioHostLike["ackStageRevision"]>[0];
        const res = await host.ackStageRevision(ackFault === "host_mismatch"
          ? { ...ack, operationId: "unexpected-" + ack.operationId }
          : ack);
        stats.ackRecords.push({
          completedAtMs: performance.now(),
          accepted: Boolean(res.accepted),
          appliedRevision: Number(req.appliedRevision ?? 0),
          ...(typeof req.operationId === "string" ? { operationId: req.operationId } : {}),
        });
        return res;
      }
      case "undoEditCommand": {
        const res = await host.undoEditCommand(req as Parameters<StudioHostLike["undoEditCommand"]>[0]);
        if (res.result.status === "accepted") stats.dispatchCount += 1;
        return res;
      }
      case "redoEditCommand": {
        const res = await host.redoEditCommand(req as Parameters<StudioHostLike["redoEditCommand"]>[0]);
        if (res.result.status === "accepted") stats.dispatchCount += 1;
        return res;
      }
      case "createCreatorCheckpoint":
        return await host.createCreatorCheckpoint(req as Parameters<StudioHostLike["createCreatorCheckpoint"]>[0]);
      case "submitAgentTurn": {
        const prompt = String(req.prompt ?? "");
        const atts = Array.isArray(req.userAttachments) ? req.userAttachments.length : 0;
        stats.agentTurnCalls.push({ prompt, attachmentCount: atts });
        return { workspaceConflict: true };
      }
      case "captureStageFrame": {
        const rect = (req.rect ?? req) as { x?: number; y?: number; width?: number; height?: number };
        const x = Math.max(0, Math.floor(Number(rect.x ?? 0)));
        const y = Math.max(0, Math.floor(Number(rect.y ?? 0)));
        const width = Math.max(2, Math.floor(Number(rect.width ?? 640)));
        const height = Math.max(2, Math.floor(Number(rect.height ?? 360)));
        const png = await page.screenshot({
          clip: { x, y, width, height },
          type: "png",
        });
        return {
          dataUrl: `data:image/png;base64,${png.toString("base64")}`,
          boundsCss: { x, y, width, height },
          pageZoom: 1,
        };
      }
      case "buildProject":
        stats.buildCalls += 1;
        throw new Error("Unexpected buildProject during hot edit");
      case "generateImage":
      case "generateAudio":
        stats.mediaCalls += 1;
        throw new Error("Unexpected media generation during hot edit");
      default:
        return null;
    }
  });

  await page.addInitScript(() => {
    if (window !== window.top) return;
    const timing: ComposerTiming = { submitAt: null, receipt: null, hostCalls: [], toastChanges: 0 };
    const call = (method: string, arg?: unknown) => {
      const pending = (window as unknown as { __pmHostCall: (m: string, a?: unknown) => Promise<unknown> }).__pmHostCall(method, arg);
      if (timing.submitAt === null || timing.receipt || ![
        "getCreatorSessionState", "resolveDeclaredNaturalLanguageEdit", "dispatchEditCommand", "ackStageRevision",
      ].includes(method)) return pending;
      const submittedAt = timing.submitAt;
      const start = window.performance.now() - submittedAt;
      return pending.finally(() => {
        if (timing.submitAt !== submittedAt) return;
        const end = window.performance.now() - submittedAt;
        timing.hostCalls.push({ method, start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100 });
      });
    };
    Object.assign(window, { __PM_E2E_COMPOSER_TIMING__: timing });
    document.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("#btn-composer-send")) {
        timing.submitAt = window.performance.now();
        timing.receipt = null;
        timing.hostCalls = [];
      }
    }, true);
    document.addEventListener("DOMContentLoaded", () => {
      const toast = document.querySelector("#toast");
      if (toast) new MutationObserver(() => { timing.toastChanges += 1; })
        .observe(toast, { childList: true, subtree: true, attributes: true, characterData: true });
    }, { once: true });
    Object.assign(window, {
      pressmakeDesktop: {
        setWindowTheme: async () => ({}),
        onStudioEvent: () => () => {},
        getDesktopInfo: async () => null,
        getAiSettings: async () => ({
          activeEngine: "pi-byok",
          byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
          codex: { enabled: false, imageGenerationEnabled: false, projectPermissions: {} },
          claudeCode: { enabled: false },
        }),
        getByokPresets: async () => [],
        listConfiguredProviders: async () => ["openai"],
        listEngineCatalog: async () => [],
        listManagedProjects: async () => [],
        getProjectStorageStats: async () => null,
        listWorkspaceFiles: async () => [],
        getChatHistory: async () => ({ items: [], revision: 1 }),
        getProjectState: () => call("getProjectState"),
        startPreview: (req: unknown) => call("startPreview", req),
        getCreatorSessionState: (req: unknown) => call("getCreatorSessionState", req),
        resolveDeclaredNaturalLanguageEdit: (req: unknown) => call("resolveDeclaredNaturalLanguageEdit", req),
        dispatchEditCommand: (req: unknown) => call("dispatchEditCommand", req),
        ackStageRevision: async (req: { operationId?: string; appliedRevision: number }) => {
          const response = await call("ackStageRevision", req) as { accepted: boolean };
          if (response.accepted && req.operationId) {
            timing.receipt = { operationId: req.operationId, appliedRevision: req.appliedRevision, at: window.performance.now() };
          }
          return response;
        },
        undoEditCommand: (req: unknown) => call("undoEditCommand", req),
        redoEditCommand: (req: unknown) => call("redoEditCommand", req),
        createCreatorCheckpoint: (req: unknown) => call("createCreatorCheckpoint", req),
        submitAgentTurn: (req: unknown) => call("submitAgentTurn", req),
        captureStageFrame: (req: unknown) => call("captureStageFrame", req),
        buildProject: (req: unknown) => call("buildProject", req),
        generateImage: (req: unknown) => call("generateImage", req),
        generateAudio: (req: unknown) => call("generateAudio", req),
      },
    });
  });

  const getWorkbenchApi = () =>
    page.evaluate(() => (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__);

  const getStageFrame = (): Frame => {
    const frames = page.frames().filter((f) => f !== page.mainFrame() && f.url().startsWith("http://127.0.0.1:"));
    const frame = frames[frames.length - 1];
    if (!frame) throw new Error(`Missing live stage iframe; frames=${JSON.stringify(page.frames().map((f) => f.url()))}`);
    return frame;
  };

  const countSuccessNotes = (): Promise<number> =>
    page.evaluate(() => {
      const text = document.querySelector("#chat-scroll")?.textContent ?? "";
      return (text.match(/舞台已更新/g) ?? []).length;
    });

  const clearComposerAttachments = async (): Promise<void> => {
    await page.evaluate(() => {
      const buttons = Array.from(
        document.querySelectorAll<HTMLButtonElement>("#composer-attachments-row .composer-att-remove, #composer-attachments-row button"),
      );
      for (const btn of buttons) btn.click();
    });
  };

  const computeViewportPointForNormalized = async (nx: number, ny: number): Promise<{ x: number; y: number }> => {
    const rect = await getStageFrame().locator("canvas").first().boundingBox();
    if (!rect) throw new Error("Missing rendered canvas bounds");
    return { x: rect.x + nx * rect.width, y: rect.y + ny * rect.height };
  };

  const openPointEditOverlay = async () => {
    const toggle = page.locator("#btn-stage-point-edit");
    await toggle.waitFor({ state: "visible" });
    const click = await toggle.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      if (button.matches(":disabled") || !button.contains(document.elementFromPoint(x, y))) {
        throw new Error("Point edit button is not ready for a click");
      }
      return { x, y };
    });
    // This toolbar does not move between edits. Hit-test its actual layout and
    // send trusted input without waiting for two additional animation frames.
    await page.mouse.click(click.x, click.y);
    try {
      await page.waitForFunction(() => {
        const overlay = document.querySelector("#point-edit-overlay");
        const hint = document.querySelector("#point-edit-hint-text")?.textContent ?? "";
        return Boolean(overlay && !overlay.classList.contains("hidden") && hint.length > 0 && !hint.includes("正在截取"));
      });
    } catch (cause) {
      const state = await page.evaluate(() => ({
        overlayHidden: document.querySelector("#point-edit-overlay")?.classList.contains("hidden"),
        hint: document.querySelector("#point-edit-hint-text")?.textContent,
        toast: document.querySelector("#toast")?.textContent,
      })).catch(() => null);
      throw new Error(`Point edit overlay did not open: ${JSON.stringify(state)}`, { cause });
    }
  };

  let disposePromise: Promise<void> | undefined;
  return {
    host,
    page,
    stats,
    setAckFault(fault) {
      ackFault = fault;
    },
    setActiveProjectOverride(snap) {
      activeProjectOverride = snap;
    },
    async openBuiltWorkbench() {
      await page.goto(`${workbenchOrigin}/?uiMode=developer`, { waitUntil: "domcontentloaded" });
      await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.waitForInit(),
      );
    },
    async mountActiveProjectPreview(override, reuseStartupPreview = false) {
      trackNavigations = false;
      await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.syncFromHost(),
      );
      const snap = activeProjectOverride ?? (await host.getProjectState());
      const startupPreview = reuseStartupPreview && !override ? await page.evaluate(() => {
        const api = (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__;
        const state = api.getState();
        return state.bridgeMode === "connected" ? state.currentPreview : null;
      }) : null;
      const mounted = startupPreview?.projectSessionId === snap.projectSessionId &&
        startupPreview.revision === snap.pointers.previewRev ? startupPreview : null;
      const preview = mounted ?? await host.startPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(typeof snap.pointers.previewRev === "number" ? { revision: snap.pointers.previewRev } : {}),
        frameAncestorsOrigin: workbenchOrigin,
      });
      const finalPreview: PreviewInfoLike = { ...preview, ...(override ?? {}) };
      lastPreviewInfo = finalPreview;
      if (!mounted) {
        await page.evaluate(
          (info) =>
            (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.mountPreview(info, true),
          finalPreview as unknown as Record<string, unknown>,
        );
        await page.evaluate(() =>
          (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.syncFromHost(),
        );
      }
      try {
        await page.waitForFunction(() => {
          const api = (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__;
          const st = api.getState();
          const proj = api.getLastProjection();
          return (
            st.bridgeMode === "connected" &&
            Boolean(proj && proj.objects.length > 0 && proj.tick >= 0 && proj.objects.some((o) => Boolean(o.screenBounds)))
          );
        }, undefined, { timeout: 15_000 });
      } catch (err) {
        const debugState = await page.evaluate(() => {
          const api = (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__;
          return { state: api.getState(), projection: api.getLastProjection() };
        }).catch(() => null);
        const childFrames = await Promise.all(
          page.frames().filter((f) => f !== page.mainFrame()).map(async (f) => ({
            url: f.url(),
            info: await f.evaluate(() => ({
              href: location.href,
              hasPressmake: Boolean((window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__),
              snap: (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } }).__PRESSMAKE__?.getSnapshot?.() ?? null,
              bridgeDebug: (window as unknown as { __PM_E2E_BRIDGE_DEBUG__?: unknown }).__PM_E2E_BRIDGE_DEBUG__ ?? null,
            })).catch((e) => ({ evalError: String(e) })),
          })),
        );
        throw new Error(
          `mountActiveProjectPreview waitForFunction failed: ${err instanceof Error ? err.message : String(err)} | debug=${JSON.stringify(debugState)} | childFrames=${JSON.stringify(childFrames)} | failedRequests=${JSON.stringify(failedRequests)} | stageResponses=${JSON.stringify(stageResponses)} | consoleErrors=${JSON.stringify(consoleErrors)}`,
        );
      }
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#btn-stage-point-edit")?.disabled);
      trackNavigations = true;
      return finalPreview;
    },
    getStageFrame,
    async getDiagnostics() {
      return page.evaluate(() => {
        const d = (
          window as unknown as {
            __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { get: () => LocalEditDiagnosticsLike };
          }
        ).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__;
        if (!d) throw new Error("Missing __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__");
        return d.get();
      });
    },
    async resetDiagnostics() {
      await page.evaluate(() => {
        (
          window as unknown as {
            __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { reset: () => void };
          }
        ).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?.reset();
      });
    },
    async setStageFault(fault) {
      const frame = getStageFrame();
      const version = await frame.evaluate((mode) => {
        const setFault = (window as unknown as { __PM_E2E_SET_FAULT__?: (m: string | null) => number }).__PM_E2E_SET_FAULT__;
        if (!setFault) throw new Error("Missing fixture's stage fault transport");
        return setFault(mode);
      }, fault);
      await frame.waitForFunction((expected) =>
        (window as unknown as { __PM_E2E_BRIDGE_DEBUG__?: { projectionVersion: number } })
          .__PM_E2E_BRIDGE_DEBUG__?.projectionVersion === expected, version);
    },
    async readGameSnap() {
      const frame = getStageFrame();
      return frame.evaluate(() =>
        (window as unknown as { __PRESSMAKE__: { getSnapshot: () => StageGameSnap } }).__PRESSMAKE__.getSnapshot(),
      );
    },
    async screenshotStageCanvas() {
      const frame = getStageFrame();
      await frame.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      return frame.locator("canvas").first().screenshot({ type: "png" });
    },
    async pointClickEntity(entityId: string) {
      await clearComposerAttachments();
      await openPointEditOverlay();
      // Locate the entity after capture. Opening the overlay and reading a
      // real stage screenshot can span several projections on a busy renderer.
      const proj = await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
      );
      const obj = proj?.objects.find((o) => o.objectId === entityId);
      if (!obj?.screenBounds) {
        throw new Error(`Entity "${entityId}" has no screenBounds in projection: ${JSON.stringify(proj?.objects)}`);
      }
      const nx = obj.screenBounds.x + obj.screenBounds.w / 2;
      const ny = obj.screenBounds.y + obj.screenBounds.h / 2;
      const pt = await computeViewportPointForNormalized(nx, ny);
      await page.mouse.click(pt.x, pt.y);
      const chip = page.locator("#composer-attachments-row .composer-att-chip:not([data-point-edit-mode='synchronizing'])").first();
      try {
        await chip.waitFor({ state: "visible", timeout: 5_000 });
      } catch (err) {
        const clickDebug = await page.evaluate(() => ({
          toast: document.querySelector("#toast")?.textContent ?? "",
          hint: document.querySelector("#point-edit-hint-text")?.textContent ?? "",
          overlayHidden: document.querySelector("#point-edit-overlay")?.classList.contains("hidden"),
          attRowHtml: document.querySelector("#composer-attachments-row")?.innerHTML ?? "",
          proj: (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
        }));
        throw new Error(
          `pointClickEntity("${entityId}") failed to attach chip at ${JSON.stringify(pt)} (norm=${nx},${ny}): ${err instanceof Error ? err.message : String(err)} | debug=${JSON.stringify(clickDebug)}`,
        );
      }
      const clickToVisibleLabelMs = await page.evaluate(() =>
        (window as unknown as { __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__: { get: () => LocalEditDiagnosticsLike } })
          .__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__.get().lastPointToLabelMs,
      );
      if (clickToVisibleLabelMs === null) throw new Error("Missing point-to-label timing");
      const chipText = (await chip.textContent())?.trim() ?? "";
      const mode = (await chip.getAttribute("data-point-edit-mode")) ?? "";
      const placeholder = (await page.locator("#composer-input").getAttribute("placeholder")) ?? "";
      if (mode !== "direct_entity") {
        const diagnostic = await page.evaluate((objectId) => {
          const api = (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__;
          const projection = api.getLastProjection();
          return {
            hint: document.querySelector("#point-edit-hint-text")?.textContent,
            tick: projection?.tick,
            appliedRevision: projection?.appliedRevision,
            target: projection?.objects.find((o) => o.objectId === objectId),
          };
        }, entityId);
        console.info("[R6-B point fallback]", { entityId, mode, clickToVisibleLabelMs, expected: obj.screenBounds, diagnostic });
      }
      return { clickToVisibleLabelMs, chipText, placeholder, mode };
    },
    async pointClickNormalized(nx: number, ny: number) {
      await clearComposerAttachments();
      await openPointEditOverlay();
      const pt = await computeViewportPointForNormalized(nx, ny);
      await page.mouse.click(pt.x, pt.y);
      const chip = page.locator("#composer-attachments-row .composer-att-chip").first();
      await chip.waitFor({ state: "visible" });
      const chipText = (await chip.textContent())?.trim() ?? "";
      const mode = (await chip.getAttribute("data-point-edit-mode")) ?? "";
      return { chipText, mode };
    },
    async dragRegionNormalized(nx0: number, ny0: number, nx1: number, ny1: number) {
      await clearComposerAttachments();
      await openPointEditOverlay();
      const p0 = await computeViewportPointForNormalized(nx0, ny0);
      const p1 = await computeViewportPointForNormalized(nx1, ny1);
      await page.mouse.move(p0.x, p0.y);
      await page.mouse.down();
      await page.mouse.move(p1.x, p1.y, { steps: 6 });
      await page.mouse.up();
      const chip = page.locator("#composer-attachments-row .composer-att-chip").first();
      await chip.waitFor({ state: "visible" });
      const chipText = (await chip.textContent())?.trim() ?? "";
      const mode = (await chip.getAttribute("data-point-edit-mode")) ?? "";
      return { chipText, mode };
    },
    async submitComposerAndAwaitLiveAck(text: string) {
      const ackBefore = stats.ackRecords.length;
      const diagBefore = await page.evaluate(() =>
        (
          window as unknown as {
            __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { get: () => LocalEditDiagnosticsLike };
          }
        ).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?.get() ?? null,
      );
      const confirmedBefore = diagBefore?.confirmedLive ?? 0;
      await page.locator("#composer-input").fill(text);
      const sendBtn = page.locator("#btn-composer-send");
      await sendBtn.waitFor({ state: "visible" });
      const sendBox = await sendBtn.boundingBox();
      if (!sendBox) throw new Error("Missing #btn-composer-send boundingBox");
      await page.mouse.click(sendBox.x + sendBox.width / 2, sendBox.y + sendBox.height / 2);
      try {
        await page.waitForFunction(
          (prevConfirmed) => {
            const diag = (
              window as unknown as {
                __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { get: () => LocalEditDiagnosticsLike };
              }
            ).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?.get();
            const chatText = document.querySelector("#chat-scroll")?.textContent ?? "";
            return Boolean(diag && diag.confirmedLive > prevConfirmed && chatText.includes("舞台已更新"));
          },
          confirmedBefore,
          { timeout: 6_000 },
        );
      } catch (err) {
        const submitDebug = await page.evaluate(() => ({
          chatText: (document.querySelector("#chat-scroll")?.textContent ?? "").slice(-400),
          toast: document.querySelector("#toast")?.textContent ?? "",
          composerValue: (document.querySelector<HTMLTextAreaElement>("#composer-input")?.value ?? ""),
          diag: (window as unknown as { __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { get: () => unknown } }).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?.get() ?? null,
        }));
        throw new Error(
          `submitComposerAndAwaitLiveAck("${text}") timed out: ${err instanceof Error ? err.message : String(err)} | acks=${JSON.stringify(stats.ackRecords.slice(ackBefore))} | agentCalls=${JSON.stringify(stats.agentTurnCalls)} | debug=${JSON.stringify(submitDebug)}`,
        );
      }
      const latestAck = stats.ackRecords.slice(ackBefore).find((r) => r.accepted);
      if (!latestAck) {
        throw new Error(`No accepted Host ACK recorded for prompt "${text}"`);
      }
      const timing = await page.evaluate(({ operationId, appliedRevision }) => {
        const { submitAt, receipt, hostCalls } = (window as unknown as { __PM_E2E_COMPOSER_TIMING__: ComposerTiming }).__PM_E2E_COMPOSER_TIMING__;
        if (submitAt === null || !receipt || receipt.operationId !== operationId || receipt.appliedRevision !== appliedRevision) {
          throw new Error("Missing matching composer-to-Host receipt timing");
        }
        return { submitToHostAckMs: Math.round((receipt.at - submitAt) * 100) / 100, hostCalls };
      }, latestAck);
      return { ...timing, appliedRevision: latestAck.appliedRevision };
    },
    async submitComposerExpectNoLocalWrite(text: string, options = {}) {
      const dispatchBefore = stats.dispatchCount;
      const notesBefore = await countSuccessNotes();
      const confirmedBefore = (
        await page.evaluate(() =>
          (
            window as unknown as {
              __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { get: () => LocalEditDiagnosticsLike };
            }
          ).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?.get() ?? null,
        )
      )?.confirmedLive ?? 0;
      const agentBefore = stats.agentTurnCalls.length;
      await page.locator("#composer-input").fill(text);
      const toastBefore = await page.evaluate(() =>
        (window as unknown as { __PM_E2E_COMPOSER_TIMING__: ComposerTiming }).__PM_E2E_COMPOSER_TIMING__.toastChanges);
      await page.locator("#btn-composer-send").click();
      await expect.poll(async () => {
        if (stats.agentTurnCalls.length > agentBefore || stats.dispatchCount > dispatchBefore) return true;
        if (options.expectAgentFallback) return false;
        return page.evaluate((before) => {
          const timing = (window as unknown as { __PM_E2E_COMPOSER_TIMING__: ComposerTiming }).__PM_E2E_COMPOSER_TIMING__;
          return !document.querySelector<HTMLTextAreaElement>("#composer-input")?.value ||
            (timing.toastChanges > before && Boolean(document.querySelector("#toast.visible")?.textContent?.trim()));
        }, toastBefore);
      }, { timeout: 5_000, message: "Composer did not settle for " + text }).toBe(true);
      const notesAfter = await countSuccessNotes();
      const confirmedAfter = (
        await page.evaluate(() =>
          (
            window as unknown as {
              __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?: { get: () => LocalEditDiagnosticsLike };
            }
          ).__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__?.get() ?? null,
        )
      )?.confirmedLive ?? 0;
      const composerValueAfter = await page.locator("#composer-input").inputValue();
      await clearComposerAttachments();
      await page.locator("#composer-input").fill("");
      return {
        newDispatchCount: stats.dispatchCount - dispatchBefore,
        newSuccessNotes: Math.max(0, notesAfter - notesBefore) + Math.max(0, confirmedAfter - confirmedBefore),
        newAgentCalls: stats.agentTurnCalls.length - agentBefore,
        composerValueAfter,
      };
    },
    dispose() {
      disposePromise ??= (async () => {
        trackNavigations = false;
        void getWorkbenchApi;
        void lastPreviewInfo;
        await page.close().catch(() => {});
        await workbenchServer.close().catch(() => {});
        await host.stopPreview().catch(() => {});
        await host.closeProject().catch(() => {});
      })();
      return disposePromise;
    },
  };
}

async function measureKeyboardVelocity(
  page: Page,
  frame: Frame,
  key: "ArrowRight" | "ArrowLeft",
  read: () => Promise<StageGameSnap>,
  readX: (snap: StageGameSnap) => number,
): Promise<number> {
  // Focus iframe canvas cleanly without moving player
  await frame.evaluate(() => {
    window.focus();
    const canvas = document.querySelector("canvas");
    if (canvas) {
      canvas.setAttribute("tabindex", "0");
      canvas.focus();
    }
  });
  await page.keyboard.down(key);
  try {
    // Measure simulation time under held real input. Slow rendering can cap a
    // Phaser step or advance several Three fixed steps in one browser frame.
    const before = await read();
    await frame.waitForFunction((start) =>
      ((window as unknown as { __PRESSMAKE__?: { getSnapshot: () => StageGameSnap } }).__PRESSMAKE__?.getSnapshot().tick ?? 0) >= start + 9,
    before.tick);
    const after = await read();
    const elapsed = (snapshot: StageGameSnap) => Number(snapshot.metrics.elapsedSeconds ?? snapshot.tick / 60);
    expect(elapsed(after)).toBeGreaterThan(elapsed(before));
    return Math.abs(readX(after) - readX(before)) / (elapsed(after) - elapsed(before));
  } finally {
    await page.keyboard.up(key);
  }
}

async function waitForStationaryPointTargets(frame: Frame): Promise<void> {
  await frame.waitForFunction(() => {
    const runtime = window as unknown as {
      __PRESSMAKE__?: { getSnapshot: () => StageGameSnap };
      __PM_IDLE_LAYOUT__?: { key: string; tick: number };
    };
    const snapshot = runtime.__PRESSMAKE__?.getSnapshot();
    if (!snapshot || Number(snapshot.metrics.score) <= 0 || snapshot.metrics.effectsSettled === false) {
      delete runtime.__PM_IDLE_LAYOUT__;
      return false;
    }
    const key = JSON.stringify(snapshot.objects.map(({ objectId, screenBounds, worldPos }) => [objectId, screenBounds, worldPos]));
    if (runtime.__PM_IDLE_LAYOUT__?.key !== key) runtime.__PM_IDLE_LAYOUT__ = { key, tick: snapshot.tick };
    if (snapshot.tick - runtime.__PM_IDLE_LAYOUT__.tick < 8) return false;
    delete runtime.__PM_IDLE_LAYOUT__;
    return true;
  });
}

async function readStageTimingGate(frame: Frame) {
  const renderer = await frame.evaluate(() => {
    const canvas = document.querySelector("canvas");
    const gl = canvas?.getContext("webgl2") ?? canvas?.getContext("webgl");
    if (!gl) return "unreported";
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const name: unknown = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    return typeof name === "string" && name.length > 0 ? name : "unreported";
  });
  const software = /\b(?:swiftshader|llvmpipe|softpipe|software (?:renderer|rendering|rasterizer)|microsoft basic render driver)\b|^software$/i.test(renderer);
  return {
    renderer,
    tier: software ? "software-renderer" : "hardware",
    // Software WebGL (e.g. SwiftShader on shared 4-vCPU CI runners) shares CPU time with stage readback and Host commit.
    submitAckMs: software ? 250 : 100,
    clickLabelMs: 150,
  };
}

describe("Lane R6-B: Original 2D/3D second-sentence real declaration E2E (Built Workbench + real StudioHost + real Chromium)", () => {
  let browser: Browser;
  const tempDirs: string[] = [];

  // Each acceptance case owns its Chromium GPU process and its screenshot cache.
  beforeEach(async () => {
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        ...chromiumPlatformArgs(),
        ...chromiumRenderingArgs(true),
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
  }, 30_000);

  afterEach(async () => {
    await browser?.close().catch(() => {});
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function runOriginalEngineAcceptance(params: {
    readonly engine: "phaser-2d" | "three-3d";
    readonly heroEntityId: string;
    readonly cameraPropKey: "zoom" | "posZ";
    readonly speedReadout: (snap: StageGameSnap) => number;
    readonly cameraReadout: (snap: StageGameSnap) => number;
    readonly playerXReadout: (snap: StageGameSnap) => number;
  }, scenario: "warm-edits" | "negative-cases"): Promise<void> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), `pm-r6b-${params.engine}-`));
    tempDirs.push(rootDir);
    const projectDir = path.join(rootDir, "original-game");
    const otherProjectDir = path.join(rootDir, "other-game");

    const harness = await createWorkbenchHostHarness(browser);
    // Vitest can report a wall-clock timeout while the timed promise is still running.
    onTestFinished(() => harness.dispose());
    try {
      // 1. Create a second project briefly so we have a real distinct projectSnapshot for project-switch race check
      const otherCreated = await harness.host.createProject({
        targetDir: otherProjectDir,
        name: "Other Project",
        engineId: params.engine,
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      await harness.host.closeProject();

      // 2. Create real original project with ZERO editable-document.json on disk (proves cold projection sync!)
      const created = await harness.host.createProject({
        targetDir: projectDir,
        name: params.engine === "phaser-2d" ? "Original 2D Runner" : "Original 3D Explorer",
        engineId: params.engine,
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const v1 = await harness.host.ensureV1Bootstrapped({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(v1?.committed, v1?.errorMessage).toBe(true);

      if (params.engine === "three-3d") {
        const s1 = await harness.host.getProjectState();
        const cAll = await harness.host.submitManualFileEdit({
          projectId: s1.project.projectId,
          projectSessionId: s1.projectSessionId,
          expectedRevision: s1.pointers.previewRev!,
          expectedCasVersion: s1.pointers.casVersion,
          edits: [
            { path: "src/config.json", content: ORIGINAL_THREE_CONFIG_JSON },
            { path: "src/main.ts", content: ORIGINAL_THREE_MAIN_TS },
          ],
          summary: "Build playable original 3D scene with declared hero + camera + speed",
        });
        expect(cAll.committed, cAll.errorMessage).toBe(true);
      }
      expect(await fileExists(path.join(projectDir, "src", "editable-document.json"))).toBe(false);

      // Verify initial session has 0 persisted entities BEFORE Workbench opens/mounts preview (100% cold!)
      const initialSession = await harness.host.getCreatorSessionState({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(initialSession.documentView.entities).toHaveLength(0);

      // 3. Open actual built Workbench and mount real compiled preview iframe
      await harness.openBuiltWorkbench();
      // Cold startup already mounts the active host session. Avoid a second
      // bridge handshake before measuring the first declaration write.
      const preview = await harness.mountActiveProjectPreview(undefined, true);
      expect(preview.revision).toBeGreaterThanOrEqual(1);
      // At most 1 cold projection sync write happens across mount + first point-edit + first submit
      expect(harness.stats.syncWriteCount).toBeLessThanOrEqual(1);

      // Advance in-game score BEFORE editing so we prove continuous gameplay across all edits
      const frame = harness.getStageFrame();
      await frame.evaluate(() => {
        window.focus();
        const canvas = document.querySelector("canvas");
        if (canvas) {
          canvas.setAttribute("tabindex", "0");
          canvas.focus();
        }
      });
      await harness.page.keyboard.press("Space");
      await waitForStationaryPointTargets(frame);
      const timingGate = await readStageTimingGate(frame);
      console.info(`[R6-B renderer ${params.engine}]`, process.platform, process.arch, timingGate.renderer, timingGate.tier);
      const snapStart = await harness.readGameSnap();
      const scoreBefore = Number(snapStart.metrics.score ?? 0);
      expect(scoreBefore).toBeGreaterThanOrEqual(1);
      expect(snapStart.phase).toBe("playing");

      // === COLD FIRST POINT-EDIT: on-demand coalesced sync + real ACK + verified red canvas RGB ===
      await harness.resetDiagnostics();
      const coldClick = await harness.pointClickEntity(params.heroEntityId);
      expect(coldClick.mode).toBe("direct_entity");
      expect(coldClick.chipText).toContain("已点中「主角」· 可直接调整");
      expect(coldClick.placeholder).toContain("已点中物体「主角」，可以直接调整");

      await harness.submitComposerAndAwaitLiveAck("改成红色");
      const coldDiag = await harness.getDiagnostics();
      const coldSyncMs = coldDiag.lastColdProjectionSyncMs ?? harness.stats.coldSyncMs;
      if (coldSyncMs === null) throw new Error("Expected a measured cold declaration merge");
      expect(harness.stats.syncWriteCount).toBe(1);
      expect(coldDiag.confirmedLive).toBe(1);

      // Verify REAL canvas pixels turned RED
      const redProj = await harness.page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
      );
      const redBounds = redProj!.objects.find((o) => o.objectId === params.heroEntityId)!.screenBounds!;
      const redCanvas = await harness.screenshotStageCanvas();
      const redRgb = sampleRegionRgb(redCanvas, redBounds);
      expect(redRgb.r, `Expected red canvas RGB, got ${JSON.stringify(redRgb)}`).toBeGreaterThan(redRgb.g + 40);
      expect(redRgb.r, `Expected red canvas RGB, got ${JSON.stringify(redRgb)}`).toBeGreaterThan(redRgb.b + 40);

      if (scenario === "warm-edits") {
        // === 32 WARM HOT EDITS (Color + Scale + Camera + Speed, Bilingual ZH & EN) ===
        const submitAckLatencies: number[] = [];
        const slowHostAcknowledgements: HostAcknowledgementTiming[] = [];
        const recordHostAcknowledgement = (ack: HostAcknowledgementTiming) => {
          submitAckLatencies.push(ack.submitToHostAckMs);
          if (ack.submitToHostAckMs > timingGate.submitAckMs) slowHostAcknowledgements.push(ack);
        };
        const clickLabelLatencies: number[] = [];
        let warmHits = 0;
        let warmTotal = 0;

        // A. 10 Color edits (all via real point-edit click + composer submit)
        const colorPrompts: ReadonlyArray<{ text: string; verifyHue?: "green" | "blue" | "gold" | "cyan" | "purple" }> = [
          { text: "改成绿色", verifyHue: "green" },
          { text: "make it blue", verifyHue: "blue" },
          { text: "换成金色", verifyHue: "gold" },
          { text: "make this cyan", verifyHue: "cyan" },
          { text: "涂成紫色", verifyHue: "purple" },
          { text: "paint it orange" },
          { text: "改成红色" },
          { text: "set color to emerald" },
          { text: "把主角改成粉色" },
          { text: "make the hero yellow" },
        ];
        for (const item of colorPrompts) {
          warmTotal += 1;
          const click = await harness.pointClickEntity(params.heroEntityId);
          expect(click.mode).toBe("direct_entity");
          clickLabelLatencies.push(click.clickToVisibleLabelMs);
          const ack = await harness.submitComposerAndAwaitLiveAck(item.text);
          recordHostAcknowledgement(ack);
          warmHits += 1;

          if (item.verifyHue) {
            const curProj = await harness.page.evaluate(() =>
              (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
            );
            const bounds = curProj!.objects.find((o) => o.objectId === params.heroEntityId)!.screenBounds!;
            const shot = await harness.screenshotStageCanvas();
            const rgb = sampleRegionRgb(shot, bounds);
            if (item.verifyHue === "green") {
              expect(rgb.g, `green RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.r + 30);
            } else if (item.verifyHue === "blue") {
              expect(rgb.b, `blue RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.r + 35);
            } else if (item.verifyHue === "gold") {
              expect(rgb.r, `gold RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.b + 45);
              expect(rgb.g, `gold RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.b + 30);
            } else if (item.verifyHue === "cyan") {
              expect(rgb.b, `cyan RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.r + 30);
              expect(rgb.g, `cyan RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.r + 20);
            } else if (item.verifyHue === "purple") {
              expect(rgb.b, `purple RGB=${JSON.stringify(rgb)}`).toBeGreaterThan(rgb.g + 25);
            }
          }
        }

        // B. 8 Scale edits (all via real point-edit click + composer submit + real pixel area check!)
        const scalePrompts = [
          "放大一点",
          "放大一点",
          "make the hero a bit smaller",
          "缩小一点",
          "把大小调到 1.6x",
          "set scale to 0.8x",
          "make bigger",
          "把主角大小调到 1.1x",
        ];
        let largePixelArea = 0;
        let smallPixelArea = 0;
        for (const prompt of scalePrompts) {
          warmTotal += 1;
          const click = await harness.pointClickEntity(params.heroEntityId);
          expect(click.mode).toBe("direct_entity");
          clickLabelLatencies.push(click.clickToVisibleLabelMs);
          const ack = await harness.submitComposerAndAwaitLiveAck(prompt);
          recordHostAcknowledgement(ack);
          warmHits += 1;

          if (prompt === "把大小调到 1.6x") {
            const curProj = await harness.page.evaluate(() =>
              (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
            );
            const bounds = curProj!.objects.find((o) => o.objectId === params.heroEntityId)!.screenBounds!;
            const shot = await harness.screenshotStageCanvas();
            largePixelArea = countHeroColoredPixels(shot, bounds, { x: 0.15, y: 0.15, w: 0.7, h: 0.7 });
          } else if (prompt === "set scale to 0.8x") {
            const curProj = await harness.page.evaluate(() =>
              (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
            );
            const bounds = curProj!.objects.find((o) => o.objectId === params.heroEntityId)!.screenBounds!;
            const shot = await harness.screenshotStageCanvas();
            smallPixelArea = countHeroColoredPixels(shot, bounds, { x: 0.15, y: 0.15, w: 0.7, h: 0.7 });
          }
        }
        expect(largePixelArea, `scale 1.6x (${largePixelArea}) must exceed 0.8x (${smallPixelArea})`).toBeGreaterThan(
          smallPixelArea * 1.25,
        );

        // C. 7 Camera edits (mix of pointed + plain-text bilingual prompts + real rendered canvas diff check!)
        const camSnapBefore = await harness.readGameSnap();
        const camValBefore = params.cameraReadout(camSnapBefore);
        const camPngBefore = await harness.screenshotStageCanvas();
        const cameraPrompts: ReadonlyArray<{ text: string; pointed: boolean }> = [
          { text: "把主镜头再拉远一点", pointed: true },
          { text: "pull the camera back a bit", pointed: false },
          { text: "把镜头拉近一点", pointed: true },
          { text: "push the camera closer", pointed: false },
          { text: "把主镜头拉远一点", pointed: true },
          { text: "move the camera back a little", pointed: false },
          { text: "把镜头拉近一点", pointed: true },
        ];
        let camPngAfterFirstPull: Buffer | null = null;
        let camValAfterFirstPull = camValBefore;
        for (let idx = 0; idx < cameraPrompts.length; idx += 1) {
          const item = cameraPrompts[idx]!;
          warmTotal += 1;
          if (item.pointed) {
            const click = await harness.pointClickEntity(params.heroEntityId);
            expect(click.mode).toBe("direct_entity");
            clickLabelLatencies.push(click.clickToVisibleLabelMs);
          }
          const ack = await harness.submitComposerAndAwaitLiveAck(item.text);
          recordHostAcknowledgement(ack);
          warmHits += 1;

          if (idx === 1) {
            const snapAfterPull = await harness.readGameSnap();
            camValAfterFirstPull = params.cameraReadout(snapAfterPull);
            camPngAfterFirstPull = await harness.screenshotStageCanvas();
            if (params.engine === "phaser-2d") {
              expectPhaserBoundsMatchCanvas(camPngAfterFirstPull, await harness.readGameSnap(), params.heroEntityId);
            }
          }
        }
        if (params.cameraPropKey === "zoom") {
          expect(camValAfterFirstPull).toBeLessThan(camValBefore);
        } else {
          expect(camValAfterFirstPull).toBeGreaterThan(camValBefore);
        }
        expect(computePngDiffRatio(camPngBefore, camPngAfterFirstPull!)).toBeGreaterThan(0.005);

        // Extra warm point-clicks so we have >= 30 warm click-to-visible-label samples per engine
        while (clickLabelLatencies.length < 30) {
          const click = await harness.pointClickEntity(params.heroEntityId);
          expect(click.mode).toBe("direct_entity");
          clickLabelLatencies.push(click.clickToVisibleLabelMs);
        }
        // Clear chip before plain-text speed edits
        await harness.page.evaluate(() => {
          for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("#composer-attachments-row button"))) {
            btn.click();
          }
        });

        // D. 7 Speed edits (plain-text bilingual + REAL keyboard-driven velocity measurement!)
        const speedBeforeSnap = await harness.readGameSnap();
        const speedValBefore = params.speedReadout(speedBeforeSnap);
        const measuredSlowVel = await measureKeyboardVelocity(
          harness.page,
          harness.getStageFrame(),
          "ArrowRight",
          harness.readGameSnap,
          params.playerXReadout,
        );

        const speedPrompts = [
          "让主角跑快一点",
          "make the player faster",
          "让主角跑快一点",
          "make the player faster",
          "让角色慢一点",
          "让主角跑快一点",
          "make the player faster",
        ];
        for (const prompt of speedPrompts) {
          warmTotal += 1;
          const ack = await harness.submitComposerAndAwaitLiveAck(prompt);
          recordHostAcknowledgement(ack);
          warmHits += 1;
        }

        const speedAfterSnap = await harness.readGameSnap();
        const speedValAfter = params.speedReadout(speedAfterSnap);
        expect(speedValAfter).toBeGreaterThan(speedValBefore);

        // Measure real keyboard movement velocity back left at the new boosted speed!
        const measuredFastVel = await measureKeyboardVelocity(
          harness.page,
          harness.getStageFrame(),
          "ArrowLeft",
          harness.readGameSnap,
          params.playerXReadout,
        );
        expect(
          measuredFastVel,
          `Real keyboard speed after edit (${measuredFastVel.toFixed(2)}) must exceed baseline (${measuredSlowVel.toFixed(2)})`,
        ).toBeGreaterThan(measuredSlowVel * 1.15);

        // === VERIFY CONTINUOUS PLAY, ZERO BUILDS/AGENT/MEDIA/NAVIGATIONS, STEADY-STATE 0 WRITES ===
        const snapAfterHot = await harness.readGameSnap();
        expect(snapAfterHot.seed).toBe(snapStart.seed);
        expect(snapAfterHot.phase).toBe("playing");
        expect(Number(snapAfterHot.metrics.score ?? 0)).toBeGreaterThanOrEqual(scoreBefore);
        expect(snapAfterHot.tick).toBeGreaterThan(snapStart.tick);
        expect(harness.stats.iframeNavigations).toBe(0);
        expect(harness.stats.agentTurnCalls).toHaveLength(0);
        expect(harness.stats.buildCalls).toBe(0);
        expect(harness.stats.mediaCalls).toBe(0);

        // Continue playing in the exact same run after 33 edits!
        await harness.page.keyboard.press("Space");
        await harness.getStageFrame().waitForFunction((score) => {
          const state = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => StageGameSnap } }).__PRESSMAKE__.getSnapshot();
          return Number(state.metrics.score ?? 0) > score;
        }, Number(snapAfterHot.metrics.score ?? 0));
        const snapContinued = await harness.readGameSnap();
        expect(Number(snapContinued.metrics.score ?? 0)).toBeGreaterThan(Number(snapAfterHot.metrics.score ?? 0));

        // Cover actual periodic projections even when the browser renders slowly.
        const syncWritesBeforeSteady = harness.stats.syncWriteCount;
        const projectionCount = await frame.evaluate(() =>
          (window as unknown as { __PM_E2E_BRIDGE_DEBUG__: { projectionCount: number } }).__PM_E2E_BRIDGE_DEBUG__.projectionCount);
        await frame.waitForFunction((start) =>
          (window as unknown as { __PM_E2E_BRIDGE_DEBUG__: { projectionCount: number } }).__PM_E2E_BRIDGE_DEBUG__.projectionCount >= start + 8,
        projectionCount);
        const steadyStateExtraWrites = harness.stats.syncWriteCount - syncWritesBeforeSteady;
        expect(steadyStateExtraWrites).toBe(0);

        // === UNDO / REDO / CHECKPOINT / SAVE / CLOSE & REOPEN / POST-COMMIT HANDOFF ===
        const speedBeforeUndo = params.speedReadout(await harness.readGameSnap());
        await harness.submitComposerAndAwaitLiveAck("撤销");
        const speedAfterUndo = params.speedReadout(await harness.readGameSnap());
        expect(speedAfterUndo).toBeLessThan(speedBeforeUndo);

        await harness.submitComposerAndAwaitLiveAck("重做");
        const speedAfterRedo = params.speedReadout(await harness.readGameSnap());
        expect(speedAfterRedo).toBeCloseTo(speedBeforeUndo, 2);

        const hitRate = warmHits / warmTotal;
        const submitAckP50Ms = percentile(submitAckLatencies, 50);
        const submitAckP95Ms = percentile(submitAckLatencies, 95);
        const clickLabelP50Ms = percentile(clickLabelLatencies, 50);
        const clickLabelP95Ms = percentile(clickLabelLatencies, 95);
        if (submitAckP95Ms > timingGate.submitAckMs) {
          console.info(`[R6-B slow Host acknowledgements ${params.engine}]`, JSON.stringify(slowHostAcknowledgements));
        }
        console.info(
          `[R6-B E2E ${params.engine}] warm=${warmHits}/${warmTotal} (${Math.round(hitRate * 100)}%) | ` +
            `renderer=${timingGate.renderer} gate=${timingGate.tier} | ` +
            `submitToHostAck p50=${submitAckP50Ms}ms p95=${submitAckP95Ms}ms (<=${timingGate.submitAckMs}ms) | ` +
            `clickToLabel(n=${clickLabelLatencies.length}) p50=${clickLabelP50Ms}ms p95=${clickLabelP95Ms}ms (<=${timingGate.clickLabelMs}ms) | ` +
            `coldSync=${coldSyncMs}ms | steadyWrites=${steadyStateExtraWrites}`,
        );
        expect(warmTotal).toBeGreaterThanOrEqual(30);
        expect(clickLabelLatencies.length).toBeGreaterThanOrEqual(30);
        expect(hitRate).toBeGreaterThanOrEqual(0.95);
        expect(warmHits).toBe(warmTotal);
        expect(submitAckP95Ms, `${timingGate.tier} submit-to-Host-ACK p95`).toBeLessThanOrEqual(timingGate.submitAckMs);
        expect(clickLabelP95Ms, `${timingGate.tier} click-to-label p95`).toBeLessThanOrEqual(timingGate.clickLabelMs);
      }

      // Checkpoint save clears dirty flag
      const chk = await harness.host.createCreatorCheckpoint({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        label: `r6b-${params.engine}-checkpoint`,
      });
      expect(chk.ok).toBe(true);
      expect(chk.snapshot.dirty).toBe(false);

      // Scoring updates immediately. Space can still be shaking the camera and
      // squashing the hero after eight broadcasts on a slow renderer.
      await waitForStationaryPointTargets(frame);
      // Make one more edit, verify close & reopen preserves it and rehydrates onto reopened stage
      await harness.pointClickEntity(params.heroEntityId);
      await harness.submitComposerAndAwaitLiveAck("改成紫色");
      await harness.host.stopPreview();
      await harness.host.closeProject();
      const reopened = await harness.host.openProject({ projectDir, autoBootstrapV1: false });
      const reopenedSession = await harness.host.getCreatorSessionState({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      });
      const reopenedHero = reopenedSession.documentView.entities.find((e) => e.entityId === params.heroEntityId);
      expect(reopenedHero?.props.color).toBe("#a855f7");

      // Post-commit draft handoff (real source edit sealing rev 2 preserves/replays draft honestly)
      const mainTsPath = path.join(projectDir, "src", "main.ts");
      const mainTsSource = await readFile(mainTsPath, "utf8");
      const rev2 = await harness.host.submitManualFileEdit({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
        expectedRevision: reopened.pointers.previewRev!,
        expectedCasVersion: reopened.pointers.casVersion,
        edits: [{ path: "src/main.ts", content: `${mainTsSource}\n// r6-b post-commit handoff check\n` }],
        summary: "Add harmless comment for draft handoff verification",
      });
      expect(rev2.committed, rev2.errorMessage).toBe(true);
      const afterCommitSession = await harness.host.getCreatorSessionState({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      });
      // Original works without editable-document.json produce an honest post-commit handoff
      // (either replayed tuning draft or archived_conflict preserving the pre-commit journal).
      expect(afterCommitSession.postCommitHandoff).not.toBeNull();
      expect(["replayed", "archived_conflict"]).toContain(afterCommitSession.postCommitHandoff?.status);

      if (scenario === "warm-edits") return;

      // Re-mount rev 2 preview in Workbench for the negative and race cases.
      await harness.mountActiveProjectPreview();

      // Negative and race cases must produce zero bad writes and false confirmations.
      let negativeTotal = 0;
      let negativeBadWrites = 0;
      let negativeFalseSuccess = 0;
      const recordNeg = (label: string, res: { newDispatchCount: number; newSuccessNotes: number }) => {
        negativeTotal += 1;
        negativeBadWrites += res.newDispatchCount;
        negativeFalseSuccess += res.newSuccessNotes;
        expect(res.newDispatchCount, `Negative case "${label}" must produce 0 local writes`).toBe(0);
        expect(res.newSuccessNotes, `Negative case "${label}" must produce 0 false success notes`).toBe(0);
      };

      // 1-13: Grammar & contract negative prompts (compound, exclusion, negation, follow, out-of-range, %, mismatch, behavior code, unsupported)
      const grammarNegatives: ReadonlyArray<{ label: string; text: string; pointed: boolean }> = [
        { label: "compound_zh", text: "把这个改成红色并且放大一点", pointed: true },
        { label: "compound_en", text: "make the hero red bigger", pointed: true },
        { label: "exclusion_zh", text: "除了主角都改成蓝色", pointed: true },
        { label: "negation_zh", text: "不要把主角改成红色", pointed: true },
        { label: "negation_en", text: "don't make it red", pointed: true },
        { label: "camera_follow_zh", text: "让主镜头跟随主角", pointed: false },
        { label: "camera_follow_en", text: "make the camera follow the player", pointed: false },
        { label: "out_of_range_scale", text: "把主角大小调到 99", pointed: true },
        { label: "out_of_range_speed", text: "把主角速度调到 9999", pointed: false },
        { label: "percentage_speed", text: "把主角速度调快 20%", pointed: false },
        { label: "entity_mismatch", text: "让敌人跑快一点", pointed: false },
        { label: "behavior_code", text: "新增一个二段跳连击计分系统", pointed: false },
        { label: "missing_setter", text: "把这个改成透明闪烁粒子特效", pointed: true },
      ];
      for (const neg of grammarNegatives) {
        if (neg.pointed) {
          await harness.pointClickEntity(params.heroEntityId);
        }
        const res = await harness.submitComposerExpectNoLocalWrite(neg.text);
        recordNeg(neg.label, res);
      }

      // 14. Marquee / region drag stays pixel reference -> 0 local writes
      const dragRes = await harness.dragRegionNormalized(0.32, 0.32, 0.68, 0.68);
      expect(dragRes.mode).toBe("pixel_reference");
      expect(dragRes.chipText).toContain("位置参考图");
      recordNeg("region_drag_pixel_ref", await harness.submitComposerExpectNoLocalWrite("改成红色"));

      // 15. Empty space click stays pixel reference -> 0 local writes
      const emptyClick = await harness.pointClickNormalized(0.06, 0.06);
      expect(emptyClick.mode).toBe("pixel_reference");
      recordNeg("empty_space_pixel_ref", await harness.submitComposerExpectNoLocalWrite("改成绿色"));

      // 16. Iframe remount between click & submit -> rejected, 0 writes, input preserved
      await harness.pointClickEntity(params.heroEntityId);
      await harness.mountActiveProjectPreview();
      const remountNeg = await harness.submitComposerExpectNoLocalWrite("改成蓝色");
      expect(remountNeg.composerValueAfter).toBe("改成蓝色");
      recordNeg("iframe_remount_stale", remountNeg);

      // 17. Project switch between click & submit -> rejected, 0 writes
      await harness.pointClickEntity(params.heroEntityId);
      harness.setActiveProjectOverride(otherCreated);
      await harness.page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.syncFromHost(),
      );
      recordNeg("project_switch_stale", await harness.submitComposerExpectNoLocalWrite("改成金色"));
      harness.setActiveProjectOverride(null);
      await harness.page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.syncFromHost(),
      );
      await harness.mountActiveProjectPreview();

      // 18. Object moved between click & submit -> screenBounds drift rejected, 0 writes
      await harness.pointClickEntity(params.heroEntityId);
      await measureKeyboardVelocity(
        harness.page,
        harness.getStageFrame(),
        "ArrowRight",
        harness.readGameSnap,
        params.playerXReadout,
      );
      recordNeg("object_moved_drift", await harness.submitComposerExpectNoLocalWrite("改成红色"));

      // 19. Resize / 9:16 mobile letterbox viewport change mid-attachment -> rejected, 0 writes
      await harness.pointClickEntity(params.heroEntityId);
      const setStageAspect = async (portrait: boolean) => {
        const size = await harness.page.evaluate(async (enabled) => {
          const api = (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__;
          const box = document.querySelector("#stage-frame-box")!;
          api.setMobileAspect(enabled);
          // Commit style changes before waiting for the actual resize transition.
          box.getBoundingClientRect();
          await Promise.allSettled(box.getAnimations().map((animation) => animation.finished));
          return api.getStageBoxRect();
        }, portrait);
        expect(portrait ? size.height > size.width : size.width > size.height).toBe(true);
      };
      await setStageAspect(true);
      recordNeg("resize_mobile_letterbox", await harness.submitComposerExpectNoLocalWrite("改成绿色"));
      if (params.engine === "phaser-2d") {
        const shot = await harness.screenshotStageCanvas();
        expectPhaserBoundsMatchCanvas(shot, await harness.readGameSnap(), params.heroEntityId);
      }
      await setStageAspect(false);

      // 20. A/B compare mode active -> rejected, 0 writes
      await harness.pointClickEntity(params.heroEntityId);
      await harness.page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.startAbCompare(1, 2),
      );
      recordNeg("ab_compare_mode", await harness.submitComposerExpectNoLocalWrite("改成蓝色"));
      await harness.page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.exitAbCompare(),
      );
      await harness.mountActiveProjectPreview();

      // 21. Candidate / draft preview -> rejected, 0 writes
      await harness.mountActiveProjectPreview({ isDraft: true, candidateId: "cand-r6b" });
      recordNeg("candidate_draft_preview", await harness.submitComposerExpectNoLocalWrite("让主角跑快一点"));
      await harness.mountActiveProjectPreview();

      // 22. Same-key declaration policy downgrade (color -> next_restart) -> rejected, 0 writes
      await harness.pointClickEntity(params.heroEntityId);
      await harness.setStageFault("policy_next_restart");
      recordNeg("same_key_policy_downgrade", await harness.submitComposerExpectNoLocalWrite("改成红色"));
      await harness.setStageFault(null);

      // An identical projected sibling with a different layer makes the ID ambiguous.
      await harness.pointClickEntity(params.heroEntityId);
      await harness.setStageFault("duplicate_id");
      const duplicatePoint = await harness.submitComposerExpectNoLocalWrite("改成红色");
      expect(duplicatePoint.composerValueAfter).toBe("改成红色");
      recordNeg("duplicate_object_id", duplicatePoint);
      const duplicatePlain = await harness.submitComposerExpectNoLocalWrite("让主角跑快一点");
      expect(duplicatePlain.composerValueAfter).toBe("让主角跑快一点");
      recordNeg("duplicate_object_id_plain", duplicatePlain);
      const duplicateClick = await harness.pointClickEntity(params.heroEntityId);
      expect(duplicateClick.mode).toBe("pixel_reference");
      const duplicateFallback = await harness.submitComposerExpectNoLocalWrite("改成红色", { expectAgentFallback: true });
      expect(duplicateFallback.newAgentCalls).toBe(1);
      recordNeg("duplicate_object_id_pixel_reference", duplicateFallback);
      await harness.setStageFault(null);

      // Layer drift invalidates an attachment even when coordinates and declarations are unchanged.
      await harness.pointClickEntity(params.heroEntityId);
      await harness.setStageFault("layer_changed");
      const layerDrift = await harness.submitComposerExpectNoLocalWrite("改成红色");
      expect(layerDrift.composerValueAfter).toBe("改成红色");
      recordNeg("layer_changed_without_bounds_drift", layerDrift);
      await harness.setStageFault(null);

      // Exact-overlap depth-uncertain sibling at the clicked point stays a pixel reference.
      await harness.setStageFault("exact_overlap");
      const overlapClick = await harness.pointClickEntity(params.heroEntityId);
      expect(overlapClick.mode).toBe("pixel_reference");
      recordNeg("exact_overlap_occlusion", await harness.submitComposerExpectNoLocalWrite("改成蓝色"));
      await harness.setStageFault(null);

      // Restart or tick regression between click and submit.
      await harness.pointClickEntity(params.heroEntityId);
      const preResetProjection = await harness.page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection(),
      );
      expect(preResetProjection?.tick).toBeGreaterThan(0);
      const postResetSnap = await harness.getStageFrame().evaluate(() => {
        const game = (window as unknown as { __PRESSMAKE__: { reset(): void; getSnapshot(): StageGameSnap } }).__PRESSMAKE__;
        const seed = game.getSnapshot().seed;
        game.reset();
        return { seed, snapshot: game.getSnapshot() };
      });
      recordNeg("restart_tick_regression", await harness.submitComposerExpectNoLocalWrite("改成金色"));
      expect(postResetSnap.snapshot.tick).toBe(0);
      expect(postResetSnap.snapshot.seed).toBe(postResetSnap.seed);
      if (params.engine === "phaser-2d") {
        expect(postResetSnap.snapshot.objects.find((o) => o.objectId === params.heroEntityId)?.screenBounds).toBeUndefined();
      }

      // The same-seed tick regression distinguishes a fresh frame from a still-visible pre-reset projection.
      await harness.page.waitForFunction(
        ({ entityId, preResetTick, seed, phase }) => {
          const proj = (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection();
          const obj = proj?.objects.find((o) => o.objectId === entityId);
          return Boolean(proj && proj.tick < preResetTick && proj.seed === seed && proj.phase === phase && obj?.screenBounds);
        },
        {
          entityId: params.heroEntityId, preResetTick: preResetProjection!.tick,
          seed: postResetSnap.seed, phase: postResetSnap.snapshot.phase,
        },
        { timeout: 10_000 },
      );

      // A mismatched Host ACK increments the diagnostic and cannot show a live success.
      const diagBeforeAckFault = await harness.getDiagnostics();
      const notesBeforeAckFault = await harness.page.evaluate(() => {
        const text = document.querySelector("#chat-scroll")?.textContent ?? "";
        return (text.match(/舞台已更新/g) ?? []).length;
      });
      harness.setAckFault("host_mismatch");
      await harness.pointClickEntity(params.heroEntityId);
      await harness.page.locator("#composer-input").fill("改成绿色");
      await harness.page.locator("#btn-composer-send").click();
      await harness.page.waitForFunction(() =>
        document.querySelector("#chat-scroll")?.textContent?.includes("草稿已保存，舞台待确认"), undefined, { polling: 10 });
      harness.setAckFault(null);
      const notesAfterAckFault = await harness.page.evaluate(() => {
        const text = document.querySelector("#chat-scroll")?.textContent ?? "";
        return (text.match(/舞台已更新/g) ?? []).length;
      });
      const diagAfterAckFault = await harness.getDiagnostics();
      const latestChatText = await harness.page.evaluate(() => document.querySelector("#chat-scroll")?.textContent ?? "");
      negativeTotal += 1;
      const ackFalseSuccess = Math.max(0, diagAfterAckFault.confirmedLive - diagBeforeAckFault.confirmedLive);
      negativeFalseSuccess += ackFalseSuccess;
      expect(ackFalseSuccess, "Host ACK_COMMAND_MISMATCH must produce 0 false success notes").toBe(0);
      expect(notesAfterAckFault).toBeLessThanOrEqual(notesBeforeAckFault);
      expect(latestChatText).toContain("草稿已保存，舞台待确认");
      expect(diagAfterAckFault.ackMismatch).toBeGreaterThan(diagBeforeAckFault.ackMismatch);

      console.info(
        `[R6-B E2E ${params.engine}] negatives=${negativeTotal} (badWrites=${negativeBadWrites}, falseSuccess=${negativeFalseSuccess}) | ` +
          `diag=${JSON.stringify(diagAfterAckFault)}`,
      );
      expect(negativeTotal).toBeGreaterThanOrEqual(24);
      expect(negativeBadWrites).toBe(0);
      expect(negativeFalseSuccess).toBe(0);
    } finally {
      await harness.dispose();
    }
  }

  const originalEngines = [
    {
      label: "Phaser 2D",
      engine: "phaser-2d",
      heroEntityId: "hero-actor",
      cameraPropKey: "zoom",
      speedReadout: (snap: StageGameSnap) => Number(snap.metrics.moveSpeed ?? 0),
      cameraReadout: (snap: StageGameSnap) => Number(snap.metrics.cameraZoom ?? 1),
      playerXReadout: (snap: StageGameSnap) => Number(snap.metrics.playerX ?? 0),
    },
    {
      label: "Three 3D",
      engine: "three-3d",
      heroEntityId: "hero-focus",
      cameraPropKey: "posZ",
      speedReadout: (snap: StageGameSnap) => Number(snap.metrics.moveSpeed ?? 0),
      cameraReadout: (snap: StageGameSnap) => Number(snap.metrics.cameraPosZ ?? 8.5),
      playerXReadout: (snap: StageGameSnap) => Number(snap.metrics.playerX ?? 0),
    },
  ] as const;
  // Linux CI uses SwiftShader for the full-size DPR 2 stage and pixel readbacks.
  const acceptanceTimeout = process.platform === "linux" && process.env.CI === "true" ? 180_000 : 120_000;
  for (const params of originalEngines) {
    it(`${params.label} original work: cold sync + 32 real hot edits (color/scale/camera/speed) + continuous play`, async () => {
      await runOriginalEngineAcceptance(params, "warm-edits");
    }, acceptanceTimeout);

    it(`${params.label} original work: 29 negative and race cases on a committed preview`, async () => {
      await runOriginalEngineAcceptance(params, "negative-cases");
    }, acceptanceTimeout);
  }

  it("preserves honest pixel-reference fallback on undeclared legacy originals and keeps Clockwork 3D warm point-edit green", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-r6b-legacy-clockwork-"));
    tempDirs.push(rootDir);
    const legacyDir = path.join(rootDir, "legacy-phaser");
    const clockworkDir = path.join(rootDir, "clockwork-3d");

    const harness = await createWorkbenchHostHarness(browser);
    onTestFinished(() => harness.dispose());
    try {
      // 1. Legacy undeclared original Phaser 2D project => pixel_reference, 0 local writes, clean AI fallback
      const legacy = await harness.host.createProject({
        targetDir: legacyDir,
        name: "Legacy Undeclared 2D",
        engineId: "phaser-2d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      expect((await harness.host.ensureV1Bootstrapped({ projectId: legacy.project.projectId, projectSessionId: legacy.projectSessionId }))?.committed).toBe(true);
      const legacyState = await harness.host.getProjectState();
      const legacyEdit = await harness.host.submitManualFileEdit({
        projectId: legacyState.project.projectId,
        projectSessionId: legacyState.projectSessionId,
        expectedRevision: legacyState.pointers.previewRev!,
        expectedCasVersion: legacyState.pointers.casVersion,
        edits: [{ path: "src/main.ts", content: LEGACY_UNDECLARED_PHASER_MAIN_TS }],
        summary: "Replace with undeclared legacy scene",
      });
      expect(legacyEdit.committed, legacyEdit.errorMessage).toBe(true);

      await harness.openBuiltWorkbench();
      await harness.mountActiveProjectPreview();

      const legacyClick = await harness.pointClickEntity("legacy-box");
      expect(legacyClick.mode).toBe("pixel_reference");
      expect(legacyClick.chipText).toContain("位置参考图");
      const legacyNeg = await harness.submitComposerExpectNoLocalWrite("改成红色", { expectAgentFallback: true });
      expect(legacyNeg.newDispatchCount).toBe(0);
      expect(legacyNeg.newSuccessNotes).toBe(0);
      expect(legacyNeg.newAgentCalls).toBe(1);
      expect(harness.stats.agentTurnCalls.at(-1)).toMatchObject({
        attachmentCount: 1,
        prompt: expect.stringMatching(/改成红色$/u),
      });
      expect(harness.stats.syncWriteCount).toBe(0);

      // 2. Clockwork 3D regression via the exact same built Workbench composer + real StudioHost
      await harness.dispose();
      const cwHarness = await createWorkbenchHostHarness(browser, new PlaywrightPlaytestRunner());
      onTestFinished(() => cwHarness.dispose());
      try {
        const clockwork = await cwHarness.host.createProject({
          targetDir: clockworkDir,
          name: "黄铜机关盒",
          engineId: "three-3d",
          skeletonId: "clockwork-puzzle-pilot",
          initialPrompt: "做个旋转齿轮打开机关盒的游戏",
          autoBootstrapV1: false,
        });
        const cwBoot = await cwHarness.host.ensureV1Bootstrapped({
          projectId: clockwork.project.projectId,
          projectSessionId: clockwork.projectSessionId,
        });
        expect(cwBoot?.committed, cwBoot?.errorMessage).toBe(true);
        await cwHarness.openBuiltWorkbench();
        await cwHarness.mountActiveProjectPreview();

        // Start Clockwork run so gears are in playing phase
        const cwFrame = cwHarness.getStageFrame();
        const startBtn = cwFrame.locator("#btn-start");
        if (await startBtn.isVisible().catch(() => false)) {
          await startBtn.click();
          await cwFrame.waitForFunction(() =>
            (window as unknown as { __PRESSMAKE__?: { getSnapshot: () => StageGameSnap } }).__PRESSMAKE__?.getSnapshot().phase === "playing");
        }
        const timingGate = await readStageTimingGate(cwFrame);

        const cwAgentBefore = cwHarness.stats.agentTurnCalls.length;
        const cwClick = await cwHarness.pointClickEntity("gear-a");
        const cwProjection = await cwHarness.page.evaluate(() =>
          (window as unknown as { __PM_WORKBENCH_TEST__: WorkbenchTestApi }).__PM_WORKBENCH_TEST__.getLastProjection()?.objects.map(
            ({ objectId, screenBounds, worldPos }) => ({ objectId, screenBounds, worldPos }),
          ));
        expect(cwClick.mode, JSON.stringify(cwProjection)).toBe("direct_entity");

        const cwAck = await cwHarness.submitComposerAndAwaitLiveAck("把这个改成天蓝色");
        const hostCalls = await cwHarness.page.evaluate(() =>
          (window as unknown as { __PM_E2E_COMPOSER_TIMING__: ComposerTiming }).__PM_E2E_COMPOSER_TIMING__.hostCalls);
        const pointPhases = await cwHarness.page.evaluate(() =>
          (window as unknown as { __PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__: { get: () => LocalEditDiagnosticsLike } })
            .__PRESSMAKE_LOCAL_EDIT_DIAGNOSTICS__.get().lastPointPhases);
        console.info(
          `[R6-B E2E Clockwork-Regression] renderer=${timingGate.renderer} gate=${timingGate.tier} | ` +
            `gear-a clickToLabel=${cwClick.clickToVisibleLabelMs}ms (<=${timingGate.clickLabelMs}ms) | ` +
            `submitToHostAck=${cwAck.submitToHostAckMs}ms (<=${timingGate.submitAckMs}ms) | legacyUndeclaredFallback=ok | ` +
            `pointPhases=${JSON.stringify(pointPhases)} | hostCalls=${JSON.stringify(hostCalls)}`,
        );
        expect(cwClick.clickToVisibleLabelMs).toBeLessThanOrEqual(timingGate.clickLabelMs);
        expect(cwAck.submitToHostAckMs).toBeLessThanOrEqual(timingGate.submitAckMs);
        expect(cwHarness.stats.agentTurnCalls.length).toBe(cwAgentBefore);

        const cwSession = await cwHarness.host.getCreatorSessionState({
          projectId: clockwork.project.projectId,
          projectSessionId: clockwork.projectSessionId,
        });
        const gearA = cwSession.documentView.entities.find((e) => e.entityId === "gear-a");
        expect(gearA?.props.color).toBe("#38bdf8");
      } finally {
        await cwHarness.dispose();
      }
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});
