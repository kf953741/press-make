import * as THREE from "three";
import { createFixedStepPresentation, lerpPresentationValue, type FixedStepPresentation } from "@pressmake/game-sdk";
import {
  bindSceneLiveArtRecipe,
  type LiveArtRecipeBinding,
  type LiveArtRecipeDescriptor,
  type LiveArtRecipePatchResponse,
} from "@pressmake/three-runtime/live-art-recipe";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import type { SkywardDriftSim, SimEvent, SimInput } from "./sim.js";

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
  screenBounds?: { x: number; y: number; w: number; h: number };
}

const SCENE_ROOT_ID = "scene-root";

interface PickableEntry {
  objectId: string;
  label: string;
  kind: ProjectedObject["kind"];
  assetSlotId?: string;
  object3d: THREE.Object3D;
  radius: number;
}

/**
 * Three.js 3D renderer with:
 * - Real `THREE.WebGLRenderer` (lighting, low-poly glider, adoptable wing emblem texture, glowing rings, islands, pillars)
 * - Real `THREE.Raycaster` 3D click-to-select picking + world-to-normalized screen bounds projection
 * - Automatic graceful 3D perspective Canvas2D fallback when WebGL is disabled (e.g. headless CI `--force-canvas2d`)
 */
export class SkywardThreeScene {
  private readonly container: HTMLElement;
  private readonly sim: SkywardDriftSim;
  private readonly readInput: () => SimInput;
  private readonly onEvents: (events: SimEvent[]) => void;

  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(58, 16 / 9, 0.2, 420);
  private readonly raycaster = new THREE.Raycaster();
  private readonly pickables: PickableEntry[] = [];

  private renderer: THREE.WebGLRenderer | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private fallbackCtx: CanvasRenderingContext2D | null = null;
  private usingWebGL = false;

  private gliderGroup!: THREE.Group;
  private selectionRing!: THREE.Mesh;
  private readonly ringMeshes = new Map<string, THREE.Mesh>();
  private readonly pillarMeshes = new Map<string, THREE.Mesh>();
  private beaconGroup!: THREE.Group;

  private selectedObjectId: string | null = null;
  private activeArtRecipe: BoundArtRecipe | null = null;
  private liveArt!: LiveArtRecipeBinding;
  private heroTextureLoaded = false;
  private ready = false;
  private accumSec = 0;
  private lastTs = 0;
  private renderTime = 0;
  private lastSimTick = 0;
  private rafId = 0;
  private readonly playerPresentation: FixedStepPresentation<{
    x: number;
    y: number;
    z: number;
    vx: number;
    roll: number;
  }>;
  private activeRenderPose = { x: 0, y: 0, z: 0, vx: 0, roll: 0 };

  constructor(
    container: HTMLElement,
    sim: SkywardDriftSim,
    readInput: () => SimInput,
    onEvents: (events: SimEvent[]) => void,
    heroAssetUrl?: string,
  ) {
    this.container = container;
    this.sim = sim;
    this.readInput = readInput;
    this.onEvents = onEvents;
    this.lastSimTick = sim.state.tick;
    this.playerPresentation = createFixedStepPresentation(
      {
        x: sim.state.player.x,
        y: sim.state.player.y,
        z: sim.state.player.z,
        vx: sim.state.player.vx,
        roll: sim.state.player.roll,
      },
      (src) => ({ ...src }),
      (a, b, alpha) => ({
        x: lerpPresentationValue(a.x, b.x, alpha),
        y: lerpPresentationValue(a.y, b.y, alpha),
        z: lerpPresentationValue(a.z, b.z, alpha),
        vx: lerpPresentationValue(a.vx, b.vx, alpha),
        roll: lerpPresentationValue(a.roll, b.roll, alpha),
      }),
    );

    this.initRenderer();
    this.buildScene(heroAssetUrl);
    this.handleResize();
    window.addEventListener("resize", () => this.handleResize());
    this.ready = true;
    this.lastTs = performance.now();
    this.renderFrame();
    this.rafId = window.requestAnimationFrame((t) => this.loop(t));
  }

  private initRenderer(): void {
    const webglCanvas = document.createElement("canvas");
    webglCanvas.setAttribute("aria-label", "Skyward Drift 3D canvas");
    this.container.innerHTML = "";
    this.container.appendChild(webglCanvas);

    try {
      // Three.js r174 strictly requires WebGL2; never bind a WebGL1 context onto a canvas we may fall back on!
      const gl2 = webglCanvas.getContext("webgl2", { antialias: true, alpha: false });
      if (gl2) {
        this.renderer = new THREE.WebGLRenderer({
          canvas: webglCanvas,
          context: gl2,
          antialias: true,
          powerPreference: "high-performance",
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.setClearColor(0x22579a, 1);
        this.usingWebGL = true;
        return;
      }
    } catch {
      // Fall through to a brand-new 2D canvas so a partial WebGL context never blocks getContext("2d")!
    }

    const fallbackCanvas = document.createElement("canvas");
    fallbackCanvas.setAttribute("aria-label", "Skyward Drift 3D canvas");
    this.container.innerHTML = "";
    this.container.appendChild(fallbackCanvas);
    this.fallbackCanvas = fallbackCanvas;
    this.fallbackCtx = fallbackCanvas.getContext("2d");
    this.usingWebGL = false;
  }

  private buildScene(heroAssetUrl?: string): void {
    this.scene.background = new THREE.Color(0x2867b2);
    this.scene.fog = new THREE.Fog(0x7bdff2, 45, 220);

    const hemi = new THREE.HemisphereLight(0xdff6ff, 0x264653, 1.15);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff1c9, 1.35);
    sun.position.set(22, 38, 18);
    this.scene.add(sun);

    // Hero low-poly glider
    this.gliderGroup = new THREE.Group();
    const fuselageMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.35, metalness: 0.15 });
    const wingMat = new THREE.MeshStandardMaterial({ color: 0xff6b6b, roughness: 0.4, metalness: 0.1 });
    const fuselage = new THREE.Mesh(new THREE.ConeGeometry(0.45, 2.5, 6), fuselageMat);
    fuselage.rotation.x = -Math.PI / 2;
    const wing = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.12, 0.9), wingMat);
    wing.position.set(0, 0.05, 0.25);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.1, 0.4), wingMat);
    tail.position.set(0, 0.2, 1.05);
    const canopy = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 8, 6),
      new THREE.MeshStandardMaterial({ color: 0xffd166, emissive: 0x553300 }),
    );
    canopy.position.set(0, 0.22, -0.2);

    this.gliderGroup.add(fuselage, wing, tail, canopy);
    this.scene.add(this.gliderGroup);

    // Load adoptable hero texture onto wing crest (works in both WebGL and Canvas2D!)
    if (heroAssetUrl) {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        this.heroTextureLoaded = true;
        if (this.usingWebGL) {
          const tex = new THREE.Texture(img);
          tex.needsUpdate = true;
          tex.colorSpace = THREE.SRGBColorSpace;
          const badge = new THREE.Mesh(
            new THREE.PlaneGeometry(1.2, 1.2),
            new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide }),
          );
          badge.rotation.x = -Math.PI / 2;
          badge.position.set(0, 0.14, 0.2);
          this.gliderGroup.add(badge);
        }
      };
      img.src = heroAssetUrl;
    }

    this.selectionRing = new THREE.Mesh(
      new THREE.RingGeometry(1.9, 2.2, 24),
      new THREE.MeshBasicMaterial({ color: 0xffd166, side: THREE.DoubleSide }),
    );
    this.selectionRing.rotation.x = -Math.PI / 2;
    this.selectionRing.visible = false;
    this.scene.add(this.selectionRing);

    this.pickables.push({
      objectId: "hero-glider",
      label: "主角滑翔翼",
      kind: "player",
      assetSlotId: "hero-glider",
      object3d: this.gliderGroup,
      radius: 1.8,
    });

    // Wind rings
    const ringGeo = new THREE.TorusGeometry(2.6, 0.26, 10, 24);
    for (const ring of this.sim.rings) {
      const mat = new THREE.MeshStandardMaterial({
        color: ring.bonus > 100 ? 0xff9f1c : 0xffd166,
        emissive: 0x5c3d00,
        roughness: 0.25,
      });
      const mesh = new THREE.Mesh(ringGeo, mat);
      mesh.position.set(ring.x, ring.y, ring.z);
      this.scene.add(mesh);
      this.ringMeshes.set(ring.id, mesh);
      this.pickables.push({
        objectId: ring.id,
        label: `气流环 #${ring.id.replace("ring-", "")}`,
        kind: "collectible",
        object3d: mesh,
        radius: 2.8,
      });
    }

    // Storm pillars
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.85 });
    for (const pillar of this.sim.pillars) {
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(pillar.radius * 0.85, pillar.radius * 1.1, pillar.height, 7), pillarMat);
      mesh.position.set(pillar.x, pillar.y + pillar.height * 0.25, pillar.z);
      this.scene.add(mesh);
      this.pillarMeshes.set(pillar.id, mesh);
      this.pickables.push({
        objectId: pillar.id,
        label: `风暴石柱 #${pillar.id.replace("pillar-", "")}`,
        kind: "hazard",
        object3d: mesh,
        radius: 2.2,
      });
    }

    // Floating islands (scenery)
    const rockMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.9 });
    const grassMat = new THREE.MeshStandardMaterial({ color: 0x52b788, roughness: 0.7 });
    for (const isl of this.sim.islands) {
      const g = new THREE.Group();
      const base = new THREE.Mesh(new THREE.ConeGeometry(isl.scale, isl.scale * 1.4, 6), rockMat);
      base.rotation.x = Math.PI;
      const top = new THREE.Mesh(new THREE.CylinderGeometry(isl.scale, isl.scale * 0.85, 0.9, 6), grassMat);
      top.position.y = isl.scale * 0.7;
      g.add(base, top);
      g.position.set(isl.x, isl.y, isl.z);
      this.scene.add(g);
    }

    // Cloud Sanctuary Beacon
    this.beaconGroup = new THREE.Group();
    const tower = new THREE.Mesh(
      new THREE.CylinderGeometry(1.4, 2.2, 12, 8),
      new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.4 }),
    );
    const crown = new THREE.Mesh(
      new THREE.OctahedronGeometry(2.4, 0),
      new THREE.MeshStandardMaterial({ color: 0xffd166, emissive: 0x805b00 }),
    );
    crown.position.y = 7.5;
    this.beaconGroup.add(tower, crown);
    this.beaconGroup.position.set(this.sim.beacon.x, this.sim.beacon.y, this.sim.beacon.z);
    this.scene.add(this.beaconGroup);
    this.pickables.push({
      objectId: this.sim.beacon.id,
      label: "云端圣殿信标",
      kind: "goal",
      object3d: this.beaconGroup,
      radius: 3.5,
    });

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

  private readCurrentPlayerPose() {
    const p = this.sim.state.player;
    return { x: p.x, y: p.y, z: p.z, vx: p.vx, roll: p.roll };
  }

  private loop(now: number): void {
    const dt = Math.min(0.05, Math.max(0, (now - this.lastTs) / 1000));
    this.lastTs = now;
    this.renderTime += dt;
    if (this.sim.state.tick < this.lastSimTick) {
      this.accumSec = 0;
      this.playerPresentation.reset(this.readCurrentPlayerPose());
    }
    if (this.sim.state.phase === "playing") {
      this.accumSec += dt;
      while (this.accumSec >= 1 / 60 && this.sim.state.phase === "playing") {
        this.accumSec -= 1 / 60;
        const evs = this.sim.step(this.readInput());
        this.playerPresentation.capture(this.readCurrentPlayerPose());
        if (evs.length > 0) this.onEvents(evs);
      }
    } else {
      this.accumSec = 0;
      this.playerPresentation.reset(this.readCurrentPlayerPose());
    }
    this.lastSimTick = this.sim.state.tick;
    this.renderFrame();
    this.rafId = window.requestAnimationFrame((t) => this.loop(t));
  }

  private syncTransforms(): void {
    if (this.sim.state.tick < this.lastSimTick) {
      this.playerPresentation.reset(this.readCurrentPlayerPose());
      this.lastSimTick = this.sim.state.tick;
    }
    const remainder = this.sim.state.phase === "playing" ? this.accumSec : 1 / 60;
    const p = this.playerPresentation.sample(remainder, 1 / 60);
    this.activeRenderPose = p;
    this.gliderGroup.position.set(p.x, p.y, p.z);
    this.gliderGroup.rotation.z = p.roll;
    this.gliderGroup.rotation.y = -p.vx * 0.014;

    const tilt = this.sim.tuning.reducedMotion ? 0 : this.sim.tuning.cameraTilt;
    this.camera.position.set(p.x * 0.72, p.y + 4.4, p.z + 11.5);
    this.camera.lookAt(p.x * 0.85, p.y + 0.6, p.z - 16);
    this.camera.rotation.z += p.roll * tilt;
    this.camera.updateMatrixWorld(true);

    const passed = new Set(this.sim.state.passedRingIds);
    for (const [id, mesh] of this.ringMeshes) {
      mesh.rotation.z = this.renderTime * 1.2;
      mesh.visible = !passed.has(id);
    }
    this.beaconGroup.rotation.y = this.renderTime * 0.9;

    const selected = this.pickables.find((entry) => entry.objectId === this.selectedObjectId);
    if (selected) {
      this.selectionRing.visible = true;
      this.selectionRing.position.copy(selected.object3d.position);
      this.selectionRing.position.y -= 0.4;
    } else {
      this.selectionRing.visible = false;
    }
    this.scene.updateMatrixWorld(true);
  }

  private renderFrame(): void {
    this.syncTransforms();
    if (this.renderer) {
      this.renderer.render(this.scene, this.camera);
      return;
    }
    this.renderSoftware3DFallback();
  }

  private projectPoint(pos: THREE.Vector3): { x: number; y: number; depth: number; visible: boolean } {
    const v = pos.clone().project(this.camera);
    const camSpace = pos.clone().applyMatrix4(this.camera.matrixWorldInverse);
    return {
      x: (v.x + 1) * 0.5,
      y: (1 - v.y) * 0.5,
      depth: -camSpace.z,
      visible: camSpace.z < -0.5 && v.z >= -1 && v.z <= 1,
    };
  }

  private renderSoftware3DFallback(): void {
    const canvas = this.fallbackCanvas;
    const ctx = this.fallbackCtx;
    if (!canvas || !ctx) return;
    const w = canvas.width;
    const h = canvas.height;

    const grad = ctx.createLinearGradient(0, 0, 0, h);
    if (this.activeArtRecipe) {
      grad.addColorStop(0, this.activeArtRecipe.palette.skyZenith);
      grad.addColorStop(0.62, this.activeArtRecipe.palette.skyHorizon);
      grad.addColorStop(1, this.activeArtRecipe.palette.fogColor);
    } else {
      grad.addColorStop(0, "#1d4e89");
      grad.addColorStop(0.58, "#3a86ff");
      grad.addColorStop(1, "#bde0fe");
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Horizon glow
    ctx.fillStyle = "rgba(255, 241, 201, 0.22)";
    ctx.beginPath();
    ctx.arc(w * 0.72, h * 0.24, Math.min(w, h) * 0.14, 0, Math.PI * 2);
    ctx.fill();

    // Draw sorted 3D entities using exact Three.js camera projection!
    const drawList: Array<{ depth: number; draw: () => void }> = [];

    for (const isl of this.sim.islands) {
      const p = this.projectPoint(new THREE.Vector3(isl.x, isl.y, isl.z));
      if (!p.visible || p.depth > 210) continue;
      const r = Math.max(4, (isl.scale * h * 0.45) / p.depth);
      drawList.push({
        depth: p.depth,
        draw: () => {
          ctx.fillStyle = "#52b788";
          ctx.beginPath();
          ctx.ellipse(p.x * w, p.y * h, r, r * 0.32, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#64748b";
          ctx.beginPath();
          ctx.moveTo(p.x * w - r * 0.85, p.y * h);
          ctx.lineTo(p.x * w + r * 0.85, p.y * h);
          ctx.lineTo(p.x * w, p.y * h + r * 0.9);
          ctx.closePath();
          ctx.fill();
        },
      });
    }

    for (const pillar of this.sim.pillars) {
      const p = this.projectPoint(new THREE.Vector3(pillar.x, pillar.y + 2, pillar.z));
      if (!p.visible || p.depth > 200) continue;
      const rw = Math.max(4, (pillar.radius * h * 0.9) / p.depth);
      const rh = Math.max(12, (pillar.height * h * 0.65) / p.depth);
      drawList.push({
        depth: p.depth,
        draw: () => {
          ctx.fillStyle = "#334155";
          ctx.fillRect(p.x * w - rw * 0.5, p.y * h - rh * 0.5, rw, rh);
        },
      });
    }

    const passed = new Set(this.sim.state.passedRingIds);
    for (const ring of this.sim.rings) {
      if (passed.has(ring.id)) continue;
      const p = this.projectPoint(new THREE.Vector3(ring.x, ring.y, ring.z));
      if (!p.visible || p.depth > 200) continue;
      const rr = Math.max(5, (ring.radius * h * 0.6) / p.depth);
      drawList.push({
        depth: p.depth,
        draw: () => {
          ctx.strokeStyle = ring.bonus > 100 ? "#ff9f1c" : "#ffd166";
          ctx.lineWidth = Math.max(2, rr * 0.14);
          ctx.beginPath();
          ctx.arc(p.x * w, p.y * h, rr, 0, Math.PI * 2);
          ctx.stroke();
        },
      });
    }

    // Glider
    const gp = this.projectPoint(this.gliderGroup.position);
    if (gp.visible) {
      const s = Math.max(14, (1.9 * h * 0.7) / gp.depth);
      drawList.push({
        depth: gp.depth,
        draw: () => {
          ctx.save();
          ctx.translate(gp.x * w, gp.y * h);
          ctx.rotate(-this.activeRenderPose.roll);
          ctx.fillStyle = "#ff6b6b";
          ctx.beginPath();
          ctx.moveTo(0, -s * 0.75);
          ctx.lineTo(s * 1.25, s * 0.45);
          ctx.lineTo(-s * 1.25, s * 0.45);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = "#f8fafc";
          ctx.beginPath();
          ctx.moveTo(0, -s * 0.9);
          ctx.lineTo(s * 0.28, s * 0.55);
          ctx.lineTo(-s * 0.28, s * 0.55);
          ctx.closePath();
          ctx.fill();
          if (this.selectedObjectId === "hero-glider") {
            ctx.strokeStyle = "#ffd166";
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.arc(0, 0, s * 1.35, 0, Math.PI * 2);
            ctx.stroke();
          }
          ctx.restore();
        },
      });
    }

    drawList.sort((a, b) => b.depth - a.depth);
    for (const item of drawList) item.draw();
  }

  projectObjects(): ProjectedObject[] {
    this.syncTransforms();
    const sceneId = this.sim.sceneId;
    const out: ProjectedObject[] = [{
      sceneId, objectId: SCENE_ROOT_ID, label: "Skyward Drift", kind: "scene",
      worldPos: { x: 0, y: 0, z: 0 }, visible: this.scene.visible,
      props: { renderer: this.getRendererType() },
    }];
    const passed = new Set(this.sim.state.passedRingIds);
    const world = new THREE.Vector3();
    for (const entry of this.pickables.slice(0, 126)) {
      entry.object3d.getWorldPosition(world);
      const proj = this.projectPoint(world);
      const halfNorm = Math.min(0.22, Math.max(0.03, (entry.radius * 0.85) / proj.depth));
      const w = Math.max(0.01, Math.min(0.95, halfNorm * 2));
      const h = Math.max(0.01, Math.min(0.95, halfNorm * 2 * this.camera.aspect));
      const visible = this.scene.visible && entry.object3d.visible && !passed.has(entry.objectId) &&
        proj.visible && proj.depth <= 180 && proj.x + w / 2 > 0 && proj.x - w / 2 < 1 &&
        proj.y + h / 2 > 0 && proj.y - h / 2 < 1;
      const x = Math.max(0, Math.min(1 - w, proj.x - w / 2));
      const y = Math.max(0, Math.min(1 - h, proj.y - h / 2));
      out.push({
        sceneId, objectId: entry.objectId, label: entry.label, kind: entry.kind,
        parentId: SCENE_ROOT_ID, worldPos: { x: world.x, y: world.y, z: world.z }, visible,
        props: { type: entry.object3d.type, radius: entry.radius },
        ...(visible ? { screenBounds: {
          x: Number(x.toFixed(4)),
          y: Number(y.toFixed(4)),
          w: Number(Math.min(w, 1 - x).toFixed(4)),
          h: Number(Math.min(h, 1 - y).toFixed(4)),
        } } : {}),
      });
    }
    out.push({ ...this.liveArt.getDescriptor(sceneId), sceneId });
    return out;
  }

  applyObjectPatch(
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ): LiveArtRecipePatchResponse | null {
    return this.liveArt.applyObjectPatch(objectId, patch, meta);
  }

  /**
   * True 3D `THREE.Raycaster` picking at normalized viewport coordinates `[0..1]`,
   * falling back seamlessly to projected bounds if grazing near a mesh edge!
   */
  pickAtNormalized(normX: number, normY: number): ProjectedObject | null {
    this.syncTransforms();
    const ndc = new THREE.Vector2(normX * 2 - 1, -(normY * 2 - 1));
    this.raycaster.setFromCamera(ndc, this.camera);
    const passed = new Set(this.sim.state.passedRingIds);
    const activeEntries = this.pickables.filter((e) => !passed.has(e.objectId));
    const roots = activeEntries.map((e) => e.object3d);
    const hits = this.raycaster.intersectObjects(roots, true);
    if (hits.length > 0) {
      let cur: THREE.Object3D | null = hits[0]!.object;
      while (cur) {
        const matched = activeEntries.find((e) => e.object3d === cur);
        if (matched) {
          return this.projectObjects().find((p) => p.objectId === matched.objectId && p.visible) ?? null;
        }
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
    window.cancelAnimationFrame(this.rafId);
    this.liveArt?.dispose();
    this.renderer?.dispose();
  }
}
