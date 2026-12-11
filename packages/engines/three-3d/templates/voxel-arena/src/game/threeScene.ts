import * as THREE from "three";
import {
  createFixedStepPresentation,
  lerpPresentationAngle,
  lerpPresentationValue,
  samplePlaytestSimulationTick,
  type FixedStepPresentation,
} from "@pressmake/game-sdk";
import {
  createCombatJuicePack,
  type CombatJuicePack,
} from "@pressmake/three-runtime/combat-juice";
import {
  bindSceneLiveArtRecipe,
  type LiveArtRecipeBinding,
  type LiveArtRecipeDescriptor,
  type LiveArtRecipePatchResponse,
} from "@pressmake/three-runtime/live-art-recipe";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import {
  applyCharacterRimReadability,
  createArenaLightingRig,
  createContactShadowPool,
  type ArenaLightingRigHandle,
  type ContactShadowPoolHandle,
} from "@pressmake/three-runtime/render-pipeline";
import { ARENA_HALF_EXTENT, type SimEvent, type SimInput, type VoxelArenaSim } from "./sim.js";

export interface ProjectedObject {
  sceneId: string;
  objectId: string;
  parentId?: string;
  worldPos?: { x: number; y: number; z: number };
  visible?: boolean;
  pickable?: boolean;
  editableProps?: LiveArtRecipeDescriptor["editableProps"];
  props?: Record<string, string | number | boolean | null>;
  label: string;
  kind: "scene" | "player" | "goal" | "hazard" | "collectible" | "prop" | "art_recipe";
  screenBounds?: ScreenBounds;
}

interface ScreenBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

const SCENE_ROOT_ID = "scene-root";

interface PickableEntry {
  objectId: string;
  label: string;
  kind: ProjectedObject["kind"];
  object3d: THREE.Object3D;
}

function boxCorners(box: THREE.Box3): THREE.Vector3[] {
  const corners: THREE.Vector3[] = [];
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) {
        corners.push(new THREE.Vector3(x, y, z));
      }
    }
  }
  return corners;
}

// Include the deck thickness, elevated crystal tips, and the mech at every reachable edge.
const FRAME_EXTENT = ARENA_HALF_EXTENT + 1.4;
const ARENA_FRAME_CORNERS = boxCorners(new THREE.Box3(
  new THREE.Vector3(-FRAME_EXTENT, -1.2, -FRAME_EXTENT),
  new THREE.Vector3(FRAME_EXTENT, 6, FRAME_EXTENT),
));

export class VoxelArenaThreeScene {
  private readonly container: HTMLElement;
  private readonly sim: VoxelArenaSim;
  private readonly readInput: () => SimInput;
  private readonly onEvents: (events: SimEvent[]) => void;

  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(48, 16 / 9, 0.2, 260);
  private readonly raycaster = new THREE.Raycaster();
  private readonly staticPickables: PickableEntry[] = [];

  private renderer: THREE.WebGLRenderer | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private fallbackCtx: CanvasRenderingContext2D | null = null;
  private usingWebGL = false;

  private mechGroup!: THREE.Group;
  private coreGroup!: THREE.Group;
  private pulseRing!: THREE.Mesh;
  private selectionRing!: THREE.Mesh;
  private readonly droneMeshes = new Map<string, THREE.Mesh>();
  private readonly boltMeshes = new Map<string, THREE.Mesh>();
  private readonly droneGeo = new THREE.OctahedronGeometry(0.85, 0);
  private readonly droneMat = applyCharacterRimReadability(
    new THREE.MeshStandardMaterial({
      color: 0xfb7185,
      emissive: 0x5c1122,
      roughness: 0.34,
      metalness: 0.18,
    }),
    { color: "#ff9bb3", strength: 0.5, power: 2.5 },
  );
  private readonly boltGeo = new THREE.SphereGeometry(0.24, 6, 6);
  private readonly boltMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });

  private lightingRig: ArenaLightingRigHandle | null = null;
  private contactShadows: ContactShadowPoolHandle | null = null;
  private combatJuice: CombatJuicePack | null = null;
  private readonly prevDroneTrack = new Map<string, { x: number; z: number; hp: number }>();
  private readonly nextDroneTrack = new Map<string, { x: number; z: number; hp: number }>();
  private firstKillTriggered = false;

  private selectedObjectId: string | null = null;
  private activeArtRecipe: BoundArtRecipe | null = null;
  private liveArt!: LiveArtRecipeBinding;
  private heroTextureLoaded = false;
  private ready = false;
  private disposed = false;
  private heroImage: HTMLImageElement | null = null;
  private readonly motionPreference = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  private presentationTick = 0;
  private renderTime = 0;
  private accumSec = 0;
  private lastTs: number | null = null;
  private lastObservedSimTick = 0;
  private rafId = 0;
  private readonly onResize = () => this.handleResize();
  private readonly presentation: FixedStepPresentation<{
    player: { x: number; z: number; facing: number };
    enemies: ReadonlyArray<{ id: string; x: number; z: number }>;
    bolts: ReadonlyArray<{ id: string; x: number; z: number }>;
  }>;
  private activeRenderPose: {
    player: { x: number; z: number; facing: number };
    enemies: ReadonlyArray<{ id: string; x: number; z: number }>;
    bolts: ReadonlyArray<{ id: string; x: number; z: number }>;
  };

  constructor(
    container: HTMLElement,
    sim: VoxelArenaSim,
    readInput: () => SimInput,
    onEvents: (events: SimEvent[]) => void,
    heroAssetUrl?: string,
  ) {
    this.container = container;
    this.sim = sim;
    this.readInput = readInput;
    this.onEvents = onEvents;
    const initialPose = this.readCurrentPose();
    this.activeRenderPose = initialPose;
    this.lastObservedSimTick = sim.state.tick;
    this.presentation = createFixedStepPresentation(
      initialPose,
      (src) => ({
        player: { ...src.player },
        enemies: src.enemies.map((e) => ({ ...e })),
        bolts: src.bolts.map((b) => ({ ...b })),
      }),
      (prev, next, alpha) => {
        const prevEnemies = new Map(prev.enemies.map((e) => [e.id, e]));
        const prevBolts = new Map(prev.bolts.map((b) => [b.id, b]));
        return {
          player: {
            x: lerpPresentationValue(prev.player.x, next.player.x, alpha),
            z: lerpPresentationValue(prev.player.z, next.player.z, alpha),
            facing: lerpPresentationAngle(prev.player.facing, next.player.facing, alpha),
          },
          enemies: next.enemies.map((e) => {
            const p = prevEnemies.get(e.id);
            return p
              ? {
                  id: e.id,
                  x: lerpPresentationValue(p.x, e.x, alpha),
                  z: lerpPresentationValue(p.z, e.z, alpha),
                }
              : { ...e };
          }),
          bolts: next.bolts.map((b) => {
            const p = prevBolts.get(b.id);
            return p
              ? {
                  id: b.id,
                  x: lerpPresentationValue(p.x, b.x, alpha),
                  z: lerpPresentationValue(p.z, b.z, alpha),
                }
              : { ...b };
          }),
        };
      },
    );

    this.initRenderer();
    this.buildScene(heroAssetUrl);
    this.handleResize();
    window.addEventListener("resize", this.onResize);
    this.ready = true;
    this.renderFrame();
    this.rafId = window.requestAnimationFrame((t) => this.loop(t));
  }

  private readCurrentPose() {
    const s = this.sim.state;
    return {
      player: { x: s.player.x, z: s.player.z, facing: s.player.facing },
      enemies: s.enemies.map((e) => ({ id: e.id, x: e.x, z: e.z })),
      bolts: s.bolts.map((b) => ({ id: b.id, x: b.x, z: b.z })),
    };
  }

  resetTiming(seed = this.sim.state.seed): void {
    this.accumSec = 0;
    this.lastTs = null;
    this.prevDroneTrack.clear();
    this.nextDroneTrack.clear();
    this.firstKillTriggered = false;
    this.presentationTick = 0;
    this.renderTime = 0;
    const pose = this.readCurrentPose();
    this.activeRenderPose = pose;
    this.presentation.reset(pose);
    this.lastObservedSimTick = this.sim.state.tick;
    this.combatJuice?.reset(seed);
  }

  private get reducedMotion(): boolean {
    return Boolean(this.sim.tuning.reducedMotion || this.motionPreference?.matches);
  }

  private initRenderer(): void {
    const webglCanvas = document.createElement("canvas");
    webglCanvas.setAttribute("aria-label", "Voxel Arena 3D canvas");
    this.container.replaceChildren(webglCanvas);

    let gl2: WebGL2RenderingContext | null = null;
    try {
      gl2 = webglCanvas.getContext("webgl2", { antialias: true, alpha: false });
      if (gl2) {
        this.renderer = new THREE.WebGLRenderer({
          canvas: webglCanvas,
          context: gl2,
          antialias: true,
          powerPreference: "high-performance",
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.setClearColor(0x0b1220, 1);
        this.usingWebGL = true;
        return;
      }
    } catch {
      // Fall back to fresh Canvas2D
    }

    const fallbackCanvas = document.createElement("canvas");
    fallbackCanvas.setAttribute("aria-label", "Voxel Arena 3D canvas");
    this.container.replaceChildren(fallbackCanvas);
    gl2?.getExtension("WEBGL_lose_context")?.loseContext();
    this.renderer?.dispose();
    this.renderer = null;
    this.fallbackCanvas = fallbackCanvas;
    this.fallbackCtx = fallbackCanvas.getContext("2d");
    this.usingWebGL = false;
  }

  private buildScene(heroAssetUrl?: string): void {
    this.lightingRig = createArenaLightingRig(this.scene, {
      preset: "twilight-clash",
      renderer: this.renderer,
      shadowExtent: ARENA_HALF_EXTENT + 4,
    });

    // Floating voxel bastion deck
    const deck = new THREE.Mesh(
      new THREE.BoxGeometry(ARENA_HALF_EXTENT * 2, 1.2, ARENA_HALF_EXTENT * 2),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.72, metalness: 0.16 }),
    );
    deck.position.y = -0.6;
    deck.receiveShadow = true;
    this.scene.add(deck);

    const grid = new THREE.GridHelper(ARENA_HALF_EXTENT * 2, 14, 0x38bdf8, 0x334155);
    grid.position.y = 0.02;
    this.scene.add(grid);

    // Corner crystal pylons
    const pylonMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.56, metalness: 0.22 });
    const crystalMat = applyCharacterRimReadability(
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0c4a6e, roughness: 0.22, metalness: 0.2 }),
      { color: "#7ceeff", strength: 0.45, power: 2.4 },
    );
    for (const p of this.sim.pylons) {
      const g = new THREE.Group();
      const base = new THREE.Mesh(new THREE.BoxGeometry(1.8, p.height, 1.8), pylonMat);
      base.position.y = p.height * 0.5;
      base.castShadow = true;
      base.receiveShadow = true;
      const tip = new THREE.Mesh(new THREE.OctahedronGeometry(0.9, 0), crystalMat);
      tip.position.y = p.height + 0.9;
      tip.castShadow = true;
      g.add(base, tip);
      g.position.set(p.x, 0, p.z);
      this.scene.add(g);
      this.staticPickables.push({
        objectId: p.id,
        label: `晶体塔 #${p.id.replace("pylon-", "").toUpperCase()}`,
        kind: "prop",
        object3d: g,
      });
    }

    // Central Star Core
    this.coreGroup = new THREE.Group();
    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(1.7, 2.1, 0.9, 6),
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.48, metalness: 0.25 }),
    );
    pedestal.position.y = 0.45;
    pedestal.castShadow = true;
    pedestal.receiveShadow = true;
    const coreGem = new THREE.Mesh(
      new THREE.OctahedronGeometry(1.45, 0),
      applyCharacterRimReadability(
        new THREE.MeshStandardMaterial({ color: 0xfbbf24, emissive: 0x78350f, roughness: 0.2, metalness: 0.25 }),
        { color: "#ffe58f", strength: 0.52, power: 2.3 },
      ),
    );
    coreGem.position.y = 2.4;
    coreGem.castShadow = true;
    this.coreGroup.add(pedestal, coreGem);
    this.scene.add(this.coreGroup);
    this.staticPickables.push({
      objectId: "star-core",
      label: "中央星核",
      kind: "goal",
      object3d: this.coreGroup,
    });

    // Hero voxel mech
    this.mechGroup = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(1.4, 1.35, 1.25),
      applyCharacterRimReadability(
        new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.28, metalness: 0.24 }),
        { color: "#8ef2ff", strength: 0.55, power: 2.4 },
      ),
    );
    body.position.y = 0.7;
    body.castShadow = true;
    const visor = new THREE.Mesh(
      new THREE.BoxGeometry(1.0, 0.35, 0.25),
      new THREE.MeshStandardMaterial({ color: 0xfbbf24, emissive: 0x92400e, roughness: 0.25 }),
    );
    visor.position.set(0, 0.95, 0.62);
    const leftArm = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 0.85, 0.55),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.36, metalness: 0.22 }),
    );
    leftArm.position.set(-0.95, 0.65, 0.15);
    leftArm.castShadow = true;
    const rightArm = leftArm.clone();
    rightArm.position.x = 0.95;
    this.mechGroup.add(body, visor, leftArm, rightArm);
    this.scene.add(this.mechGroup);
    this.staticPickables.push({
      objectId: "hero-mech",
      label: "方格机甲",
      kind: "player",
      object3d: this.mechGroup,
    });

    // Pooled grounding contact shadows + 3D combat juice VFX (single-draw-call pools, zero GC churn)
    this.contactShadows = createContactShadowPool(this.scene, {
      maxShadows: 32,
      color: this.lightingRig.getPreset().contactShadowColor,
      opacity: this.lightingRig.getPreset().contactShadowOpacity,
      yOffset: 0.032,
    });
    this.combatJuice = createCombatJuicePack({
      scene: this.scene,
      seed: this.sim.state.seed,
      groundY: 0.08,
      reducedMotion: this.reducedMotion,
      cameraShake: { maxOffsetX: 0.28, maxOffsetY: 0.2, maxOffsetZ: 0.14, decayPerSec: 2.8 },
      vfx: { maxRings: 24, maxSparks: 160, maxFloating: 16 },
    });
    this.combatJuice.actors.registerActor(this.mechGroup);
    this.combatJuice.actors.registerActor(this.coreGroup);

    if (heroAssetUrl) {
      const img = new Image();
      this.heroImage = img;
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (this.disposed) return;
        this.heroTextureLoaded = true;
        if (this.usingWebGL) {
          const tex = new THREE.Texture(img);
          tex.needsUpdate = true;
          tex.colorSpace = THREE.SRGBColorSpace;
          const crest = new THREE.Mesh(
            new THREE.PlaneGeometry(1.1, 1.1),
            new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide }),
          );
          crest.rotation.x = -Math.PI / 2;
          crest.position.set(0, 1.42, 0);
          this.mechGroup.add(crest);
        }
      };
      img.src = heroAssetUrl;
    }

    this.pulseRing = new THREE.Mesh(
      new THREE.RingGeometry(0.9, 1.15, 32),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.75, side: THREE.DoubleSide }),
    );
    this.pulseRing.rotation.x = -Math.PI / 2;
    this.pulseRing.position.y = 0.12;
    this.pulseRing.visible = false;
    this.scene.add(this.pulseRing);

    this.selectionRing = new THREE.Mesh(
      new THREE.RingGeometry(1.5, 1.85, 24),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24, side: THREE.DoubleSide }),
    );
    this.selectionRing.rotation.x = -Math.PI / 2;
    this.selectionRing.position.y = 0.08;
    this.selectionRing.visible = false;
    this.scene.add(this.selectionRing);

    this.liveArt = bindSceneLiveArtRecipe({
      scene: this.scene,
      renderer: this.renderer,
      tintMaterials: true,
      onApply: (recipe) => {
        this.activeArtRecipe = recipe;
      },
    });
  }

  private handleResize(): void {
    const w = Math.max(1, this.container.clientWidth || window.innerWidth || 1280);
    const h = Math.max(1, this.container.clientHeight || window.innerHeight || 720);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.renderer) {
      this.renderer.setSize(w, h, false);
    } else if (this.fallbackCanvas) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.fallbackCanvas.width = Math.round(w * dpr);
      this.fallbackCanvas.height = Math.round(h * dpr);
    }
  }

  private loop(now: number): void {
    if (this.disposed) return;
    this.stepFrame(now);
    if (!this.disposed) this.rafId = window.requestAnimationFrame((t) => this.loop(t));
  }

  stepFrame(now: number): void {
    if (this.disposed) return;
    const dt = this.lastTs === null
      ? 1 / 60
      : Math.min(0.05, Math.max(0, (now - this.lastTs) / 1000));
    this.lastTs = now;
    this.renderTime += dt;
    this.combatJuice?.setReducedMotion(this.reducedMotion);
    if (this.sim.state.phase === "playing") {
      if (this.sim.state.tick < this.lastObservedSimTick) {
        const freshPose = this.readCurrentPose();
        this.activeRenderPose = freshPose;
        this.presentation.reset(freshPose);
        this.lastObservedSimTick = this.sim.state.tick;
      }
      this.accumSec += dt;
      while (this.accumSec >= 1 / 60 && this.sim.state.phase === "playing") {
        this.accumSec -= 1 / 60;
        this.stepSimulation(this.readInput());
      }
    } else {
      this.accumSec = 0;
      const freshPose = this.readCurrentPose();
      this.activeRenderPose = freshPose;
      this.presentation.reset(freshPose);
      this.lastObservedSimTick = this.sim.state.tick;
      this.combatJuice?.step(dt);
    }
    this.renderFrame();
  }

  stepSimulation(input: SimInput): void {
    if (this.disposed) return;
    this.combatJuice?.setReducedMotion(this.reducedMotion);
    const presentation = this.combatJuice?.stepFixed();
    // Preserve a pose during impact without skipping simulation ticks or replay inputs.
    if (!presentation?.frozen) this.presentationTick += 1;
    const events = this.sim.step(input);
    this.lastObservedSimTick = this.sim.state.tick;
    this.handleCombatFeedback(events);
    this.updateDroneFeedback();
    this.presentation.capture(this.readCurrentPose());
    if (events.length > 0) this.onEvents(events);
    samplePlaytestSimulationTick();
  }

  private handleCombatFeedback(events: SimEvent[]): void {
    const juice = this.combatJuice;
    if (!juice) return;
    const s = this.sim.state;
    for (const ev of events) {
      if (ev.event === "game_start") {
        this.firstKillTriggered = false;
        continue;
      }
      if (ev.event === "pulse_burst") {
        juice.triggerSkill({
          position: [s.player.x, 0.8, s.player.z],
          target: this.mechGroup,
          colorHex: 0x38bdf8,
          accentHex: 0xfef08a,
          intensity: 1.05,
          skipAudio: true,
        });
      } else if (ev.event === "core_hit") {
        juice.triggerHit({
          tier: "heavy",
          position: [0, 1.5, 0],
          target: this.coreGroup,
          colorHex: 0xfb7185,
          accentHex: 0xfbbf24,
          intensity: 1.15,
          skipAudio: true,
        });
      } else if (ev.event === "run_clear") {
        juice.triggerKill({
          position: [0, 2.2, 0],
          label: "BASTION SECURED",
          colorHex: 0xfde047,
          accentHex: 0x38bdf8,
          skipHitStop: true,
          skipAudio: true,
        });
      }
    }
  }

  private updateDroneFeedback(): void {
    const s = this.sim.state;
    this.nextDroneTrack.clear();
    for (const enemy of s.enemies) {
      const target = this.getDroneMesh(enemy.id);
      const previous = this.prevDroneTrack.get(enemy.id);
      if (previous && enemy.hp < previous.hp && s.phase === "playing") {
        this.combatJuice?.triggerHit({
          tier: "normal", position: [enemy.x, 1.05, enemy.z], target,
          direction: [enemy.x - s.player.x, 0, enemy.z - s.player.z],
          colorHex: 0x38bdf8, accentHex: 0xfef08a, skipAudio: true,
        });
      }
      this.nextDroneTrack.set(enemy.id, { x: enemy.x, z: enemy.z, hp: enemy.hp });
    }
    for (const [id, previous] of this.prevDroneTrack) {
      if (!this.nextDroneTrack.has(id) && s.phase === "playing" && Math.hypot(previous.x, previous.z) > 2.2) {
        const isFirst = !this.firstKillTriggered && s.kills >= 1;
        if (isFirst) this.firstKillTriggered = true;
        this.combatJuice?.triggerHit({
          tier: isFirst ? "ko" : "normal", position: [previous.x, 1.0, previous.z],
          colorHex: isFirst ? 0xfde047 : 0xfb7185, accentHex: 0x38bdf8,
          ...(isFirst ? { label: "FIRST BLOOD" } : {}), intensity: isFirst ? 1.1 : 0.9, skipAudio: true,
        });
      }
    }
    this.prevDroneTrack.clear();
    for (const [id, entry] of this.nextDroneTrack) this.prevDroneTrack.set(id, entry);
  }

  private getDroneMesh(id: string): THREE.Mesh {
    const existing = this.droneMeshes.get(id);
    if (existing) return existing;
    const mesh = new THREE.Mesh(this.droneGeo, this.droneMat);
    mesh.castShadow = true;
    this.scene.add(mesh);
    this.droneMeshes.set(id, mesh);
    return mesh;
  }

  private syncTransforms(): void {
    const s = this.sim.state;
    if (s.tick < this.lastObservedSimTick) {
      const freshPose = this.readCurrentPose();
      this.activeRenderPose = freshPose;
      this.presentation.reset(freshPose);
      this.lastObservedSimTick = s.tick;
    }
    const remainder = s.phase === "playing" ? this.accumSec : 1 / 60;
    const pose = this.presentation.sample(remainder, 1 / 60);
    this.activeRenderPose = pose;
    const playerPose = pose.player;

    this.mechGroup.position.set(playerPose.x, 0, playerPose.z);
    this.mechGroup.rotation.y = playerPose.facing;
    this.coreGroup.rotation.y = this.reducedMotion ? 0 : this.renderTime * 1.2;

    const follow = this.reducedMotion || this.camera.aspect < 1 ? 0 : 0.25;
    const shake = this.combatJuice?.cameraShake.getState();
    const shakeX = shake ? shake.offsetX : 0;
    const shakeY = shake ? shake.offsetY : 0;
    const shakeZ = shake ? shake.offsetZ : 0;
    this.camera.position.set(playerPose.x * follow + shakeX, 21.5 + shakeY, 22.5 + playerPose.z * follow + shakeZ);
    this.camera.lookAt(playerPose.x * follow * 0.6, 0, playerPose.z * follow * 0.6);
    this.camera.updateMatrixWorld(true);
    this.fitArenaInCamera();

    if (s.pulseFxTicks > 0) {
      const progress = 1 - s.pulseFxTicks / 18;
      const scale = 1 + progress * this.sim.tuning.pulseRadius;
      this.pulseRing.visible = true;
      this.pulseRing.position.set(playerPose.x, 0.14, playerPose.z);
      this.pulseRing.scale.set(scale, scale, 1);
    } else {
      this.pulseRing.visible = false;
    }

    // Sync drone meshes from the interpolated presentation pose.
    const activeDroneIds = new Set<string>();
    for (const e of pose.enemies) {
      activeDroneIds.add(e.id);
      const mesh = this.getDroneMesh(e.id);
      const knock = this.combatJuice?.actors.getKnockbackOffset(mesh);
      mesh.position.set(e.x + (knock ? knock.x : 0), 1.05 + (knock ? knock.y * 0.35 : 0), e.z + (knock ? knock.z : 0));
      mesh.rotation.y = this.reducedMotion ? 0 : this.renderTime * 3.0;
    }
    for (const [id, mesh] of this.droneMeshes) {
      if (!activeDroneIds.has(id)) {
        this.combatJuice?.actors.restoreActor(mesh);
        this.scene.remove(mesh);
        this.droneMeshes.delete(id);
      }
    }

    // Grounding contact shadows for mech, star core, pylons, and every active drone (1 draw call!)
    if (this.contactShadows) {
      this.contactShadows.beginFrame();
      this.contactShadows.pushShadow(0, 0, 2.65, 2.65);
      for (const p of this.sim.pylons) {
        this.contactShadows.pushShadow(p.x, p.z, 1.68, 1.68);
      }
      this.contactShadows.pushShadow(playerPose.x, playerPose.z, 1.48, 1.48);
      for (const e of pose.enemies) {
        this.contactShadows.pushShadow(e.x, e.z, 1.12, 1.12);
      }
      this.contactShadows.commit();
    }

    // Sync laser bolts
    const activeBoltIds = new Set<string>();
    for (const b of pose.bolts) {
      activeBoltIds.add(b.id);
      let mesh = this.boltMeshes.get(b.id);
      if (!mesh) {
        mesh = new THREE.Mesh(this.boltGeo, this.boltMat);
        this.scene.add(mesh);
        this.boltMeshes.set(b.id, mesh);
      }
      mesh.position.set(b.x, 1.0, b.z);
    }
    for (const [id, mesh] of this.boltMeshes) {
      if (!activeBoltIds.has(id)) {
        this.scene.remove(mesh);
        this.boltMeshes.delete(id);
      }
    }

    const selected = this.allPickables().find((p) => p.objectId === this.selectedObjectId);
    if (selected) {
      this.selectionRing.visible = true;
      this.selectionRing.position.set(selected.object3d.position.x, 0.08, selected.object3d.position.z);
    } else {
      this.selectionRing.visible = false;
    }
    this.scene.updateMatrixWorld(true);
  }

  private fitArenaInCamera(): void {
    const halfFovTan = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const cameraSpace = new THREE.Vector3();
    let zoom = 1;
    for (const corner of ARENA_FRAME_CORNERS) {
      cameraSpace.copy(corner).applyMatrix4(this.camera.matrixWorldInverse);
      const halfHeight = -cameraSpace.z * halfFovTan * 0.94;
      const projectedExtent = Math.max(Math.abs(cameraSpace.x) / this.camera.aspect, Math.abs(cameraSpace.y));
      zoom = Math.min(zoom, halfHeight / projectedExtent);
    }
    if (zoom !== this.camera.zoom) {
      this.camera.zoom = zoom;
      this.camera.updateProjectionMatrix();
    }
  }

  private allPickables(): PickableEntry[] {
    const out = [...this.staticPickables];
    for (const e of this.sim.state.enemies) {
      const mesh = this.droneMeshes.get(e.id);
      if (mesh) {
        out.push({
          objectId: e.id,
          label: `红晶无人机 #${e.id.replace("drone-", "")}`,
          kind: "hazard",
          object3d: mesh,
        });
      }
    }
    return out;
  }

  private renderFrame(): void {
    this.syncTransforms();
    if (this.renderer) {
      this.renderer.render(this.scene, this.camera);
      return;
    }
    this.renderSoftware3DFallback();
  }

  private projectPoint(pos: THREE.Vector3): { x: number; y: number; visible: boolean } {
    const v = pos.clone().applyMatrix4(this.camera.matrixWorldInverse);
    const inFront = v.z < -this.camera.near;
    v.applyMatrix4(this.camera.projectionMatrix);
    return {
      x: (v.x + 1) * 0.5,
      y: (1 - v.y) * 0.5,
      visible: inFront && v.z >= -1 && v.z <= 1,
    };
  }

  private visiblePickables(entries = this.allPickables()): Array<{
    entry: PickableEntry;
    bounds: ScreenBounds;
    screenBounds: ScreenBounds;
  }> {
    const visible = [];
    for (const entry of entries) {
      if (!this.scene.visible || !entry.object3d.visible) continue;
      const points = boxCorners(new THREE.Box3().setFromObject(entry.object3d))
        .map((corner) => this.projectPoint(corner));
      if (points.some((point) => !point.visible)) continue;
      const left = Math.min(...points.map((point) => point.x));
      const top = Math.min(...points.map((point) => point.y));
      const right = Math.max(...points.map((point) => point.x));
      const bottom = Math.max(...points.map((point) => point.y));
      const x = Math.max(0, left);
      const y = Math.max(0, top);
      const w = Math.min(1, right) - x;
      const h = Math.min(1, bottom) - y;
      if (w <= 0 || h <= 0) continue;
      visible.push({
        entry,
        bounds: { x: left, y: top, w: right - left, h: bottom - top },
        screenBounds: { x, y, w, h },
      });
    }
    return visible;
  }

  private renderSoftware3DFallback(): void {
    const canvas = this.fallbackCanvas;
    const ctx = this.fallbackCtx;
    if (!canvas || !ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    const s = this.sim.state;

    const grad = ctx.createLinearGradient(0, 0, 0, h);
    if (this.activeArtRecipe) {
      grad.addColorStop(0, this.activeArtRecipe.palette.skyZenith);
      grad.addColorStop(1, this.activeArtRecipe.palette.skyHorizon);
    } else {
      grad.addColorStop(0, "#0b1220");
      grad.addColorStop(1, "#1e293b");
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Arena floor quad
    const corners = [
      this.projectPoint(new THREE.Vector3(-ARENA_HALF_EXTENT, 0, -ARENA_HALF_EXTENT)),
      this.projectPoint(new THREE.Vector3(ARENA_HALF_EXTENT, 0, -ARENA_HALF_EXTENT)),
      this.projectPoint(new THREE.Vector3(ARENA_HALF_EXTENT, 0, ARENA_HALF_EXTENT)),
      this.projectPoint(new THREE.Vector3(-ARENA_HALF_EXTENT, 0, ARENA_HALF_EXTENT)),
    ];
    ctx.fillStyle = this.activeArtRecipe ? this.activeArtRecipe.palette.surfaceBase : "#162033";
    ctx.strokeStyle = this.activeArtRecipe ? this.activeArtRecipe.palette.primary : "rgba(56, 189, 248, 0.35)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    corners.forEach((c, idx) => {
      if (idx === 0) ctx.moveTo(c.x * w, c.y * h);
      else ctx.lineTo(c.x * w, c.y * h);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    for (const b of this.activeRenderPose.bolts) {
      const p = this.projectPoint(new THREE.Vector3(b.x, 1.0, b.z));
      if (!p.visible) continue;
      ctx.fillStyle = "#7dd3fc";
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    if (s.pulseFxTicks > 0) {
      const playerPose = this.activeRenderPose.player;
      const pulse = this.projectPoint(new THREE.Vector3(playerPose.x, 0.14, playerPose.z));
      const edge = this.projectPoint(new THREE.Vector3(playerPose.x + this.pulseRing.scale.x, 0.14, playerPose.z));
      if (pulse.visible && edge.visible) {
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(pulse.x * w, pulse.y * h, Math.abs(edge.x - pulse.x) * w, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    const pickables = this.visiblePickables();
    for (const { entry, bounds } of pickables) {
      const x = bounds.x * w;
      const y = bounds.y * h;
      const bw = bounds.w * w;
      const bh = bounds.h * h;
      if (entry.kind === "goal") {
        ctx.fillStyle = "#fbbf24";
        ctx.beginPath();
        ctx.ellipse(x + bw / 2, y + bh / 2, bw / 2, bh / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (entry.kind === "prop") {
        ctx.fillStyle = "#475569";
        ctx.fillRect(x, y, bw, bh);
        ctx.fillStyle = "#38bdf8";
        ctx.fillRect(x, y, bw, bh * 0.32);
      } else {
        ctx.fillStyle = entry.kind === "player" ? "#38bdf8" : "#fb7185";
        ctx.fillRect(x, y, bw, bh);
        if (entry.kind === "player") {
          ctx.fillStyle = "#fbbf24";
          ctx.fillRect(x + bw * 0.2, y + bh * 0.25, bw * 0.6, bh * 0.2);
        }
      }
    }

    const selection = pickables.find(({ entry }) => entry.objectId === this.selectedObjectId);
    if (selection) {
      const b = selection.bounds;
      ctx.strokeStyle = "#fbbf24";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse((b.x + b.w / 2) * w, (b.y + b.h / 2) * h, b.w * w / 2 + 5, b.h * h / 2 + 5, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  private describePickable(entry: PickableEntry, screenBounds?: ScreenBounds): ProjectedObject {
    const { x, y, z } = entry.object3d.getWorldPosition(new THREE.Vector3());
    return {
      sceneId: this.sim.sceneId,
      objectId: entry.objectId, label: entry.label, kind: entry.kind,
      parentId: SCENE_ROOT_ID, worldPos: { x, y, z }, visible: Boolean(screenBounds),
      props: { type: entry.object3d.type, children: entry.object3d.children.length },
      ...(screenBounds ? { screenBounds } : {}),
    };
  }

  projectObjects(): ProjectedObject[] {
    this.syncTransforms();
    const entries = this.allPickables().slice(0, 126);
    const visible = new Map(this.visiblePickables(entries).map(({ entry, screenBounds }) => [entry, screenBounds]));
    return [{
      sceneId: this.sim.sceneId, objectId: SCENE_ROOT_ID, label: "Voxel Arena", kind: "scene",
      worldPos: { x: 0, y: 0, z: 0 }, visible: this.scene.visible,
      props: { renderer: this.getRendererType() },
    }, ...entries.map((entry) => this.describePickable(entry, visible.get(entry))),
    { ...this.liveArt.getDescriptor(this.sim.sceneId), sceneId: this.sim.sceneId }];
  }

  applyObjectPatch(
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ): LiveArtRecipePatchResponse | null {
    if (objectId === this.liveArt.descriptor.objectId) this.combatJuice?.actors.reset();
    return this.liveArt.applyObjectPatch(objectId, patch, meta);
  }

  pickAtNormalized(normX: number, normY: number): ProjectedObject | null {
    if (!(normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1)) return null;
    this.syncTransforms();
    const active = this.visiblePickables();
    if (!this.renderer) {
      for (let i = active.length - 1; i >= 0; i--) {
        const { bounds: b, entry, screenBounds } = active[i]!;
        const x = (normX - b.x) / b.w;
        const y = (normY - b.y) / b.h;
        const hit = entry.kind === "goal"
          ? (x - 0.5) ** 2 + (y - 0.5) ** 2 <= 0.25
          : x >= 0 && x <= 1 && y >= 0 && y <= 1;
        if (hit) return this.describePickable(entry, screenBounds);
      }
      return null;
    }
    const ndc = new THREE.Vector2(normX * 2 - 1, -(normY * 2 - 1));
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(active.map(({ entry }) => entry.object3d), true);
    if (hits.length > 0) {
      let cur: THREE.Object3D | null = hits[0]!.object;
      while (cur) {
        const matched = active.find(({ entry }) => entry.object3d === cur);
        if (matched) return this.describePickable(matched.entry, matched.screenBounds);
        cur = cur.parent;
      }
    }
    return null;
  }

  setSelectedObjectId(objectId: string | null): void {
    this.selectedObjectId = objectId;
  }

  isSceneReady(): boolean {
    return this.ready;
  }

  isHeroTextureLoaded(): boolean {
    return this.heroTextureLoaded;
  }

  getRendererType(): "webgl" | "canvas" {
    return this.usingWebGL ? "webgl" : "canvas";
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    window.cancelAnimationFrame(this.rafId);
    window.removeEventListener("resize", this.onResize);
    if (this.heroImage) {
      this.heroImage.onload = null;
      this.heroImage.removeAttribute("src");
      this.heroImage = null;
    }
    this.combatJuice?.dispose();
    this.contactShadows?.dispose();
    this.lightingRig?.dispose();
    this.liveArt?.dispose();
    const geometries = new Set<THREE.BufferGeometry>([this.droneGeo, this.boltGeo]);
    const materials = new Set<THREE.Material>([this.droneMat, this.boltMat]);
    const textures = new Set<THREE.Texture>();
    this.scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return;
      geometries.add(object.geometry);
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        materials.add(material);
        if ("map" in material && material.map instanceof THREE.Texture) textures.add(material.map);
      }
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    for (const texture of textures) texture.dispose();
    this.scene.clear();
    this.staticPickables.length = 0;
    this.droneMeshes.clear();
    this.boltMeshes.clear();
    this.prevDroneTrack.clear();
    this.nextDroneTrack.clear();
    if (this.renderer) {
      this.renderer.domElement.remove();
      this.renderer.dispose();
      this.renderer.forceContextLoss();
      this.renderer = null;
    }
    this.fallbackCanvas?.remove();
    this.fallbackCanvas = null;
    this.fallbackCtx = null;
  }
}
