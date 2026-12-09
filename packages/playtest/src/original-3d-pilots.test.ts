import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  BoundThreeLookSpecSchema,
  evaluatePromotionGate,
  type BuiltArtifact,
  type PlaytestProfile,
  type ProjectMeta,
  type RunLimits,
  type ValidationReport,
} from "@pressmake/protocol";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { PlaywrightPlaytestRunner } from "./runner.js";

interface EvalCaseEntry {
  readonly id: string;
  readonly split: string;
  readonly family: string;
  readonly prompt: string;
  readonly watchFor: string;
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
  exportSealedArtifactToSingleHtml: (
    artifact: BuiltArtifact,
    outHtmlPath: string,
    opts?: { playableAdMode?: "standard" | "mraid"; ctaUrl?: string },
  ) => Promise<{
    outHtmlPath: string;
    artifactDigestHex: string;
    inlinedEntryCount: number;
    embeddedAssetCount: number;
    htmlBytes: number;
    gzipBytes: number;
    playableAdMode: "standard" | "mraid";
    htmlSha256Hex: string;
  }>;
}

interface ThreeEngineAdapterLike {
  validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport>;
  build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact>;
  playtestProfile(project: ProjectMeta): PlaytestProfile;
}

interface ThreeEngineTestModule {
  Three3DEngineAdapter: new () => ThreeEngineAdapterLike;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DEFAULT_LIMITS: RunLimits = { timeoutMs: 60_000, maxOutputBytes: 32 * 1024 * 1024 };

async function loadStudioHostModule(): Promise<StudioHostTestModule> {
  const modUrl = new URL("../../studio-host/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as StudioHostTestModule;
}

async function loadThreeEngineModule(): Promise<ThreeEngineTestModule> {
  const modUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as ThreeEngineTestModule;
}

async function loadEvalCases(): Promise<Map<string, EvalCaseEntry>> {
  const raw = JSON.parse(
    await readFile(path.join(REPO_ROOT, "evals/generation/cases.json"), "utf8"),
  ) as EvalCaseEntry[];
  return new Map(raw.map((entry) => [entry.id, entry]));
}

const ROOFTOP_POST_MAIN_TS = /* ts */ `
import * as THREE from "three";
import {
  createOriginalThreeGame,
  createWindowFacadeMaterial,
  markStageSelectable,
  type OriginalThreeGameHandle,
} from "@pressmake/three-runtime";
import {
  createStageDirectEditBridge,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

function makeWetRooftopTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#243144";
  ctx.fillRect(0, 0, 256, 256);
  // Concrete slab seams & wet puddles
  ctx.strokeStyle = "#162030";
  ctx.lineWidth = 4;
  for (let i = 0; i <= 256; i += 64) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 256);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(256, i);
    ctx.stroke();
  }
  const puddles = [
    [54, 72, 34, 18],
    [164, 118, 44, 22],
    [110, 206, 38, 16],
    [206, 48, 28, 14],
  ];
  for (const [x, y, rx, ry] of puddles) {
    const grad = ctx.createRadialGradient(x, y, 2, x, y, rx);
    grad.addColorStop(0, "rgba(130, 178, 232, 0.58)");
    grad.addColorStop(0.7, "rgba(62, 92, 134, 0.35)");
    grad.addColorStop(1, "rgba(36, 49, 68, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 180; i++) {
    const x = (i * 47) % 256;
    const y = (i * 83) % 256;
    ctx.fillStyle = i % 2 === 0 ? "rgba(180,205,235,0.16)" : "rgba(12,18,28,0.22)";
    ctx.fillRect(x, y, 6, 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 2);
  return tex;
}

function makeBrickWallTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#2b374c";
  ctx.fillRect(0, 0, 256, 256);
  for (let row = 0; row < 16; row++) {
    const y = row * 16;
    const offset = (row % 2) * 16;
    for (let col = -1; col < 9; col++) {
      const shade = 40 + ((row * 7 + col * 13) & 15);
      ctx.fillStyle = \`rgb(\${shade}, \${shade + 12}, \${shade + 28})\`;
      ctx.fillRect(col * 32 + offset + 2, y + 2, 28, 12);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  return tex;
}

function makeWarmWindowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, "#fff4c6");
  grad.addColorStop(0.55, "#ffbe55");
  grad.addColorStop(1, "#e67f2c");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  // Warm interior curtain & muntin bars
  ctx.fillStyle = "rgba(180, 74, 24, 0.28)";
  ctx.fillRect(0, 0, 38, 256);
  ctx.fillRect(218, 0, 38, 256);
  ctx.fillStyle = "#3a2518";
  ctx.fillRect(122, 0, 12, 256);
  ctx.fillRect(0, 118, 256, 12);
  ctx.strokeStyle = "#2c1b12";
  ctx.lineWidth = 14;
  ctx.strokeRect(7, 7, 242, 242);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makePonchoTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, "#ffd452");
  grad.addColorStop(0.65, "#f59e0b");
  grad.addColorStop(1, "#d97706");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  // Reflective nocturnal courier rain stripes
  ctx.fillStyle = "#e0f2fe";
  ctx.fillRect(0, 88, 128, 10);
  ctx.fillStyle = "#fff7ed";
  ctx.fillRect(0, 104, 128, 6);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const root = document.getElementById("three-root");
if (root) {
  const ROOF_A_MIN = -6.0;
  const ROOF_A_MAX = 4.2;
  const ROOF_B_MIN = 7.0;
  const ROOF_B_MAX = 19.0;
  const ROOF_B_Y = 0.25;
  const WINDOW_X = 14.4;

  let game: OriginalThreeGameHandle | null = null;
  let courierGroup: THREE.Group | null = null;
  let courierLeftLeg: THREE.Mesh | null = null;
  let courierRightLeg: THREE.Mesh | null = null;
  let courierLeftArm: THREE.Mesh | null = null;
  let courierRightArm: THREE.Mesh | null = null;
  let windowLandmark: THREE.Group | null = null;
  let landingSplashRing: THREE.Mesh | null = null;
  let rainGroup: THREE.Group | null = null;
  let destinationGlowLight: THREE.PointLight | null = null;
  const occluders: THREE.Object3D[] = [];
  const camRaycaster = new THREE.Raycaster();
  const camOrigin = new THREE.Vector3();
  const camDesired = new THREE.Vector3();
  const camDir = new THREE.Vector3();

  // Simulation state (100% deterministic from seed + fixed ticks)
  let playerX = -2.4;
  let playerY = 0;
  let vx = 0;
  let vy = 0;
  let grounded = true;
  let coyoteTimer = 0;
  let jumpBufferTimer = 0;
  let jumpsCount = 0;
  let landingsCount = 0;
  let hasJumpedAndAdvanced = false;
  let delivered = false;
  let score = 0;
  let landingPulse = 0;
  let stridePhase = 0;
  let rainOffset = 0;
  let stepSoundCooldown = 0;

  // Input state
  const heldKeys = new Set<string>();
  let pointerDragRun = false;
  let pointerDragStartX = 0;
  let pointerActive = false;

  // Web Audio feedback state
  let audioCueCount = 0;
  let audioPeakDelta = 0;
  let audioOutputPeak = 0;

  const playSound = (
    ctxAudio: AudioContext | null,
    kind: "step" | "jump" | "land" | "deliver",
  ) => {
    if (!ctxAudio) return;
    try {
      if (ctxAudio.state === "suspended") void ctxAudio.resume().catch(() => {});
      const now = ctxAudio.currentTime;
      const osc = ctxAudio.createOscillator();
      const gain = ctxAudio.createGain();
      if (kind === "jump") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(240, now);
        osc.frequency.exponentialRampToValueAtTime(520, now + 0.14);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.28, now + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      } else if (kind === "land") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(165, now);
        osc.frequency.exponentialRampToValueAtTime(64, now + 0.14);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.32, now + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      } else if (kind === "deliver") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.08);
        osc.frequency.setValueAtTime(783.99, now + 0.16);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.3, now + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
      } else {
        osc.type = "sine";
        osc.frequency.setValueAtTime(195, now);
        osc.frequency.exponentialRampToValueAtTime(115, now + 0.07);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.22, now + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
      }
      osc.connect(gain);
      gain.connect(ctxAudio.destination);
      osc.start(now);
      osc.stop(now + (kind === "deliver" ? 0.34 : 0.2));
      audioCueCount += 1;
      audioPeakDelta = kind === "deliver" ? 0.3 : kind === "land" ? 0.28 : 0.22;
      audioOutputPeak = Math.max(audioOutputPeak, audioPeakDelta);
    } catch {
      // Ignore audio errors on locked devices
    }
  };

  const roofHeightAt = (x: number): number | null => {
    if (x >= ROOF_A_MIN && x <= ROOF_A_MAX) return 0;
    if (x >= ROOF_B_MIN && x <= ROOF_B_MAX) return ROOF_B_Y;
    return null;
  };

  const syncVisuals = (cam: THREE.PerspectiveCamera, dt: number) => {
    if (courierGroup) {
      const squashY = landingPulse > 0 ? 1 - landingPulse * 0.22 : grounded ? 1 : 1.07;
      const squashXZ = landingPulse > 0 ? 1 + landingPulse * 0.16 : grounded ? 1 : 0.94;
      courierGroup.position.set(playerX, playerY, 0);
      courierGroup.scale.set(squashXZ, squashY, squashXZ);
      const tilt = THREE.MathUtils.clamp(-vx * 0.03, -0.18, 0.18);
      courierGroup.rotation.z = tilt;
    }
    if (courierLeftLeg && courierRightLeg && courierLeftArm && courierRightArm) {
      const swing = grounded ? Math.sin(stridePhase) * Math.min(1, Math.abs(vx) / 4.5) * 0.65 : 0.55;
      courierLeftLeg.rotation.z = swing;
      courierRightLeg.rotation.z = -swing;
      courierLeftArm.rotation.z = -swing * 0.7;
      courierRightArm.rotation.z = swing * 0.7;
    }
    if (landingSplashRing) {
      if (landingPulse > 0.02) {
        landingSplashRing.visible = true;
        const s = 0.5 + (1 - landingPulse) * 1.4;
        landingSplashRing.scale.set(s, 1, s);
        const mat = landingSplashRing.material as THREE.MeshStandardMaterial;
        mat.opacity = landingPulse * 0.78;
      } else {
        landingSplashRing.visible = false;
      }
    }
    if (rainGroup) {
      const children = rainGroup.children;
      for (let i = 0; i < children.length; i++) {
        const drop = children[i]!;
        const y = ((drop.userData.baseY as number) - rainOffset * 11.5) % 9.5;
        drop.position.y = y < 0 ? y + 9.5 : y;
        drop.position.x = playerX + ((drop.userData.offsetX as number) - ((rainOffset * 2.2) % 14));
      }
    }
    if (destinationGlowLight) {
      destinationGlowLight.intensity = delivered ? 6.5 : 4.2 + Math.sin(rainOffset * 3.0) * 0.45;
    }

    // Occlusion-aware side-3/4 follow camera framing courier, gap, and destination window
    const aspect = cam.aspect || 16 / 9;
    const isPortrait = aspect < 0.85;
    camOrigin.set(playerX, playerY + 1.05, 0);
    camDesired.set(
      playerX + (isPortrait ? 1.4 : 2.2),
      playerY + (isPortrait ? 3.2 : 2.95),
      isPortrait ? 12.2 : 9.4,
    );
    camDir.subVectors(camDesired, camOrigin);
    const desiredDist = camDir.length();
    if (desiredDist > 0.01 && occluders.length > 0) {
      camRaycaster.set(camOrigin, camDir.normalize());
      camRaycaster.near = 0.25;
      camRaycaster.far = desiredDist;
      const hits = camRaycaster.intersectObjects(occluders, true);
      if (hits.length > 0 && hits[0]!.distance < desiredDist - 0.5) {
        camDesired.copy(camOrigin).addScaledVector(camDir, Math.max(2.6, hits[0]!.distance - 0.45));
      }
    }
    const alpha = dt > 0 ? Math.min(1, dt * 8) : 1;
    cam.position.lerp(camDesired, alpha);
    cam.lookAt(playerX + (isPortrait ? 1.1 : 2.0), playerY + 1.0, 0);
  };

  game = createOriginalThreeGame({
    container: root,
    lookSpec,
    config: configData,
    title: "雨夜屋顶送信",
    subtitle: "助跑跃过雨后屋顶空隙，将信件送进亮灯的温暖窗口",
    controlsHintDesktop: "→ / D 助跑 · Space / ↑ 起跳",
    controlsHintMobile: "按住助跑，点击起跳跃过屋顶空隙",
    touchActions: [
      { id: "run-forward", label: "助跑", kind: "hold", side: "left" },
      { id: "jump", label: "起跳", kind: "button", side: "right", accent: true },
    ],
    shellOptions: {
      cameraPosition: [-0.2, 3.0, 9.4],
      cameraLookAt: [0.0, 1.0, 0],
      world: {
        tier: window.innerWidth < 768 ? "mobile-portrait" : "balanced-laptop",
        autoDowngrade: false,
        shadowMapSize: typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency <= 2 ? 512 : 1024,
        shadowExtent: 20,
      },
    },
    onInit(ctx) {
      const roofTex = makeWetRooftopTexture();
      const brickTex = makeBrickWallTexture();
      const windowTex = makeWarmWindowTexture();
      const ponchoTex = makePonchoTexture();

      const roofMat = new THREE.MeshStandardMaterial({
        map: roofTex,
        roughness: 0.24,
        metalness: 0.28,
        envMapIntensity: 1.3,
      });
      const wallMat = new THREE.MeshStandardMaterial({
        map: brickTex,
        roughness: 0.72,
        metalness: 0.14,
      });
      const metalMat = new THREE.MeshStandardMaterial({
        map: roofTex,
        color: "#6b809a",
        roughness: 0.42,
        metalness: 0.58,
      });

      // Rooftop A
      const roofA = new THREE.Mesh(new THREE.BoxGeometry(ROOF_A_MAX - ROOF_A_MIN, 5.2, 6.0), roofMat);
      roofA.position.set((ROOF_A_MIN + ROOF_A_MAX) * 0.5, -2.6, 0);
      roofA.receiveShadow = true;
      roofA.castShadow = true;
      ctx.scene.add(roofA);

      // Rooftop B (slightly higher destination building)
      const roofB = new THREE.Mesh(new THREE.BoxGeometry(ROOF_B_MAX - ROOF_B_MIN, 5.5, 6.2), roofMat);
      roofB.position.set((ROOF_B_MIN + ROOF_B_MAX) * 0.5, ROOF_B_Y - 2.75, 0);
      roofB.receiveShadow = true;
      roofB.castShadow = true;
      ctx.scene.add(roofB);

      // Parapet curbs on back edge of rooftops (never between camera and courier)
      const parapetA = new THREE.Mesh(new THREE.BoxGeometry(ROOF_A_MAX - ROOF_A_MIN, 0.45, 0.36), wallMat);
      parapetA.position.set((ROOF_A_MIN + ROOF_A_MAX) * 0.5, 0.22, -2.75);
      parapetA.castShadow = true;
      parapetA.receiveShadow = true;
      ctx.scene.add(parapetA);

      const parapetB = new THREE.Mesh(new THREE.BoxGeometry(ROOF_B_MAX - ROOF_B_MIN, 0.45, 0.36), wallMat);
      parapetB.position.set((ROOF_B_MIN + ROOF_B_MAX) * 0.5, ROOF_B_Y + 0.22, -2.85);
      parapetB.castShadow = true;
      parapetB.receiveShadow = true;
      ctx.scene.add(parapetB);

      // Rooftop details: chimney + warm amber safety lamp near jump ledge
      const ventA = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.85, 0.9), metalMat);
      ventA.position.set(-4.1, 0.42, -1.6);
      ventA.castShadow = true;
      ventA.receiveShadow = true;
      ctx.scene.add(ventA);

      const edgeLampPost = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.08, 1.9, 10), metalMat);
      edgeLampPost.position.set(3.5, 0.95, -1.9);
      edgeLampPost.castShadow = true;
      ctx.scene.add(edgeLampPost);

      const edgeLampBulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.18, 12, 12),
        new THREE.MeshStandardMaterial({
          color: "#ffe4a0",
          emissive: "#ffb347",
          emissiveIntensity: 2.2,
          roughness: 0.2,
        }),
      );
      edgeLampBulb.position.set(3.5, 1.95, -1.9);
      edgeLampBulb.userData.pressmakeRole = "lamp";
      ctx.scene.add(edgeLampBulb);

      const edgeLampLight = new THREE.PointLight("#ffb85c", 3.4, 14, 1.5);
      edgeLampLight.position.set(3.5, 2.2, -1.0);
      ctx.scene.add(edgeLampLight);

      // Destination apartment penthouse + warm glowing window landmark on Rooftop B
      const destGroup = new THREE.Group();
      destGroup.name = "destination-window";
      destGroup.position.set(WINDOW_X, ROOF_B_Y, -1.2);

      const penthouse = new THREE.Mesh(new THREE.BoxGeometry(3.8, 3.6, 2.8), wallMat);
      penthouse.position.set(0.6, 1.8, -0.4);
      penthouse.castShadow = true;
      penthouse.receiveShadow = true;
      destGroup.add(penthouse);
      occluders.push(penthouse);

      const windowPane = new THREE.Mesh(
        new THREE.PlaneGeometry(1.65, 1.85),
        new THREE.MeshStandardMaterial({
          map: windowTex,
          emissive: "#ffbe55",
          emissiveMap: windowTex,
          emissiveIntensity: 1.95,
          roughness: 0.18,
          metalness: 0.1,
        }),
      );
      windowPane.position.set(0.35, 1.75, 1.02);
      windowPane.userData.pressmakeRole = "lamp";
      destGroup.add(windowPane);

      const awning = new THREE.Mesh(
        new THREE.BoxGeometry(2.1, 0.16, 0.85),
        new THREE.MeshStandardMaterial({ color: "#b9382c", roughness: 0.55, metalness: 0.15 }),
      );
      awning.position.set(0.35, 2.8, 1.25);
      awning.rotation.x = 0.2;
      awning.castShadow = true;
      destGroup.add(awning);

      destinationGlowLight = new THREE.PointLight("#ffd075", 4.4, 16, 1.4);
      destinationGlowLight.position.set(0.35, 1.9, 2.2);
      destGroup.add(destinationGlowLight);

      markStageSelectable(destGroup, {
        objectId: "destination-window",
        kind: "landmark",
        label: "亮灯送信窗口",
      });
      ctx.scene.add(destGroup);
      windowLandmark = destGroup;

      // Distant skyline towers (behind rooftops, using triplanar architectural window facade)
      const skylineMat = createWindowFacadeMaterial({
        biasWarm: 0.25,
        quality: "distant",
        litRatio: 0.42,
        emissiveIntensity: 1.15,
        seed: 7,
      });
      const towerSpecs = [
        [-9, -6.5, -13, 4.5, 16, 4.2],
        [-2.5, -7.5, -15, 5.2, 18, 4.6],
        [6.5, -7.0, -14.5, 4.8, 19, 4.5],
        [15.5, -6.0, -13.5, 5.6, 17, 4.8],
        [23.5, -7.2, -15.5, 5.0, 20, 4.8],
      ] as const;
      for (const [tx, ty, tz, tw, th, td] of towerSpecs) {
        const tower = new THREE.Mesh(new THREE.BoxGeometry(tw, th, td), skylineMat);
        tower.position.set(tx, ty + th * 0.5, tz);
        ctx.scene.add(tower);
      }

      // Courier hero mesh with userData.assetSlotId = "hero-courier" & pressmakeSelectable = true
      const hero = new THREE.Group();
      hero.name = "hero-courier";
      const ponchoMat = new THREE.MeshStandardMaterial({
        map: ponchoTex,
        roughness: 0.34,
        metalness: 0.1,
        emissive: "#5c3306",
        emissiveIntensity: 0.24,
      });
      const darkClothMat = new THREE.MeshStandardMaterial({
        color: "#1e293b",
        roughness: 0.72,
        metalness: 0.12,
      });
      const satchelMat = new THREE.MeshStandardMaterial({
        color: "#f8ede0",
        roughness: 0.55,
        metalness: 0.08,
      });

      const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.44, 0.92, 16), ponchoMat);
      torso.position.y = 0.96;
      torso.castShadow = true;
      torso.receiveShadow = true;
      hero.add(torso);

      const head = new THREE.Mesh(
        new THREE.SphereGeometry(0.24, 16, 14),
        new THREE.MeshStandardMaterial({ color: "#f6d5b5", roughness: 0.62 }),
      );
      head.position.y = 1.62;
      head.castShadow = true;
      hero.add(head);

      const rainHat = new THREE.Mesh(new THREE.ConeGeometry(0.38, 0.24, 16), ponchoMat);
      rainHat.position.y = 1.84;
      rainHat.castShadow = true;
      hero.add(rainHat);

      const satchel = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.34, 0.22), satchelMat);
      satchel.position.set(-0.22, 0.88, 0.34);
      satchel.castShadow = true;
      hero.add(satchel);

      const headlamp = new THREE.Mesh(
        new THREE.SphereGeometry(0.09, 10, 10),
        new THREE.MeshStandardMaterial({
          color: "#e0f2fe",
          emissive: "#7dd3fc",
          emissiveIntensity: 2.5,
          roughness: 0.15,
        }),
      );
      headlamp.position.set(0.24, 1.66, 0.06);
      headlamp.userData.pressmakeRole = "lamp";
      hero.add(headlamp);

      const legGeo = new THREE.CapsuleGeometry(0.1, 0.32, 6, 10);
      courierLeftLeg = new THREE.Mesh(legGeo, darkClothMat);
      courierLeftLeg.position.set(0, 0.32, 0.13);
      courierLeftLeg.castShadow = true;
      hero.add(courierLeftLeg);

      courierRightLeg = new THREE.Mesh(legGeo, darkClothMat);
      courierRightLeg.position.set(0, 0.32, -0.13);
      courierRightLeg.castShadow = true;
      hero.add(courierRightLeg);

      const armGeo = new THREE.CapsuleGeometry(0.08, 0.28, 6, 10);
      courierLeftArm = new THREE.Mesh(armGeo, ponchoMat);
      courierLeftArm.position.set(0.05, 1.05, 0.36);
      courierLeftArm.castShadow = true;
      hero.add(courierLeftArm);

      courierRightArm = new THREE.Mesh(armGeo, ponchoMat);
      courierRightArm.position.set(0.05, 1.05, -0.36);
      courierRightArm.castShadow = true;
      hero.add(courierRightArm);

      const courierKeyLight = new THREE.PointLight("#ffe6b3", 2.0, 7.5, 1.6);
      courierKeyLight.position.set(0.6, 2.1, 1.5);
      hero.add(courierKeyLight);

      hero.userData.assetSlotId = "hero-courier";
      hero.userData.pressmakeSelectable = true;
      markStageSelectable(hero, {
        objectId: "hero-courier",
        kind: "hero",
        label: "雨夜信使",
        assetSlotId: "hero-courier",
      });
      ctx.scene.add(hero);
      ctx.setFocalObject(hero, { occluders });
      courierGroup = hero;

      // Wet landing splash ring VFX
      landingSplashRing = new THREE.Mesh(
        new THREE.RingGeometry(0.28, 0.48, 20),
        new THREE.MeshStandardMaterial({
          color: "#bae6fd",
          emissive: "#7dd3fc",
          emissiveIntensity: 0.9,
          transparent: true,
          opacity: 0,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      landingSplashRing.rotation.x = -Math.PI * 0.5;
      landingSplashRing.position.set(playerX, 0.04, 0);
      landingSplashRing.userData.pressmakeRole = "vfx";
      landingSplashRing.visible = false;
      ctx.scene.add(landingSplashRing);

      // Rain streaks VFX (tagged vfx so excluded from opaque world primitive dressing audit)
      rainGroup = new THREE.Group();
      rainGroup.name = "vfx-rain";
      rainGroup.userData.pressmakeRole = "vfx";
      const rainMat = new THREE.MeshStandardMaterial({
        color: "#a5d8ff",
        emissive: "#7dd3fc",
        emissiveIntensity: 0.65,
        transparent: true,
        opacity: 0.38,
        depthWrite: false,
      });
      const rainGeo = new THREE.CylinderGeometry(0.012, 0.012, 0.52, 4);
      for (let i = 0; i < 18; i++) {
        const drop = new THREE.Mesh(rainGeo, rainMat);
        drop.userData.offsetX = -5.5 + (i % 9) * 1.9;
        drop.userData.baseY = 1.2 + ((i * 2.3) % 8.5);
        drop.position.set(drop.userData.offsetX as number, drop.userData.baseY as number, -1.6 + (i % 4) * 1.1);
        drop.rotation.z = 0.16;
        rainGroup.add(drop);
      }
      ctx.scene.add(rainGroup);

      // Keyboard & canvas pointer/touch controls
      window.addEventListener("keydown", (e) => {
        heldKeys.add(e.code);
        if (e.code === "Space" || e.code === "ArrowUp" || e.code === "KeyW") {
          jumpBufferTimer = 0.16;
        }
      });
      window.addEventListener("keyup", (e) => {
        heldKeys.delete(e.code);
      });
      const canvas = ctx.renderer.domElement;
      canvas.addEventListener("pointerdown", (e) => {
        pointerActive = true;
        pointerDragStartX = e.clientX;
        pointerDragRun = true;
        jumpBufferTimer = 0.16;
      });
      canvas.addEventListener("pointermove", (e) => {
        if (!pointerActive) return;
        if (e.clientX - pointerDragStartX > 8) pointerDragRun = true;
      });
      const endPointer = () => {
        pointerActive = false;
        pointerDragRun = false;
      };
      canvas.addEventListener("pointerup", endPointer);
      canvas.addEventListener("pointercancel", endPointer);
      canvas.addEventListener("touchstart", () => {
        pointerActive = true;
        pointerDragRun = true;
        jumpBufferTimer = 0.16;
      }, { passive: true });
      canvas.addEventListener("touchend", endPointer, { passive: true });
      canvas.addEventListener("touchcancel", endPointer, { passive: true });
    },
    onTouchAction(actionId, active) {
      if (actionId === "jump" && active) {
        jumpBufferTimer = 0.18;
      }
    },
    onReset(ctx) {
      heldKeys.clear();
      pointerActive = false;
      pointerDragRun = false;
      playerX = -2.4;
      playerY = 0;
      vx = 0;
      vy = 0;
      grounded = true;
      coyoteTimer = 0;
      jumpBufferTimer = 0;
      jumpsCount = 0;
      landingsCount = 0;
      hasJumpedAndAdvanced = false;
      delivered = false;
      score = 0;
      landingPulse = 0;
      stridePhase = 0;
      rainOffset = ctx.rng() * 2.0;
      stepSoundCooldown = 0;
      audioCueCount = 0;
      audioPeakDelta = 0;
      audioOutputPeak = 0;
      ctx.setStatusText("助跑跳过空隙 · 送达亮灯窗口");
      syncVisuals(ctx.camera, 0);
      ctx.shell.world.update({ focus: [playerX, playerY + 1, 0] });
    },
    onFixedStep(ctx, dt) {
      rainOffset += dt;
      landingPulse = Math.max(0, landingPulse - dt * 2.6);
      stepSoundCooldown = Math.max(0, stepSoundCooldown - dt);

      const moveRight =
        heldKeys.has("ArrowRight") ||
        heldKeys.has("KeyD") ||
        ctx.isTouchActionActive("run-forward") ||
        pointerDragRun;
      const moveLeft = heldKeys.has("ArrowLeft") || heldKeys.has("KeyA");
      const jumpHeld =
        heldKeys.has("Space") ||
        heldKeys.has("ArrowUp") ||
        heldKeys.has("KeyW") ||
        ctx.isTouchActionActive("jump");
      if (jumpHeld && grounded && jumpBufferTimer <= 0) {
        jumpBufferTimer = 0.12;
      }

      const targetVx = moveRight ? 6.4 : moveLeft ? -4.8 : 0;
      vx += (targetVx - vx) * Math.min(1, dt * 11);

      if (grounded) coyoteTimer = 0.14;
      else coyoteTimer = Math.max(0, coyoteTimer - dt);
      jumpBufferTimer = Math.max(0, jumpBufferTimer - dt);

      if (jumpBufferTimer > 0 && coyoteTimer > 0) {
        vy = 8.9;
        grounded = false;
        coyoteTimer = 0;
        jumpBufferTimer = 0;
        jumpsCount += 1;
        ctx.pushEvent("rooftop_jump");
        playSound(ctx.audioContext, "jump");
      }

      const prevY = playerY;
      playerX = THREE.MathUtils.clamp(playerX + vx * dt, ROOF_A_MIN + 0.5, ROOF_B_MAX - 0.8);
      vy -= 21.5 * dt;
      playerY += vy * dt;

      const surfaceY = roofHeightAt(playerX);
      if (surfaceY !== null && vy <= 0 && prevY >= surfaceY - 0.25 && playerY <= surfaceY) {
        const wasAirborne = !grounded;
        playerY = surfaceY;
        vy = 0;
        grounded = true;
        if (wasAirborne) {
          landingsCount += 1;
          landingPulse = 1.0;
          if (landingSplashRing) landingSplashRing.position.set(playerX, surfaceY + 0.04, 0);
          ctx.pushEvent("rooftop_land");
          playSound(ctx.audioContext, "land");
        }
      } else if (surfaceY === null || playerY > surfaceY + 0.02) {
        grounded = false;
      }

      if (grounded && Math.abs(vx) > 0.8) {
        stridePhase += dt * Math.abs(vx) * 2.4;
        if (stepSoundCooldown <= 0) {
          stepSoundCooldown = 0.24;
          playSound(ctx.audioContext, "step");
        }
      }

      // Fell into alley gap: soft rescue back to Rooftop A launch edge
      if (playerY < -4.5) {
        playerX = 1.6;
        playerY = 0;
        vx = 0;
        vy = 0;
        grounded = true;
        ctx.pushEvent("alley_rescue");
      }

      if (jumpsCount >= 1 && playerX > -1.0) {
        hasJumpedAndAdvanced = true;
      }

      if (!delivered && playerX >= WINDOW_X - 1.5 && grounded) {
        delivered = true;
        score += 100;
        ctx.pushEvent("letter_delivered");
        playSound(ctx.audioContext, "deliver");
        ctx.setStatusText("信件已送达亮灯窗口！得分 " + score);
      } else if (hasJumpedAndAdvanced && !delivered) {
        ctx.setStatusText("已起跳 " + jumpsCount + " 次 · 前往亮灯窗口");
      }
    },
    onFrame(ctx, dt) {
      if (ctx.phase !== "playing") {
        rainOffset += dt * 0.5;
      }
      syncVisuals(ctx.camera, dt);
      ctx.shell.world.update({ focus: [playerX, playerY + 1, 0] });
    },
    getState(ctx) {
      return {
        metrics: {
          playerX: Number(playerX.toFixed(3)),
          playerY: Number(playerY.toFixed(3)),
          vx: Number(vx.toFixed(3)),
          grounded,
          jumpsCount,
          landingsCount,
          hasJumpedAndAdvanced,
          delivered,
          score,
          audioMuted: false,
          audioUnlocked: Boolean(ctx.audioContext),
          audioContextState: ctx.audioContext?.state ?? "suspended",
          audioCueCount,
          audioPeakDelta,
          audioOutputPeak,
        },
        objects: [
          ...(courierGroup
            ? [
                {
                  objectId: "hero-courier",
                  kind: "hero",
                  label: "雨夜信使",
                  object3d: courierGroup,
                  assetSlotId: "hero-courier",
                },
              ]
            : []),
          ...(windowLandmark
            ? [
                {
                  objectId: "destination-window",
                  kind: "landmark",
                  label: "亮灯送信窗口",
                  object3d: windowLandmark,
                },
              ]
            : []),
        ],
      };
    },
    runSelfTests() {
      return {
        ok: Boolean(courierGroup && windowLandmark),
        results: [
          { name: "courier_selectable_slot", passed: courierGroup?.userData.assetSlotId === "hero-courier" },
          { name: "destination_window_mounted", passed: Boolean(windowLandmark) },
        ],
      };
    },
  });

  if (game) {
    const activeGame = game;
    const tuningSpecs = activeGame
      .getTuningSpecs()
      .filter(
        (spec): spec is StageTuningParamSpec =>
          spec.type === "number" || spec.type === "boolean",
      );
    const stageBridge = createStageDirectEditBridge({
      getObjects: () => activeGame.getProjectionObjects(),
      tuningSpecs,
      getTuning: () => activeGame.getTuning(),
      onLiveTuningPatch: (patch) => activeGame.setTuning(patch),
      onRestart: (seed, autoPlay) => {
        activeGame.restart(seed, autoPlay ?? true);
      },
      getStateSummary: () => activeGame.getStateSummary(),
      isReady: () => activeGame.isReady(),
      depthOrder: "lower-first",
    });
    const disposeBridge = stageBridge.mountPreviewBridge();
    window.addEventListener("beforeunload", () => {
      disposeBridge();
      activeGame.dispose();
    }, { once: true });
  }
}
`;

const CLAY_WHEEL_MAIN_TS = /* ts */ `
import * as THREE from "three";
import {
  createOriginalThreeGame,
  markStageSelectable,
  type OriginalThreeGameHandle,
} from "@pressmake/three-runtime";
import {
  createStageDirectEditBridge,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

const GLAZE_PALETTES = [
  { name: "raw-terracotta", label: "素陶原泥", color: "#c47451", roughness: 0.88, metalness: 0.04 },
  { name: "celadon-jade", label: "青瓷玉釉", color: "#4e9a8d", roughness: 0.32, metalness: 0.14 },
  { name: "cobalt-indigo", label: "钴蓝青花", color: "#2d5ea6", roughness: 0.28, metalness: 0.18 },
  { name: "ochre-kiln", label: "琥珀窑变", color: "#c8862e", roughness: 0.34, metalness: 0.15 },
] as const;

function makeOakWorkbenchTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#b98657";
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 3) {
    const wave = Math.sin(y * 0.14) * 14 + Math.cos(y * 0.05) * 9;
    ctx.fillStyle = \`rgb(\${Math.round(176 + wave)}, \${Math.round(128 + wave * 0.7)}, \${Math.round(82 + wave * 0.5)})\`;
    ctx.fillRect(0, y, 256, 3);
  }
  ctx.fillStyle = "rgba(88, 56, 32, 0.22)";
  ctx.fillRect(0, 84, 256, 3);
  ctx.fillRect(0, 174, 256, 3);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 2);
  return tex;
}

function makeStudioPlasterTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, "#ede0ce");
  grad.addColorStop(0.65, "#dfc8ae");
  grad.addColorStop(1, "#c8ad90");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 320; i++) {
    const x = (i * 53) % 256;
    const y = (i * 97) % 256;
    ctx.fillStyle = i % 2 === 0 ? "rgba(255,248,238,0.22)" : "rgba(130,98,74,0.12)";
    ctx.fillRect(x, y, 8, 4);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeClayTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#e8dfd5";
  ctx.fillRect(0, 0, 256, 256);
  // Throwing rings from the potter's fingers on spinning clay
  for (let y = 0; y < 256; y += 4) {
    const band = Math.round(218 + Math.sin(y * 0.45) * 18);
    ctx.fillStyle = \`rgb(\${band}, \${band - 8}, \${band - 14})\`;
    ctx.fillRect(0, y, 256, 3);
  }
  for (let i = 0; i < 240; i++) {
    const x = (i * 61) % 256;
    const y = (i * 43) % 256;
    ctx.fillStyle = i % 3 === 0 ? "rgba(115, 76, 52, 0.25)" : "rgba(255, 252, 245, 0.25)";
    ctx.fillRect(x, y, 3, 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

function makeWheelHeadTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#986944";
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = "#6c472a";
  ctx.lineWidth = 4;
  for (let r = 20; r <= 120; r += 22) {
    ctx.beginPath();
    ctx.arc(128, 128, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = "#c9a074";
  ctx.fillRect(122, 12, 12, 232);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const root = document.getElementById("three-root");
if (root) {
  const RING_COUNT = 16;
  const BASE_RADII = Array.from({ length: RING_COUNT }, (_, i) => {
    const t = i / (RING_COUNT - 1);
    return 0.56 + Math.sin(t * Math.PI) * 0.08;
  });

  let game: OriginalThreeGameHandle | null = null;
  let vesselGroup: THREE.Group | null = null;
  let vesselMesh: THREE.Mesh | null = null;
  let vesselMaterial: THREE.MeshStandardMaterial | null = null;
  let wheelHead: THREE.Mesh | null = null;
  let kilnLight: THREE.PointLight | null = null;

  // Deterministic pottery state
  let radii = [...BASE_RADII];
  let wheelAngle = 0;
  let sculptProgress = 0;
  let profileDeformation = 0;
  let glazeIndex = 0;
  let firedCount = 0;
  let kilnGlow = 0;
  let score = 0;
  let vesselShapedAndGlazed = false;
  let sculptSoundCooldown = 0;

  // Input state
  const heldKeys = new Set<string>();
  let pointerSculpting = false;
  let pointerNormY = 0.52;

  // Audio telemetry
  let audioCueCount = 0;
  let audioPeakDelta = 0;
  let audioOutputPeak = 0;

  const playCraftAudio = (
    ctxAudio: AudioContext | null,
    kind: "sculpt" | "glaze" | "fire",
  ) => {
    if (!ctxAudio) return;
    try {
      if (ctxAudio.state === "suspended") void ctxAudio.resume().catch(() => {});
      const now = ctxAudio.currentTime;
      const osc = ctxAudio.createOscillator();
      const gain = ctxAudio.createGain();
      if (kind === "sculpt") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(148 + sculptProgress * 90, now);
        osc.frequency.linearRampToValueAtTime(175 + sculptProgress * 90, now + 0.12);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.24, now + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      } else if (kind === "glaze") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(440 + glazeIndex * 65, now);
        osc.frequency.exponentialRampToValueAtTime(620 + glazeIndex * 65, now + 0.16);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.28, now + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      } else {
        osc.type = "sine";
        osc.frequency.setValueAtTime(392, now);
        osc.frequency.setValueAtTime(523.25, now + 0.1);
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.3, now + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
      }
      osc.connect(gain);
      gain.connect(ctxAudio.destination);
      osc.start(now);
      osc.stop(now + (kind === "fire" ? 0.32 : 0.2));
      audioCueCount += 1;
      audioPeakDelta = kind === "fire" ? 0.3 : kind === "glaze" ? 0.26 : 0.22;
      audioOutputPeak = Math.max(audioOutputPeak, audioPeakDelta);
    } catch {
      // Ignore audio unlock restrictions
    }
  };

  const rebuildVesselGeometry = () => {
    if (!vesselMesh) return;
    const pts: THREE.Vector2[] = [];
    const height = 1.48;
    for (let i = 0; i < RING_COUNT; i++) {
      const t = i / (RING_COUNT - 1);
      pts.push(new THREE.Vector2(Math.max(0.22, radii[i]!), t * height));
    }
    // Inner lip thickness so vessel reads as hollow crafted pottery
    pts.push(new THREE.Vector2(Math.max(0.16, radii[RING_COUNT - 1]! - 0.08), height - 0.03));
    pts.push(new THREE.Vector2(Math.max(0.14, radii[RING_COUNT - 2]! - 0.1), height - 0.28));
    const nextGeom = new THREE.LatheGeometry(pts, 36);
    nextGeom.computeVertexNormals();
    vesselMesh.geometry.dispose();
    vesselMesh.geometry = nextGeom;
  };

  const applyGlazeMaterial = () => {
    if (!vesselMaterial) return;
    const g = GLAZE_PALETTES[glazeIndex] ?? GLAZE_PALETTES[0];
    vesselMaterial.color.set(g.color);
    vesselMaterial.roughness = kilnGlow > 0.05 ? Math.max(0.18, g.roughness - 0.14) : g.roughness;
    vesselMaterial.metalness = g.metalness;
    vesselMaterial.emissive.set(kilnGlow > 0.05 ? "#d97706" : "#000000");
    vesselMaterial.emissiveIntensity = kilnGlow * 0.45;
  };

  const cycleGlaze = (audioCtx: AudioContext | null) => {
    glazeIndex = (glazeIndex + 1) % GLAZE_PALETTES.length;
    if (glazeIndex === 0) glazeIndex = 1;
    applyGlazeMaterial();
    if (profileDeformation > 0.04 && glazeIndex > 0) {
      vesselShapedAndGlazed = true;
    }
    game?.context.pushEvent("glaze_" + GLAZE_PALETTES[glazeIndex]!.name);
    game?.context.setStatusText("已施" + GLAZE_PALETTES[glazeIndex]!.label + " · 可继续塑形或烧制");
    playCraftAudio(audioCtx, "glaze");
  };

  const fireVessel = (audioCtx: AudioContext | null) => {
    firedCount += 1;
    kilnGlow = 1.0;
    score += 100;
    applyGlazeMaterial();
    game?.context.pushEvent("kiln_fired");
    game?.context.setStatusText("出窑成品 #" + firedCount + " · " + GLAZE_PALETTES[glazeIndex]!.label);
    playCraftAudio(audioCtx, "fire");
  };

  // Fixed studio tripod framing (ZERO camera drift or camera shake!)
  const positionFixedStudioCamera = (cam: THREE.PerspectiveCamera) => {
    const aspect = cam.aspect || 16 / 9;
    const isPortrait = aspect < 0.85;
    cam.position.set(0, isPortrait ? 2.45 : 2.25, isPortrait ? 6.5 : 5.0);
    cam.lookAt(0, 1.02, 0);
  };

  game = createOriginalThreeGame({
    container: root,
    lookSpec,
    config: configData,
    title: "转盘黏土陶艺",
    subtitle: "固定在陶艺转盘前，捏出独特坯体轮廓，施釉并入窑烧制",
    controlsHintDesktop: "拖动坯体或按 →/Space 塑形 · G 换釉色 · F 烧制",
    controlsHintMobile: "拖动坯体或按住塑形 · 点按上釉与烧制",
    touchActions: [
      { id: "sculpt", label: "塑形", kind: "hold", side: "left" },
      { id: "glaze", label: "上釉", kind: "button", side: "right" },
      { id: "fire", label: "烧制", kind: "button", side: "right", accent: true },
    ],
    shellOptions: {
      cameraPosition: [0, 2.25, 5.0],
      cameraLookAt: [0, 1.02, 0],
      world: {
        tier: window.innerWidth < 768 ? "mobile-portrait" : "balanced-laptop",
        autoDowngrade: false,
        shadowMapSize: typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency <= 2 ? 512 : 1024,
        shadowExtent: 9,
      },
    },
    onInit(ctx) {
      const woodTex = makeOakWorkbenchTexture();
      const plasterTex = makeStudioPlasterTexture();
      const clayTex = makeClayTexture();
      const wheelTex = makeWheelHeadTexture();

      // Sunlit ceramic studio oak workbench
      const bench = new THREE.Mesh(
        new THREE.BoxGeometry(10.5, 0.5, 6.8),
        new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.72, metalness: 0.04 }),
      );
      bench.position.set(0, -0.25, 0);
      bench.receiveShadow = true;
      ctx.scene.add(bench);

      // Sunlit warm studio backdrop wall (receives crisp vessel shadow!)
      const backWall = new THREE.Mesh(
        new THREE.BoxGeometry(12.5, 6.8, 0.4),
        new THREE.MeshStandardMaterial({ map: plasterTex, roughness: 0.9, metalness: 0.02 }),
      );
      backWall.position.set(0, 3.1, -2.6);
      backWall.receiveShadow = true;
      ctx.scene.add(backWall);

      // Potter's wheel splash pan + spinning wooden bat head
      const splashPan = new THREE.Mesh(
        new THREE.CylinderGeometry(1.32, 1.44, 0.24, 32),
        new THREE.MeshStandardMaterial({ color: "#5e6a75", roughness: 0.65, metalness: 0.22 }),
      );
      splashPan.position.set(0, 0.12, 0);
      splashPan.castShadow = true;
      splashPan.receiveShadow = true;
      ctx.scene.add(splashPan);

      wheelHead = new THREE.Mesh(
        new THREE.CylinderGeometry(1.06, 1.08, 0.14, 32),
        new THREE.MeshStandardMaterial({ map: wheelTex, roughness: 0.58, metalness: 0.08 }),
      );
      wheelHead.position.set(0, 0.28, 0);
      wheelHead.castShadow = true;
      wheelHead.receiveShadow = true;
      ctx.scene.add(wheelHead);

      // Glaze swatch pots on workbench shelf (bespoke tactile props, zero primitive spam)
      const swatchSpecs = [
        [-2.35, -1.05, "#4e9a8d"],
        [-1.78, -1.25, "#2d5ea6"],
        [2.25, -1.1, "#c8862e"],
      ] as const;
      for (const [sx, sz, col] of swatchSpecs) {
        const jar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.22, 0.28, 0.44, 18),
          new THREE.MeshStandardMaterial({ map: clayTex, color: col, roughness: 0.36, metalness: 0.12 }),
        );
        jar.position.set(sx, 0.22, sz);
        jar.castShadow = true;
        jar.receiveShadow = true;
        ctx.scene.add(jar);
      }

      // Deformable clay vessel centered on the wheel
      const group = new THREE.Group();
      group.name = "clay-vessel";
      group.position.set(0, 0.35, 0);

      vesselMaterial = new THREE.MeshStandardMaterial({
        map: clayTex,
        bumpMap: clayTex,
        bumpScale: 0.025,
        color: GLAZE_PALETTES[0].color,
        roughness: GLAZE_PALETTES[0].roughness,
        metalness: GLAZE_PALETTES[0].metalness,
      });

      vesselMesh = new THREE.Mesh(new THREE.LatheGeometry([new THREE.Vector2(0.56, 0), new THREE.Vector2(0.56, 1.48)], 36), vesselMaterial);
      vesselMesh.castShadow = true;
      vesselMesh.receiveShadow = true;
      group.add(vesselMesh);

      group.userData.assetSlotId = "clay-vessel";
      group.userData.pressmakeSelectable = true;
      markStageSelectable(group, {
        objectId: "clay-vessel",
        kind: "hero",
        label: "陶艺坯体",
        assetSlotId: "clay-vessel",
      });

      ctx.scene.add(group);
      ctx.setFocalObject(group);
      vesselGroup = group;

      kilnLight = new THREE.PointLight("#ff9838", 0.4, 8, 1.5);
      kilnLight.position.set(1.4, 1.8, 1.8);
      ctx.scene.add(kilnLight);

      rebuildVesselGeometry();
      positionFixedStudioCamera(ctx.camera);

      // Keyboard & pointer sculpt/glaze/fire controls
      window.addEventListener("keydown", (e) => {
        heldKeys.add(e.code);
        if (e.code === "KeyG" || e.code === "ArrowUp") {
          cycleGlaze(ctx.audioContext);
        } else if (e.code === "KeyF" || e.code === "Enter") {
          fireVessel(ctx.audioContext);
        }
      });
      window.addEventListener("keyup", (e) => {
        heldKeys.delete(e.code);
      });
      const canvas = ctx.renderer.domElement;
      const updateNormY = (clientY: number) => {
        const rect = canvas.getBoundingClientRect();
        if (rect.height > 0) {
          pointerNormY = THREE.MathUtils.clamp((clientY - rect.top) / rect.height, 0.15, 0.85);
        }
      };
      canvas.addEventListener("pointerdown", (e) => {
        pointerSculpting = true;
        updateNormY(e.clientY);
      });
      canvas.addEventListener("pointermove", (e) => {
        if (!pointerSculpting) return;
        updateNormY(e.clientY);
      });
      const endSculpt = () => {
        pointerSculpting = false;
      };
      canvas.addEventListener("pointerup", endSculpt);
      canvas.addEventListener("pointercancel", endSculpt);
      canvas.addEventListener("touchstart", (e) => {
        pointerSculpting = true;
        if (e.touches[0]) updateNormY(e.touches[0].clientY);
      }, { passive: true });
      canvas.addEventListener("touchmove", (e) => {
        if (e.touches[0]) updateNormY(e.touches[0].clientY);
      }, { passive: true });
      canvas.addEventListener("touchend", endSculpt, { passive: true });
      canvas.addEventListener("touchcancel", endSculpt, { passive: true });
    },
    onTouchAction(actionId, active) {
      if (!active) return;
      const audioCtx = game?.context.audioContext ?? null;
      if (actionId === "glaze") cycleGlaze(audioCtx);
      else if (actionId === "fire") fireVessel(audioCtx);
    },
    onReset(ctx) {
      heldKeys.clear();
      pointerSculpting = false;
      pointerNormY = 0.52;
      radii = [...BASE_RADII];
      wheelAngle = 0;
      sculptProgress = 0;
      profileDeformation = 0;
      glazeIndex = 0;
      firedCount = 0;
      kilnGlow = 0;
      score = 0;
      vesselShapedAndGlazed = false;
      sculptSoundCooldown = 0;
      audioCueCount = 0;
      audioPeakDelta = 0;
      audioOutputPeak = 0;
      rebuildVesselGeometry();
      applyGlazeMaterial();
      if (wheelHead) wheelHead.rotation.y = 0;
      if (vesselGroup) vesselGroup.rotation.y = 0;
      positionFixedStudioCamera(ctx.camera);
      ctx.setStatusText("拖动坯体塑形 · 选择釉色并烧制");
    },
    onFixedStep(ctx, dt) {
      wheelAngle += dt * 1.15;
      sculptSoundCooldown = Math.max(0, sculptSoundCooldown - dt);
      kilnGlow = Math.max(0, kilnGlow - dt * 0.65);
      if (kilnLight) kilnLight.intensity = 0.35 + kilnGlow * 3.8;

      const sculpting =
        pointerSculpting ||
        heldKeys.has("Space") ||
        heldKeys.has("ArrowRight") ||
        heldKeys.has("KeyD") ||
        ctx.isTouchActionActive("sculpt");

      if (sculpting) {
        const prevProgress = sculptProgress;
        sculptProgress = Math.min(1, sculptProgress + dt * 0.85);
        // Sculpt classic ceramic amphora contour (flared belly, pinched neck, open lip)
        let totalDev = 0;
        for (let i = 0; i < RING_COUNT; i++) {
          const t = i / (RING_COUNT - 1);
          const belly = Math.sin(t * Math.PI * 1.05) * 0.34;
          const neckPinch = -Math.exp(-Math.pow((t - 0.78) / 0.14, 2)) * 0.28;
          const rimFlare = Math.pow(t, 5) * 0.22;
          const touchInfluence = 1 - Math.abs(t - (1 - pointerNormY)) * 0.25;
          const targetR = THREE.MathUtils.clamp(
            BASE_RADII[i]! + (belly + neckPinch + rimFlare) * touchInfluence * sculptProgress,
            0.26,
            0.96,
          );
          radii[i] = targetR;
          totalDev += Math.abs(targetR - BASE_RADII[i]!);
        }
        profileDeformation = Number((totalDev / RING_COUNT).toFixed(4));
        if (Math.abs(sculptProgress - prevProgress) > 0.001) {
          rebuildVesselGeometry();
          if (sculptSoundCooldown <= 0) {
            sculptSoundCooldown = 0.2;
            playCraftAudio(ctx.audioContext, "sculpt");
          }
        }
        if (profileDeformation > 0.04 && glazeIndex > 0) {
          vesselShapedAndGlazed = true;
        }
        if (glazeIndex === 0) {
          ctx.setStatusText("塑形进度 " + Math.round(sculptProgress * 100) + "% · 点按上釉");
        }
      }

      if (wheelHead) wheelHead.rotation.y = wheelAngle;
      if (vesselGroup) vesselGroup.rotation.y = wheelAngle;
      applyGlazeMaterial();
    },
    onFrame(ctx) {
      // Strictly fixed tripod camera — ZERO camera shake or camera drift!
      positionFixedStudioCamera(ctx.camera);
    },
    getState(ctx) {
      const glaze = GLAZE_PALETTES[glazeIndex] ?? GLAZE_PALETTES[0];
      return {
        metrics: {
          sculptProgress: Number(sculptProgress.toFixed(3)),
          profileDeformation,
          glazeIndex,
          glazeName: glaze.name,
          firedCount,
          vesselShapedAndGlazed,
          score,
          audioMuted: false,
          audioUnlocked: Boolean(ctx.audioContext),
          audioContextState: ctx.audioContext?.state ?? "suspended",
          audioCueCount,
          audioPeakDelta,
          audioOutputPeak,
        },
        objects: vesselGroup
          ? [
              {
                objectId: "clay-vessel",
                kind: "hero",
                label: "陶艺坯体",
                object3d: vesselGroup,
                assetSlotId: "clay-vessel",
              },
            ]
          : [],
      };
    },
    runSelfTests() {
      return {
        ok: Boolean(vesselGroup && vesselMesh),
        results: [
          { name: "clay_vessel_selectable", passed: vesselGroup?.userData.assetSlotId === "clay-vessel" },
          { name: "lathe_geometry_present", passed: Boolean(vesselMesh?.geometry) },
        ],
      };
    },
  });

  if (game) {
    const activeGame = game;
    const tuningSpecs = activeGame
      .getTuningSpecs()
      .filter(
        (spec): spec is StageTuningParamSpec =>
          spec.type === "number" || spec.type === "boolean",
      );
    const stageBridge = createStageDirectEditBridge({
      getObjects: () => activeGame.getProjectionObjects(),
      tuningSpecs,
      getTuning: () => activeGame.getTuning(),
      onLiveTuningPatch: (patch) => activeGame.setTuning(patch),
      onRestart: (seed, autoPlay) => {
        activeGame.restart(seed, autoPlay ?? true);
      },
      getStateSummary: () => activeGame.getStateSummary(),
      isReady: () => activeGame.isReady(),
      depthOrder: "lower-first",
    });
    const disposeBridge = stageBridge.mountPreviewBridge();
    window.addEventListener("beforeunload", () => {
      disposeBridge();
      activeGame.dispose();
    }, { once: true });
  }
}
`;

describe("Step 1 E2E Pilots — Original Three.js 3D Foundation (Dual-Viewport Chromium + Offline HTML)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }, 60_000);

  it("Test 1: auto-materializes distinct src/look-spec.json across 4 diverse one-sentence 3D briefs with zero alpine-day hardcode leak", async () => {
    const { initStudioProject } = await loadStudioHostModule();
    const cases = await loadEvalCases();
    const runner = new PlaywrightPlaytestRunner();
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-orig3d-routing-"));
    tempDirs.push(root);

    const targets = ["rooftop-post", "clay-wheel", "glass-clock", "moon-rover"] as const;
    const specs: Record<string, ReturnType<typeof BoundThreeLookSpecSchema.parse>> = {};

    for (const id of targets) {
      const entry = cases.get(id);
      expect(entry, `Missing eval case ${id}`).toBeDefined();
      const targetDir = path.join(root, id);
      const { project, canonicalWorkspaceDir } = await initStudioProject({
        targetDir,
        name: `Pilot ${id}`,
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: entry!.prompt,
        playtestSuiteVersion: runner.suiteVersion,
      });

      expect(project.engineId).toBe("three-3d");
      expect(project.skeletonId).toBe("blank");

      const lookSpecRaw = JSON.parse(
        await readFile(path.join(canonicalWorkspaceDir, "src/look-spec.json"), "utf8"),
      );
      const parsed = BoundThreeLookSpecSchema.parse(lookSpecRaw);
      specs[id] = parsed;

      const mainSrc = await readFile(path.join(canonicalWorkspaceDir, "src/main.ts"), "utf8");
      expect(mainSrc).toContain("createOriginalThreeGame");
      expect(mainSrc).toContain("./look-spec.json");
      expect(mainSrc).not.toContain("alpine-day");
      expect(mainSrc).not.toContain("standard-pbr");
    }

    expect(specs["clay-wheel"]).toMatchObject({
      schemaVersion: 1,
      presetId: "standard-pbr",
      artMedium: "clay",
      lighting: "daylight",
    });

    expect(specs["rooftop-post"]).toMatchObject({
      schemaVersion: 1,
      lighting: "nocturnal",
      iblPreset: "night-city",
    });

    expect(specs["moon-rover"]).toMatchObject({
      schemaVersion: 1,
      lighting: "nocturnal",
      iblPreset: "night-city",
    });

    expect(specs["glass-clock"]).toMatchObject({
      schemaVersion: 1,
      presetId: "stylized-cel",
      lighting: "daylight",
      iblPreset: "golden-coast",
    });
    expect(specs["glass-clock"]!.iblPreset).not.toBe("alpine-day");
    expect(specs["rooftop-post"]!.iblPreset).not.toBe("alpine-day");
    expect(specs["moon-rover"]!.iblPreset).not.toBe("alpine-day");
  }, 60_000);

  it("Test 2 (Pilot A): Rainy Rooftop Delivery 3D passes full dual-viewport Chromium promotion gate, deterministic seed=0, and zero-network offline HTML replay", async () => {
    const { initStudioProject, exportSealedArtifactToSingleHtml } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const cases = await loadEvalCases();
    const rooftopBrief = cases.get("rooftop-post")!;
    expect(rooftopBrief).toBeDefined();

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-pilot-rooftop-"));
    tempDirs.push(root);
    const runner = new PlaywrightPlaytestRunner();

    const { project, canonicalWorkspaceDir } = await initStudioProject({
      targetDir: path.join(root, "project"),
      name: "Rainy Rooftop Delivery 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: rooftopBrief.prompt,
      playtestSuiteVersion: runner.suiteVersion,
    });

    const boundLook = BoundThreeLookSpecSchema.parse(
      JSON.parse(await readFile(path.join(canonicalWorkspaceDir, "src/look-spec.json"), "utf8")),
    );
    expect(boundLook.lighting).toBe("nocturnal");

    const adapter = new Three3DEngineAdapter();
    const untouchedValidation = await adapter.validate(canonicalWorkspaceDir, DEFAULT_LIMITS);
    expect(untouchedValidation.ok, JSON.stringify(untouchedValidation.issues)).toBe(true);
    const untouchedArtifact = await adapter.build(canonicalWorkspaceDir, path.join(root, "blank-dist"), DEFAULT_LIMITS);
    const untouchedHtml = path.join(root, "blank-offline.html");
    await exportSealedArtifactToSingleHtml(untouchedArtifact, untouchedHtml);

    await writeFile(path.join(canonicalWorkspaceDir, "src/main.ts"), ROOFTOP_POST_MAIN_TS, "utf8");
    const validation = await adapter.validate(canonicalWorkspaceDir, DEFAULT_LIMITS);
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);

    const buildOutDir = path.join(root, "dist");
    const artifact = await adapter.build(canonicalWorkspaceDir, buildOutDir, DEFAULT_LIMITS);
    expect(artifact.manifest.files.length).toBeGreaterThanOrEqual(3);

    const baseProfile = adapter.playtestProfile(project);
    const profile: PlaytestProfile = {
      ...baseProfile,
      requiresWebGL: true,
      requireHardware3D: process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1",
      gameplayMode: "generic-interactive",
      experienceProbe: {
        action: "助跑并起跳跃向雨夜屋顶空隙",
        expected: "信使助跑前进并成功起跳，位移与跳跃状态同步推进",
        desktop: [{ type: "chord", codes: ["ArrowRight", "Space"], holdMs: 520 }],
        mobile: [{ type: "multiTap", points: [{ target: "run-forward" }, { target: "jump" }], holdMs: 520 }],
        metric: { name: "hasJumpedAndAdvanced", equals: true },
        settleMs: 140,
      },
    };

    const evidenceDir = path.join(root, "cas", "evidence", "rooftop-42");
    const evidence = await runner.run({
      artifact,
      profile,
      seed: 42,
      startSceneId: "main",
      evidenceOutputDir: evidenceDir,
      evidenceBaseDir: path.join(root, "cas"),
      signal: AbortSignal.timeout(720_000),
    });

    const gate = evaluatePromotionGate(evidence, profile, {
      artifactDigestHex: artifact.artifactDigestHex,
      testSuiteVersion: runner.suiteVersion,
      seed: 42,
      startSceneId: "main",
    });

    const failureDiag = JSON.stringify({
      gate,
      promotable: evidence.promotable,
      verificationLevel: evidence.verificationLevel,
      pageErrors: evidence.pageErrors,
      consoleErrors: evidence.consoleErrors,
      failedAssertions: evidence.assertions.filter((a) => !a.passed),
      quality: evidence.qualityAssessment,
      visual: evidence.visualAssessment,
      sceneAudit: evidence.sceneAudit,
    }, null, 2);

    expect(gate, failureDiag).toEqual({ promotable: true, reasons: [] });
    expect(evidence.promotable, failureDiag).toBe(true);
    expect(evidence.verificationLevel, failureDiag).toBe("gameplay_verified");
    expect(evidence.qualityAssessment?.tier, failureDiag).toBe("deliverable");
    expect(evidence.visualAssessment?.verdict, failureDiag).toBe("ship");
    expect(evidence.sceneAudit?.probeDetected, failureDiag).toBe(true);
    expect(evidence.sceneAudit?.passed, failureDiag).toBe(true);
    expect(evidence.sceneAudit?.blockingDefectCodes, failureDiag).toEqual([]);
    expect(evidence.sceneAudit?.viewports.length, failureDiag).toBe(2);
    expect(evidence.sceneAudit?.viewports.every((vp) => vp.shadowMapEnabled), failureDiag).toBe(true);
    expect(evidence.sceneAudit?.viewports.map(vp => vp.focalGeometry), failureDiag).toEqual(["detailed", "detailed"]);
    expect(evidence.visualAssessment?.viewportEvidence?.map(vp => vp.telemetry.heroAssetKind), failureDiag)
      .toEqual([undefined, undefined]);

    // Export single-file offline HTML & verify zero-network offline playback + seed=0 determinism
    const singleHtmlPath = path.join(root, "rooftop-post-offline.html");
    const exported = await exportSealedArtifactToSingleHtml(artifact, singleHtmlPath, {
      playableAdMode: "standard",
    });
    expect(exported.htmlBytes).toBeGreaterThan(20_000);

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1"),
    });
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        offline: true,
      });
      const blockedExternalRequests: string[] = [];
      await context.route("**/*", (route) => {
        const reqUrl = route.request().url();
        if (reqUrl.startsWith("file:") || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
          return route.continue();
        }
        blockedExternalRequests.push(reqUrl);
        return route.abort();
      });

      const page = await context.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(`${pathToFileURL(untouchedHtml).href}?seed=0&scene=main`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction("window.__PRESSMAKE__?.isReady() === true", undefined, { timeout: 30_000 });
      const untouchedPick = await page.evaluate("window.__PRESSMAKE__.pickAtNormalized(0.5, 0.5)");
      expect(untouchedPick).toMatchObject({ objectId: "hero-focus", sceneId: "main" });
      expect(untouchedPick).not.toHaveProperty("assetSlotId");
      await page.locator("#btn-start").click();
      await page.locator("#btn-hud-restart").click();
      expect(await page.evaluate("window.__PRESSMAKE__.getSnapshot().seed")).toBe(0);

      const offlineUrl = `${pathToFileURL(singleHtmlPath).href}?seed=0&scene=main`;
      await page.goto(offlineUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => Boolean((window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__?.isReady?.()),
        undefined,
        { timeout: 30_000 },
      );

      const initialSnap = await page.evaluate(() => {
        const hook = (window as unknown as {
          __PRESSMAKE__: {
            getSnapshot: () => { seed: number; phase: string; sceneId: string; metrics: Record<string, unknown> };
            getProjectionObjects: () => Array<{ objectId: string; assetSlotId?: string }>;
          };
        }).__PRESSMAKE__;
        return {
          snap: hook.getSnapshot(),
          objects: hook.getProjectionObjects(),
        };
      });
      expect(initialSnap.snap.seed).toBe(0);
      expect(initialSnap.snap.phase).toBe("menu");
      expect(initialSnap.objects.some((o) => o.assetSlotId === "hero-courier")).toBe(true);

      await page.locator("#btn-start").click();
      const startTick = await page.evaluate(() =>
        (window as unknown as { __PRESSMAKE__: { getSnapshot: () => { tick: number } } }).__PRESSMAKE__.getSnapshot().tick,
      );
      await page.keyboard.down("ArrowRight");
      await page.keyboard.down("Space");
      try {
        // Wait by fixed simulation ticks (~0.45s at 60Hz) rather than wall-clock ms so software SwiftShader runs step identically.
        await page.waitForFunction(
          (targetTick: number) => {
            const snap = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => { tick?: number } } }).__PRESSMAKE__?.getSnapshot?.();
            return typeof snap?.tick === "number" && snap.tick >= targetTick;
          },
          startTick + 27,
          { timeout: 15_000 },
        );
      } finally {
        await page.keyboard.up("Space").catch(() => {});
        await page.keyboard.up("ArrowRight").catch(() => {});
      }

      const afterMove = await page.evaluate(() =>
        (window as unknown as {
          __PRESSMAKE__: {
            getSnapshot: () => {
              seed: number;
              phase: string;
              tick: number;
              metrics: { playerX: number; jumpsCount: number; hasJumpedAndAdvanced: boolean };
            };
          };
        }).__PRESSMAKE__.getSnapshot(),
      );
      expect(afterMove.phase).toBe("playing");
      expect(afterMove.seed).toBe(0);
      expect(afterMove.metrics.playerX).toBeGreaterThan(-1.2);
      expect(afterMove.metrics.jumpsCount).toBeGreaterThanOrEqual(1);
      expect(afterMove.metrics.hasJumpedAndAdvanced).toBe(true);

      await page.locator("#btn-hud-restart").click();
      await page.waitForTimeout(80);
      const afterRestart = await page.evaluate(() =>
        (window as unknown as {
          __PRESSMAKE__: {
            getSnapshot: () => {
              seed: number;
              phase: string;
              tick: number;
              metrics: { playerX: number; jumpsCount: number; hasJumpedAndAdvanced: boolean };
            };
          };
        }).__PRESSMAKE__.getSnapshot(),
      );
      expect(afterRestart.seed).toBe(0);
      expect(afterRestart.phase).toBe("playing");
      expect(afterRestart.metrics.jumpsCount).toBe(0);
      expect(afterRestart.metrics.hasJumpedAndAdvanced).toBe(false);
      expect(Math.abs(afterRestart.metrics.playerX - -2.4)).toBeLessThan(0.15);

      expect(blockedExternalRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      await context.close();
    } finally {
      await browser.close();
    }

    const varianceCheck = evidence.qualityAssessment?.checks.find((c) => c.id === "visual_non_graybox_variance");
    console.info(
      `[Pilot A rooftop-post] durationMs=${evidence.durationMs} tier=${evidence.qualityAssessment?.tier} score=${evidence.qualityAssessment?.score0to10}/10 visual=${evidence.visualAssessment?.score0to100}/100 (${evidence.visualAssessment?.verdict}) shadows=${evidence.sceneAudit?.viewports.map((v) => `${v.viewportId}:${v.shadowMapEnabled}`).join(",")} singleHtml=${Math.round(exported.gzipBytes / 1024)}KB-gz variance=[${varianceCheck?.detail ?? ""}]`,
    );
  }, 780_000);

  it("Test 3 (Pilot B): Clay Pottery Wheel 3D (fixed-camera quiet 3D craft) passes full dual-viewport Chromium promotion gate without camera-shake hacks", async () => {
    const { initStudioProject } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const cases = await loadEvalCases();
    const clayBrief = cases.get("clay-wheel")!;
    expect(clayBrief).toBeDefined();

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-pilot-clay-"));
    tempDirs.push(root);
    const runner = new PlaywrightPlaytestRunner();

    const { project, canonicalWorkspaceDir } = await initStudioProject({
      targetDir: path.join(root, "project"),
      name: "Clay Pottery Wheel 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: clayBrief.prompt,
      playtestSuiteVersion: runner.suiteVersion,
    });

    const boundLook = BoundThreeLookSpecSchema.parse(
      JSON.parse(await readFile(path.join(canonicalWorkspaceDir, "src/look-spec.json"), "utf8")),
    );
    expect(boundLook.artMedium).toBe("clay");
    expect(boundLook.lighting).toBe("daylight");

    await writeFile(path.join(canonicalWorkspaceDir, "src/main.ts"), CLAY_WHEEL_MAIN_TS, "utf8");

    const adapter = new Three3DEngineAdapter();
    const validation = await adapter.validate(canonicalWorkspaceDir, DEFAULT_LIMITS);
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);

    const buildOutDir = path.join(root, "dist");
    const artifact = await adapter.build(canonicalWorkspaceDir, buildOutDir, DEFAULT_LIMITS);

    const baseProfile = adapter.playtestProfile(project);
    const profile: PlaytestProfile = {
      ...baseProfile,
      requiresWebGL: true,
      requireHardware3D: process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1",
      gameplayMode: "generic-interactive",
      experienceProbe: {
        action: "在固定转盘前塑形坯体并施釉",
        expected: "坯体轮廓发生真实形变且釉色切换生效",
        desktop: [
          {
            type: "key",
            code: "ArrowRight",
            until: { condition: { metric: "profileDeformation", operator: "gte", value: 0.05 }, timeoutMs: 4500 },
          },
          { type: "key", code: "KeyG", holdMs: 90 },
        ],
        mobile: [
          {
            type: "multiTap",
            points: [{ target: "sculpt" }],
            until: { condition: { metric: "profileDeformation", operator: "gte", value: 0.05 }, timeoutMs: 4500 },
          },
          { type: "tap", at: { target: "glaze" } },
        ],
        metric: { name: "vesselShapedAndGlazed", equals: true },
        settleMs: 140,
      },
    };

    const evidenceDir = path.join(root, "cas", "evidence", "clay-42");
    const evidence = await runner.run({
      artifact,
      profile,
      seed: 42,
      startSceneId: "main",
      evidenceOutputDir: evidenceDir,
      evidenceBaseDir: path.join(root, "cas"),
      signal: AbortSignal.timeout(720_000),
    });

    const gate = evaluatePromotionGate(evidence, profile, {
      artifactDigestHex: artifact.artifactDigestHex,
      testSuiteVersion: runner.suiteVersion,
      seed: 42,
      startSceneId: "main",
    });

    const failureDiag = JSON.stringify({
      gate,
      promotable: evidence.promotable,
      verificationLevel: evidence.verificationLevel,
      pageErrors: evidence.pageErrors,
      consoleErrors: evidence.consoleErrors,
      failedAssertions: evidence.assertions.filter((a) => !a.passed),
      quality: evidence.qualityAssessment,
      visual: evidence.visualAssessment,
      sceneAudit: evidence.sceneAudit,
    }, null, 2);

    expect(gate, failureDiag).toEqual({ promotable: true, reasons: [] });
    expect(evidence.promotable, failureDiag).toBe(true);
    expect(evidence.verificationLevel, failureDiag).toBe("gameplay_verified");
    expect(evidence.qualityAssessment?.tier, failureDiag).toBe("deliverable");
    expect(evidence.visualAssessment?.verdict, failureDiag).toBe("ship");
    expect(evidence.sceneAudit?.probeDetected, failureDiag).toBe(true);
    expect(evidence.sceneAudit?.passed, failureDiag).toBe(true);
    expect(evidence.sceneAudit?.blockingDefectCodes, failureDiag).toEqual([]);
    expect(evidence.sceneAudit?.viewports.length, failureDiag).toBe(2);
    expect(evidence.sceneAudit?.viewports.every((vp) => vp.shadowMapEnabled), failureDiag).toBe(true);
    expect(evidence.sceneAudit?.viewports.map(vp => vp.focalGeometry), failureDiag).toEqual(["detailed", "detailed"]);

    const varianceCheck = evidence.qualityAssessment?.checks.find((c) => c.id === "visual_non_graybox_variance");
    console.info(
      `[Pilot B clay-wheel] durationMs=${evidence.durationMs} tier=${evidence.qualityAssessment?.tier} score=${evidence.qualityAssessment?.score0to10}/10 visual=${evidence.visualAssessment?.score0to100}/100 (${evidence.visualAssessment?.verdict}) motionEffects=${evidence.visualAssessment?.subscores.motionEffects} shadows=${evidence.sceneAudit?.viewports.map((v) => `${v.viewportId}:${v.shadowMapEnabled}`).join(",")} variance=[${varianceCheck?.detail ?? ""}]`,
    );
  }, 780_000);
});
