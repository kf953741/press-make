import * as THREE from "three";
import type { ContactBus, ContactEvent, Vec3Tuple } from "./contact-bus.js";
import { createSeededRng } from "./physics.js";

export type VfxVec3Like = THREE.Vector3 | Vec3Tuple;

function readVec3(src: VfxVec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (src instanceof THREE.Vector3) return out.copy(src);
  return out.set(src[0], src[1], src[2]);
}

// ============================================================================
// 1. Two-Pass Merged-Silhouette Instanced Cel Drift Smoke (Route B)
// ============================================================================

export type MergedCelSmokeStyle = "compact" | "bold-drift-plume";

export interface MergedCelSmokeOptions {
  readonly maxPuffs?: number;
  /** Plume silhouette profile: "compact" (default) or Route B hero-scaled "bold-drift-plume". */
  readonly style?: MergedCelSmokeStyle;
  /** Keep billowing puffs low & curling along the road surface (defaults true for "bold-drift-plume"). */
  readonly groundHug?: boolean;
  /** Viewport width/height aspect ratio used for automatic portrait-safe scale clamping. */
  readonly viewportAspect?: number;
  /** Optional explicit world-space per-puff scale ceiling. */
  readonly maxPuffScale?: number;
  readonly outlineWidth?: number;
  readonly outlineRenderOrder?: number;
  readonly fillRenderOrder?: number;
  readonly inkColor?: THREE.ColorRepresentation;
  readonly shadowColor?: THREE.ColorRepresentation;
  readonly midColor?: THREE.ColorRepresentation;
  readonly litColor?: THREE.ColorRepresentation;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly sunDirection?: VfxVec3Like;
  readonly seed?: number;
}

export interface MergedCelSmokeHandle {
  readonly group: THREE.Group;
  readonly outlineMesh: THREE.InstancedMesh;
  readonly fillMesh: THREE.InstancedMesh;
  emit(pos: VfxVec3Like, vel: VfxVec3Like, scale?: number, life?: number): void;
  update(dt: number): void;
  reset(seed?: number): void;
  activeCount(): number;
  setSunDirection(dir: VfxVec3Like): void;
  setViewportAspect(aspect: number): void;
  dispose(): void;
}

interface CelSmokeSlot {
  active: boolean;
  age: number;
  life: number;
  baseScale: number;
  groundY: number;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  vrx: number;
  vry: number;
  vrz: number;
}

/**
 * Pooled, instanced two-pass merged-silhouette cel drift smoke:
 * - Pass 1 (renderOrder 10, BackSide, depthWrite: false) renders outer dark ink shells.
 * - Pass 2 (renderOrder 11, FrontSide, depthWrite: true) renders 3-step sunlit cel smoke fills ON TOP,
 *   erasing every internal overlapping circle seam into ONE sleek hand-inked comic cloud silhouette!
 */
export function createMergedCelSmoke(
  scene: THREE.Scene,
  bus?: ContactBus | null,
  opts?: MergedCelSmokeOptions,
): MergedCelSmokeHandle {
  const style: MergedCelSmokeStyle = opts?.style ?? "compact";
  const isBoldPlume = style === "bold-drift-plume";
  const groundHug = opts?.groundHug ?? isBoldPlume;
  let viewportAspect =
    typeof opts?.viewportAspect === "number" && Number.isFinite(opts.viewportAspect) && opts.viewportAspect > 0.1
      ? opts.viewportAspect
      : typeof window !== "undefined" && window.innerHeight > 0
        ? window.innerWidth / window.innerHeight
        : 16 / 9;
  const maxPuffs = Math.max(8, Math.floor(opts?.maxPuffs ?? (isBoldPlume ? 120 : 96)));
  const outlineRenderOrder = opts?.outlineRenderOrder ?? 10;
  const fillRenderOrder = opts?.fillRenderOrder ?? 11;
  const initialSeed = opts?.seed ?? 9001;
  let rng = createSeededRng(initialSeed);

  const sunDir = readVec3(opts?.sunDirection ?? [0.54, 0.2, -0.818], new THREE.Vector3()).normalize();

  // Soft sculpted stylized cloud puff (radius ~0.48, smooth organic contour)
  // so merged puffs form billowing anime drift clouds rather than angular white pebbles.
  const puffGeo = new THREE.IcosahedronGeometry(0.48, 2);
  const posAttr = puffGeo.getAttribute("position");
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    const len = Math.hypot(x, y, z) || 1;
    const nx = x / len;
    const ny = y / len;
    const nz = z / len;
    const lobe = 1.0 + 0.08 * Math.sin(nx * 2.6 + ny * 2.1) * Math.cos(nz * 2.4 - ny * 1.5);
    posAttr.setXYZ(i, x * lobe, y * lobe * 0.88, z * lobe);
  }
  puffGeo.computeVertexNormals();

  const outlineMat = new THREE.ShaderMaterial({
    name: "PressMakeMergedCelSmokeInkShell",
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    uniforms: {
      uOutlineWidth: { value: opts?.outlineWidth ?? (isBoldPlume ? 0.088 : 0.06) },
      uInkColor: { value: new THREE.Color(opts?.inkColor ?? "#16132c") },
    },
    vertexShader: /* glsl */ `
      uniform float uOutlineWidth;
      void main() {
        vec3 extruded = position + normalize(normal) * uOutlineWidth;
        vec4 mvPos = vec4(extruded, 1.0);
        #ifdef USE_INSTANCING
          mvPos = instanceMatrix * mvPos;
        #endif
        gl_Position = projectionMatrix * modelViewMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uInkColor;
      void main() {
        gl_FragColor = vec4(uInkColor, 1.0);
      }
    `,
  });

  const fillMat = new THREE.ShaderMaterial({
    name: "PressMakeMergedCelSmokeFill",
    side: THREE.FrontSide,
    depthTest: true,
    depthWrite: true,
    uniforms: {
      uSunDirWorld: { value: sunDir },
      uShadowColor: { value: new THREE.Color(opts?.shadowColor ?? (isBoldPlume ? "#796ab0" : "#7d6eb0")) },
      uMidColor: { value: new THREE.Color(opts?.midColor ?? (isBoldPlume ? "#efb792" : "#ebb896")) },
      uLitColor: { value: new THREE.Color(opts?.litColor ?? (isBoldPlume ? "#fbf0da" : "#faedd6")) },
      uRimColor: { value: new THREE.Color(opts?.rimColor ?? (isBoldPlume ? "#d49a52" : "#c28f4d")) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormalW;
      varying vec3 vWorldPos;
      void main() {
        mat3 nMat = mat3(modelMatrix);
        vec4 localPos = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          nMat = nMat * mat3(instanceMatrix);
          localPos = instanceMatrix * localPos;
        #endif
        vNormalW = normalize(nMat * normal);
        vec4 wp = modelMatrix * localPos;
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDirWorld;
      uniform vec3 uShadowColor;
      uniform vec3 uMidColor;
      uniform vec3 uLitColor;
      uniform vec3 uRimColor;
      varying vec3 vNormalW;
      varying vec3 vWorldPos;
      void main() {
        vec3 N = normalize(vNormalW + vec3(1e-5));
        vec3 V = normalize(cameraPosition - vWorldPos + vec3(1e-5));
        float ndl = dot(N, uSunDirWorld);
        // Soft cloud-merged shading: smooth sunlit cap + gentle upward sky lift with subtle rim,
        // avoiding sharp per-sphere dark crescents where adjacent puffs overlap.
        float skyLift = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
        float band1 = smoothstep(-0.35, 0.18, ndl * 0.72 + skyLift * 0.35);
        float band2 = smoothstep(0.28, 0.68, ndl * 0.8 + skyLift * 0.22);
        vec3 col = mix(uShadowColor, uMidColor, band1);
        col = mix(col, uLitColor, band2);
        float rim = smoothstep(0.68, 0.92, 1.0 - clamp(dot(N, V), 0.0, 1.0));
        col += uRimColor * rim * 0.10;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const outlineMesh = new THREE.InstancedMesh(puffGeo, outlineMat, maxPuffs);
  outlineMesh.name = "MergedCelSmokeInkPass";
  outlineMesh.renderOrder = outlineRenderOrder;
  outlineMesh.frustumCulled = false;
  outlineMesh.count = 0;

  const fillMesh = new THREE.InstancedMesh(puffGeo, fillMat, maxPuffs);
  fillMesh.name = "MergedCelSmokeFillPass";
  fillMesh.renderOrder = fillRenderOrder;
  fillMesh.frustumCulled = false;
  fillMesh.count = 0;

  const group = new THREE.Group();
  group.name = "PressMakeMergedCelSmoke";
  group.add(outlineMesh, fillMesh);
  group.traverse(node => { node.userData.pressmakeRole = "vfx"; });
  scene.add(group);

  const slots: CelSmokeSlot[] = Array.from({ length: maxPuffs }, () => ({
    active: false,
    age: 0,
    life: 1,
    baseScale: 0.5,
    groundY: 0,
    px: 0,
    py: 0,
    pz: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    rx: 0,
    ry: 0,
    rz: 0,
    vrx: 0,
    vry: 0,
    vrz: 0,
  }));

  let cursor = 0;
  let liveCount = 0;
  let disposed = false;
  const dummy = new THREE.Object3D();
  const tmpPos = new THREE.Vector3();
  const tmpVel = new THREE.Vector3();

  const syncInstances = (): void => {
    let activeIdx = 0;
    const isPortrait = viewportAspect < 1;
    const portraitClamp = isPortrait ? 0.58 + 0.42 * Math.max(0.42, viewportAspect) : 1.0;
    const maxScaleCap = opts?.maxPuffScale ?? (isPortrait ? 1.15 : 1.95);
    const styleMult = isBoldPlume ? 1.65 : 1.0;

    for (let i = 0; i < maxPuffs; i++) {
      const s = slots[i]!;
      if (!s.active) continue;
      const t = Math.max(0, Math.min(1, s.age / Math.max(s.life, 0.001)));
      const grow = Math.sin(Math.pow(t, 0.65) * Math.PI);
      const rawSc = isBoldPlume || groundHug
        ? s.baseScale * styleMult * (0.28 + grow * 0.96) * portraitClamp
        : s.baseScale * (0.24 + grow * 0.92);
      const sc = isBoldPlume || groundHug || opts?.maxPuffScale !== undefined
        ? Math.max(0.05, Math.min(maxScaleCap, rawSc))
        : Math.max(0.04, rawSc);

      dummy.position.set(s.px, s.py, s.pz);
      dummy.rotation.set(s.rx, s.ry, s.rz);
      if (groundHug) {
        dummy.scale.set(sc * 1.18, sc * 0.78, sc * 1.18);
      } else {
        dummy.scale.setScalar(sc);
      }
      dummy.updateMatrix();
      outlineMesh.setMatrixAt(activeIdx, dummy.matrix);
      fillMesh.setMatrixAt(activeIdx, dummy.matrix);
      activeIdx += 1;
    }
    liveCount = activeIdx;
    outlineMesh.count = activeIdx;
    fillMesh.count = activeIdx;
    outlineMesh.instanceMatrix.needsUpdate = true;
    fillMesh.instanceMatrix.needsUpdate = true;
  };

  const emit = (pos: VfxVec3Like, vel: VfxVec3Like, scale = isBoldPlume ? 0.82 : 0.58, life = isBoldPlume ? 1.28 : 1.15): void => {
    if (disposed) return;
    readVec3(pos, tmpPos);
    readVec3(vel, tmpVel);
    const s = slots[cursor]!;
    cursor = (cursor + 1) % maxPuffs;

    s.active = true;
    s.age = 0;
    s.life = Math.max(0.08, Number.isFinite(life) ? life : 1.15);
    s.baseScale = Math.max(0.05, Number.isFinite(scale) ? scale : 0.58);
    s.groundY = tmpPos.y;
    s.px = tmpPos.x;
    s.py = tmpPos.y;
    s.pz = tmpPos.z;
    s.vx = tmpVel.x;
    s.vy = tmpVel.y;
    s.vz = tmpVel.z;
    s.rx = rng() * Math.PI * 2;
    s.ry = rng() * Math.PI * 2;
    s.rz = rng() * Math.PI * 2;
    s.vrx = (rng() - 0.5) * 2.4;
    s.vry = (rng() - 0.5) * 2.4;
    s.vrz = (rng() - 0.5) * 2.4;
    syncInstances();
  };

  const onContactEvent = (ev: ContactEvent): void => {
    if (disposed) return;
    if (ev.kind === "ground_carve" && ev.intensity > 0.12) {
      const count = isBoldPlume ? (ev.intensity > 0.55 ? 3 : 2) : (ev.intensity > 0.65 ? 2 : 1);
      for (let i = 0; i < count; i++) {
        emit(
          [
            ev.position[0] + (rng() - 0.5) * (isBoldPlume ? 0.55 : 0.35),
            ev.position[1] + (groundHug ? 0.14 : 0.12),
            ev.position[2] + (rng() - 0.5) * (isBoldPlume ? 0.55 : 0.35),
          ],
          [
            ev.velocity[0] * (isBoldPlume ? -0.22 : -0.18) + (rng() - 0.5) * (isBoldPlume ? 2.8 : 2.2),
            groundHug ? 0.38 + rng() * 0.45 : 1.1 + rng() * 1.1,
            ev.velocity[2] * (isBoldPlume ? -0.22 : -0.18) + (rng() - 0.5) * (isBoldPlume ? 2.8 : 2.2),
          ],
          isBoldPlume ? 0.64 + ev.intensity * 0.48 + rng() * 0.22 : 0.42 + ev.intensity * 0.45 + rng() * 0.18,
          isBoldPlume ? 1.05 + rng() * 0.45 : 0.85 + rng() * 0.45,
        );
      }
    } else if (ev.kind === "land" && ev.intensity > 0.2) {
      for (let i = 0; i < 4; i++) {
        const angle = (i / 4) * Math.PI * 2 + rng() * 0.6;
        emit(
          [ev.position[0] + Math.cos(angle) * 0.4, ev.position[1] + 0.14, ev.position[2] + Math.sin(angle) * 0.4],
          [Math.cos(angle) * 2.4, groundHug ? 0.55 + rng() * 0.45 : 0.95 + rng() * 0.8, Math.sin(angle) * 2.4],
          (isBoldPlume ? 0.62 : 0.48) + ev.intensity * 0.35,
          0.75 + rng() * 0.35,
        );
      }
    }
  };

  const unsubscribe = bus ? bus.subscribe(onContactEvent) : null;

  return {
    group,
    outlineMesh,
    fillMesh,
    emit,
    update(dt: number): void {
      if (disposed) return;
      const step = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
      if (step <= 0) return;

      const damp = Math.max(0, 1 - step * 1.4);
      for (let i = 0; i < maxPuffs; i++) {
        const s = slots[i]!;
        if (!s.active) continue;
        s.age += step;
        if (s.age >= s.life) {
          s.active = false;
          continue;
        }
        s.px += s.vx * step;
        s.py += s.vy * step;
        s.pz += s.vz * step;
        s.vx *= damp;
        if (groundHug) {
          s.vy = s.vy * damp + step * 0.16;
          const ceilingY = s.groundY + (isBoldPlume ? 1.35 : 1.05);
          if (s.py > ceilingY) {
            s.py = ceilingY;
            s.vy = Math.min(s.vy, 0.04);
          }
        } else {
          s.vy = s.vy * damp + step * 0.65;
        }
        s.vz *= damp;
        s.rx += s.vrx * step;
        s.ry += s.vry * step;
        s.rz += s.vrz * step;
      }
      syncInstances();
    },
    reset(seed?: number): void {
      if (disposed) return;
      rng = createSeededRng(seed ?? initialSeed);
      cursor = 0;
      for (let i = 0; i < maxPuffs; i++) {
        slots[i]!.active = false;
      }
      liveCount = 0;
      outlineMesh.count = 0;
      fillMesh.count = 0;
      outlineMesh.instanceMatrix.needsUpdate = true;
      fillMesh.instanceMatrix.needsUpdate = true;
    },
    activeCount(): number {
      return liveCount;
    },
    setSunDirection(dir: VfxVec3Like): void {
      if (disposed) return;
      readVec3(dir, sunDir);
      if (sunDir.lengthSq() > 1e-8) sunDir.normalize();
    },
    setViewportAspect(aspect: number): void {
      if (disposed || !Number.isFinite(aspect) || aspect <= 0.1) return;
      viewportAspect = aspect;
      syncInstances();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      group.removeFromParent();
      outlineMesh.dispose();
      fillMesh.dispose();
      puffGeo.dispose();
      outlineMat.dispose();
      fillMat.dispose();
      liveCount = 0;
    },
  };
}

// ============================================================================
// 2. Unbound 3D Calligraphic Graffiti Wings + Cel Plasma Exhaust + Parabolic Sparks (Route A)
// ============================================================================

export type UnboundExhaustLayout = "triple" | "dual";

export interface UnboundGraffitiVfxOptions {
  readonly exhaustLayout?: UnboundExhaustLayout;
  readonly exhaustOffsets?: readonly Vec3Tuple[];
  readonly wingOffset?: Vec3Tuple;
  readonly maxSparks?: number;
  readonly groundY?: number;
  /** Optional world-space parent for ballistic sparks (defaults to parent). */
  readonly worldParent?: THREE.Object3D;
  readonly seed?: number;
}

export interface UnboundGraffitiState {
  readonly nitro?: number;
  readonly drift?: number;
  readonly speedNorm?: number;
  readonly reducedMotion?: boolean;
  readonly sparkOriginLeft?: VfxVec3Like;
  readonly sparkOriginRight?: VfxVec3Like;
  readonly forward?: VfxVec3Like;
  readonly right?: VfxVec3Like;
}

export interface UnboundGraffitiVfxHandle {
  readonly group: THREE.Group;
  readonly worldGroup: THREE.Group;
  readonly wingGroup: THREE.Group;
  readonly flameGroup: THREE.Group;
  readonly sparkLines: THREE.LineSegments;
  emitSpark(origin: VfxVec3Like, velocity: VfxVec3Like, isAccent?: boolean): void;
  activeSparkCount(): number;
  update(dt: number, state?: UnboundGraffitiState): void;
  reset(seed?: number): void;
  dispose(): void;
}

function tryMakeCanvas2d(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    return [canvas, ctx];
  } catch {
    return null;
  }
}

function createProceduralFallbackTexture(
  palette: readonly [number, number, number, number][],
): THREE.DataTexture {
  const width = 16;
  const height = 8;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const col = palette[y % palette.length] ?? [184, 255, 44, 255];
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const isBorder = y === 0 || y === height - 1;
      data[idx] = isBorder ? 5 : col[0];
      data[idx + 1] = isBorder ? 6 : col[1];
      data[idx + 2] = isBorder ? 11 : col[2];
      data[idx + 3] = col[3];
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates expressive hand-inked calligraphic graffiti wing brushstroke texture (1024x512).
 * Vibrant Acid-Lime, Hot-Magenta & Cyber-Cyan tapered Bézier strokes with bold hand-inked outlines
 * and kinetic trailing brush whips — ZERO polka-dot clip-art!
 */
function createCalligraphicWingTexture(variant: number): THREE.Texture {
  const pair = tryMakeCanvas2d(1024, 512);
  if (!pair) {
    return createProceduralFallbackTexture([
      [0, 229, 255, 255],
      [184, 255, 44, 255],
      [255, 18, 120, 255],
    ]);
  }
  const [canvas, ctx] = pair;
  ctx.clearRect(0, 0, 1024, 512);

  const drawBrushBlade = (
    p0: [number, number],
    c1: [number, number],
    c2: [number, number],
    tip: [number, number],
    c3: [number, number],
    c4: [number, number],
    fill: string | CanvasGradient,
    inkWidth: number,
  ) => {
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], tip[0], tip[1]);
    ctx.bezierCurveTo(c3[0], c3[1], c4[0], c4[1], p0[0], p0[1]);
    ctx.closePath();

    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.lineWidth = inkWidth;
    ctx.strokeStyle = "#05060b";
    ctx.stroke();
    ctx.fillStyle = fill;
    ctx.fill();
  };

  const limeGrad = ctx.createLinearGradient(20, 370, 990, 50);
  limeGrad.addColorStop(0, "#00e5ff");
  limeGrad.addColorStop(0.28, "#b8ff2c");
  limeGrad.addColorStop(0.75, "#caff3d");
  limeGrad.addColorStop(1, "#e8ff78");

  const magGrad = ctx.createLinearGradient(40, 410, 940, 160);
  magGrad.addColorStop(0, "#ff1278");
  magGrad.addColorStop(0.55, "#ff2e98");
  magGrad.addColorStop(1, "#ff7bc0");

  const cyanGrad = ctx.createLinearGradient(10, 380, 1000, 30);
  cyanGrad.addColorStop(0, "#00c8ff");
  cyanGrad.addColorStop(0.65, "#1ff4ff");
  cyanGrad.addColorStop(1, "#d6ffff");

  const jitter = variant === 0 ? 0 : 18;

  // Back tier: Hot-Magenta sweeping under-feathers
  drawBrushBlade([55, 392], [280, 396], [560, 405], [760 - jitter, 438], [510, 456], [240, 438], magGrad, 18);
  drawBrushBlade([48, 368], [320, 318], [625, 312], [872 - jitter, 338], [590, 372], [270, 386], magGrad, 16);
  drawBrushBlade([42, 342], [350, 224], [670, 212], [935 - jitter, 224], [640, 276], [290, 326], magGrad, 16);

  // Mid tier: Acid-Lime sweeping calligraphic plumes
  drawBrushBlade([34, 376], [260, 198], [585, 88], [1005 - jitter, 28], [715, 134], [340, 260], limeGrad, 16);
  drawBrushBlade([44, 364], [315, 228], [655, 146], [968, 128 + jitter * 0.5], [685, 212], [345, 304], limeGrad, 15);
  drawBrushBlade([52, 372], [335, 288], [615, 248], [860, 262 - jitter * 0.4], [590, 318], [310, 354], limeGrad, 14);

  // Leading-edge Cyber-Cyan energy spine
  drawBrushBlade([28, 382], [210, 216], [510, 96], [975, 18], [620, 108], [260, 242], cyanGrad, 12);

  // Dry-brush black ink speed slashes
  ctx.save();
  ctx.strokeStyle = "#05060b";
  ctx.lineCap = "round";
  const inkSlashes: [number, number, number, number, number, number, number][] = [
    [130, 336, 360, 200, 740, 88, 10],
    [185, 348, 440, 240, 820, 168, 8],
    [235, 368, 480, 294, 780, 272, 8],
    [290, 396, 510, 364, 710, 372, 7],
    [95, 358, 295, 246, 550, 142, 6],
  ];
  for (const [x0, y0, cx, cy, x1, y1, lw] of inkSlashes) {
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo(cx, cy, x1, y1);
    ctx.stroke();
  }

  // Narrow kinetic trailing brush-whip streaks
  const whips: [number, number, number, number, string][] = [
    [820, 76, 985, 42, "#00e8ff"],
    [760, 182, 940, 162, "#b8ff2c"],
    [700, 290, 885, 286, "#ff1e88"],
    [630, 392, 795, 404, "#b8ff2c"],
    [520, 62, 690, 28, "#ffffff"],
  ];
  for (const [x1, y1, x2, y2, col] of whips) {
    ctx.strokeStyle = "#05060b";
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.strokeStyle = col;
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.moveTo(x1 + 4, y1);
    ctx.lineTo(x2 - 4, y2);
    ctx.stroke();
  }
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 3D slipstream-curved wing geometry wrapping organically backward (+Z) and upward (+Y)
 * along the vehicle's wake instead of sticking out as flat sticker cards.
 */
function createSweptWingGeometry(
  spanX: number,
  heightY: number,
  sweepBackZ: number,
  archY: number,
): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(spanX, heightY, 18, 5);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const u = Math.max(0, Math.min(1, (pos.getX(i) + spanX * 0.5) / spanX));
    const v = Math.max(0, Math.min(1, (pos.getY(i) + heightY * 0.5) / heightY));
    const x = u * spanX * 0.86;
    const y = (v - 0.22) * heightY + Math.pow(u, 1.35) * archY;
    const z = Math.pow(u, 1.45) * sweepBackZ + Math.sin(u * Math.PI) * 0.24;
    pos.setXYZ(i, x, y, z);
  }
  geo.computeVertexNormals();
  return geo;
}

function createCelPlasmaFlameTexture(): THREE.Texture {
  const pair = tryMakeCanvas2d(512, 256);
  if (!pair) {
    return createProceduralFallbackTexture([
      [255, 24, 136, 255],
      [0, 230, 255, 255],
      [255, 255, 255, 255],
    ]);
  }
  const [canvas, ctx] = pair;
  ctx.clearRect(0, 0, 512, 256);

  const drawFlame = (pts: [number, number][], fill: string | CanvasGradient, stroke?: string, lw = 0) => {
    const first = pts[0];
    if (!first) return;
    ctx.beginPath();
    ctx.moveTo(first[0], first[1]);
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i]!;
      ctx.lineTo(p[0], p[1]);
    }
    ctx.closePath();
    if (stroke && lw > 0) {
      ctx.lineJoin = "miter";
      ctx.lineWidth = lw;
      ctx.strokeStyle = stroke;
      ctx.stroke();
    }
    ctx.fillStyle = fill;
    ctx.fill();
  };

  const outerGrad = ctx.createLinearGradient(0, 128, 500, 128);
  outerGrad.addColorStop(0, "#00e0ff");
  outerGrad.addColorStop(0.35, "#ff1888");
  outerGrad.addColorStop(0.82, "#c810ff");
  outerGrad.addColorStop(1, "rgba(255, 20, 140, 0.0)");
  drawFlame(
    [
      [0, 96], [82, 42], [150, 74], [258, 22], [294, 72],
      [420, 44], [385, 96], [504, 128], [382, 160],
      [415, 210], [292, 182], [250, 234], [148, 184], [78, 214], [0, 160],
    ],
    outerGrad,
    "#09051a",
    10,
  );

  const midGrad = ctx.createLinearGradient(0, 128, 420, 128);
  midGrad.addColorStop(0, "#e6fbff");
  midGrad.addColorStop(0.35, "#00e6ff");
  midGrad.addColorStop(0.85, "#007eff");
  midGrad.addColorStop(1, "rgba(0, 120, 255, 0.0)");
  drawFlame(
    [
      [0, 104], [70, 68], [136, 92], [228, 56], [248, 98],
      [355, 86], [326, 114], [430, 128], [326, 142],
      [352, 170], [248, 158], [224, 200], [136, 164], [68, 188], [0, 152],
    ],
    midGrad,
  );

  const coreGrad = ctx.createLinearGradient(0, 128, 260, 128);
  coreGrad.addColorStop(0, "#ffffff");
  coreGrad.addColorStop(0.55, "#d6f7ff");
  coreGrad.addColorStop(1, "rgba(180, 245, 255, 0.0)");
  drawFlame(
    [
      [0, 114], [66, 98], [116, 110], [186, 96], [268, 128],
      [186, 160], [116, 146], [66, 158], [0, 142],
    ],
    coreGrad,
  );

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createLightningSlashTexture(mainHex: string, edgeHex: string): THREE.Texture {
  const pair = tryMakeCanvas2d(512, 256);
  if (!pair) {
    return createProceduralFallbackTexture([[230, 251, 255, 255]]);
  }
  const [canvas, ctx] = pair;
  const pts: [number, number][] = [
    [16, 174], [128, 92], [176, 134], [296, 52],
    [324, 102], [496, 36], [358, 148], [322, 116],
    [208, 194], [166, 152], [44, 212],
  ];
  ctx.beginPath();
  ctx.moveTo(pts[0]![0], pts[0]![1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]![0], pts[i]![1]);
  ctx.closePath();
  ctx.lineJoin = "miter";
  ctx.lineWidth = 16;
  ctx.strokeStyle = "#05060b";
  ctx.stroke();
  ctx.lineWidth = 7;
  ctx.strokeStyle = edgeHex;
  ctx.stroke();
  ctx.fillStyle = mainHex;
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

interface CurvedSparkSlot {
  active: boolean;
  age: number;
  life: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  trail: THREE.Vector3[];
  color: THREE.Color;
}

/**
 * Route A Unbound graffiti VFX rig:
 * - 3D slipstream-curved calligraphic graffiti nitro wings (Acid-Lime / Hot-Magenta / Cyber-Cyan + ink outlines)
 * - Calligraphic nitro lightning slashes
 * - Multi-layered cel plasma triple or dual exhaust flames
 * - Gravity-curving parabolic drift spark arcs
 */
export function createUnboundGraffitiVfx(
  parent: THREE.Object3D,
  bus?: ContactBus | null,
  opts?: UnboundGraffitiVfxOptions,
): UnboundGraffitiVfxHandle {
  const initialSeed = opts?.seed ?? 7331;
  let rng = createSeededRng(initialSeed);
  const groundY = opts?.groundY ?? 0.025;

  const group = new THREE.Group();
  group.name = "PressMakeUnboundGraffitiVfx";
  parent.add(group);

  const worldGroup = opts?.worldParent ? new THREE.Group() : group;
  if (opts?.worldParent) {
    worldGroup.name = "PressMakeUnboundWorldSparks";
    opts.worldParent.add(worldGroup);
  }

  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const ownedTextures: THREE.Texture[] = [];

  // 1. 3D Slipstream-Curved Calligraphic Graffiti Nitro Wings
  const wingTexL = createCalligraphicWingTexture(0);
  const wingTexR = createCalligraphicWingTexture(1);
  ownedTextures.push(wingTexL, wingTexR);

  const wingGroup = new THREE.Group();
  wingGroup.name = "UnboundSweptGraffitiWings";
  wingGroup.visible = false;
  group.add(wingGroup);

  const sharedTime = { value: 0 };
  const sharedEnergy = { value: 0 };
  const sharedMotionGate = { value: 1 };

  const makeWingMaterial = (tex: THREE.Texture): THREE.ShaderMaterial => {
    const mat = new THREE.ShaderMaterial({
      name: "PressMakeCalligraphicWingMat",
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uMap: { value: tex },
        uTime: sharedTime,
        uEnergy: sharedEnergy,
        uMotionGate: sharedMotionGate,
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uEnergy;
        uniform float uMotionGate;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          vec3 p = position;
          float span = uv.x * uv.x;
          float whip = uEnergy * uMotionGate;
          p.x += sin(uTime * 15.0 - uv.x * 5.0) * 0.08 * span * whip;
          p.y += cos(uTime * 12.0 - uv.x * 4.2) * 0.11 * span * whip;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform float uTime;
        uniform float uEnergy;
        uniform float uMotionGate;
        varying vec2 vUv;
        void main() {
          vec4 tex = texture2D(uMap, vUv);
          if (tex.a < 0.14) discard;
          float luma = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
          float inkMask = smoothstep(0.05, 0.22, luma);
          float pulse = 0.95 + 0.12 * sin(vUv.x * 10.0 - uTime * 16.0) * uMotionGate;
          vec3 col = tex.rgb * mix(0.80, 1.06 * pulse, inkMask);
          float reveal = smoothstep(vUv.x - 0.16, vUv.x + 0.04, uEnergy * 1.15);
          float alpha = tex.a * reveal * clamp(uEnergy * 1.25, 0.0, 1.0);
          if (alpha < 0.04) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    ownedMaterials.push(mat);
    return mat;
  };

  const wingMatL = makeWingMaterial(wingTexL);
  const wingMatR = makeWingMaterial(wingTexR);
  const primaryWingGeo = createSweptWingGeometry(2.65, 1.48, 2.35, 1.05);
  const secondaryWingGeo = createSweptWingGeometry(2.05, 1.12, 2.75, 0.42);
  ownedGeometries.push(primaryWingGeo, secondaryWingGeo);

  const wingOff = opts?.wingOffset ?? [0.92, 0.72, 1.38];
  const leftWingPivot = new THREE.Group();
  const rightWingPivot = new THREE.Group();
  leftWingPivot.position.set(-Math.abs(wingOff[0]), wingOff[1], wingOff[2]);
  rightWingPivot.position.set(Math.abs(wingOff[0]), wingOff[1], wingOff[2]);

  const rMain = new THREE.Mesh(primaryWingGeo, wingMatR);
  rMain.rotation.set(-0.08, -0.22, 0.14);
  rMain.renderOrder = 15;
  const rSub = new THREE.Mesh(secondaryWingGeo, wingMatL);
  rSub.position.set(0.08, -0.14, 0.26);
  rSub.rotation.set(0.06, -0.34, -0.06);
  rSub.renderOrder = 14;
  rightWingPivot.add(rMain, rSub);

  const lMain = new THREE.Mesh(primaryWingGeo, wingMatL);
  lMain.scale.set(-1, 1, 1);
  lMain.rotation.set(-0.08, 0.22, -0.14);
  lMain.renderOrder = 15;
  const lSub = new THREE.Mesh(secondaryWingGeo, wingMatR);
  lSub.scale.set(-1, 1, 1);
  lSub.position.set(-0.08, -0.14, 0.26);
  lSub.rotation.set(0.06, 0.34, 0.06);
  lSub.renderOrder = 14;
  leftWingPivot.add(lMain, lSub);

  wingGroup.add(leftWingPivot, rightWingPivot);

  // 2. Calligraphic Nitro Lightning Slashes
  const boltTextures = [
    createLightningSlashTexture("#e6fbff", "#00e8ff"),
    createLightningSlashTexture("#e8ff78", "#b8ff2c"),
    createLightningSlashTexture("#ffd0ea", "#ff1e88"),
  ];
  ownedTextures.push(...boltTextures);
  const boltGeo = new THREE.PlaneGeometry(1.12, 0.48);
  ownedGeometries.push(boltGeo);

  const bolts: THREE.Mesh[] = [];
  const boltPlacements: readonly [number, number, number, number, number, number][] = [
    [-1.44, 0.62, 1.75, 0.08, 0.26, 0.34],
    [1.44, 0.62, 1.75, 0.08, -0.26, -0.34],
    [-1.36, 1.16, 2.08, -0.1, 0.18, 0.48],
    [1.36, 1.16, 2.08, -0.1, -0.18, -0.48],
  ];
  boltPlacements.forEach(([x, y, z, rx, ry, rz], i) => {
    const mat = new THREE.MeshBasicMaterial({
      map: boltTextures[i % boltTextures.length] ?? null,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      color: new THREE.Color(1.12, 1.12, 1.12),
      toneMapped: false,
    });
    ownedMaterials.push(mat);
    const m = new THREE.Mesh(boltGeo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.visible = false;
    m.renderOrder = 16;
    group.add(m);
    bolts.push(m);
  });

  // 3. Multi-Layered Cel Plasma Triple or Dual Exhaust Flames
  const celFlameTex = createCelPlasmaFlameTexture();
  ownedTextures.push(celFlameTex);
  const flameGroup = new THREE.Group();
  flameGroup.name = "UnboundCelPlasmaExhausts";
  flameGroup.visible = false;
  group.add(flameGroup);

  const flamePowerUniform = { value: 0 };
  const celFlameMat = new THREE.ShaderMaterial({
    name: "PressMakeCelPlasmaFlameMat",
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uMap: { value: celFlameTex },
      uTime: sharedTime,
      uPower: flamePowerUniform,
      uMotionGate: sharedMotionGate,
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uMotionGate;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec3 p = position;
        p.y += sin(uTime * 68.0 - uv.x * 9.0) * 0.028 * uv.x * uMotionGate;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform float uTime;
      uniform float uPower;
      uniform float uMotionGate;
      varying vec2 vUv;
      void main() {
        vec2 uv = vUv;
        uv.y = clamp(uv.y + sin(uv.x * 16.0 - uTime * 52.0) * 0.04 * uv.x * uMotionGate, 0.0, 1.0);
        vec4 tex = texture2D(uMap, uv);
        if (tex.a < 0.05) discard;
        float pulse = 0.88 + 0.22 * sin(uTime * 60.0 + uv.x * 12.0) * uMotionGate;
        float coreBoost = mix(1.55, 2.85, pow(max(1.0 - uv.x, 0.0001), 1.8));
        vec3 col = tex.rgb * coreBoost * pulse;
        float alpha = tex.a * uPower;
        gl_FragColor = vec4(clamp(col * alpha, 0.0, 5.5), clamp(alpha, 0.0, 1.0));
      }
    `,
  });
  ownedMaterials.push(celFlameMat);

  const exhaustLayout: UnboundExhaustLayout = opts?.exhaustLayout ?? "triple";
  const defaultOffsets: readonly Vec3Tuple[] =
    exhaustLayout === "dual"
      ? [
          [-0.42, 0.34, 2.25],
          [0.42, 0.34, 2.25],
        ]
      : [
          [-0.145, 0.355, 2.27],
          [0.0, 0.365, 2.29],
          [0.145, 0.355, 2.27],
        ];
  const exhaustOffsets = opts?.exhaustOffsets && opts.exhaustOffsets.length > 0 ? opts.exhaustOffsets : defaultOffsets;
  const flameClusters: THREE.Group[] = [];

  exhaustOffsets.forEach(([ex, ey, ez], idx) => {
    const isCenter = exhaustOffsets.length === 3 && idx === 1;
    const len = isCenter ? 1.25 : 0.96;
    const h = isCenter ? 0.42 : 0.32;
    const planeGeo = new THREE.PlaneGeometry(len, h, 8, 2);
    planeGeo.rotateY(-Math.PI / 2);
    planeGeo.translate(0, 0, len * 0.5);
    ownedGeometries.push(planeGeo);

    const cluster = new THREE.Group();
    cluster.position.set(ex, ey, ez);
    for (let k = 0; k < 3; k++) {
      const m = new THREE.Mesh(planeGeo, celFlameMat);
      m.rotation.z = (k * Math.PI) / 3 + idx * 0.25;
      m.renderOrder = 17;
      cluster.add(m);
    }
    flameGroup.add(cluster);
    flameClusters.push(cluster);
  });

  // 4. Gravity-Curving Parabolic Drift Spark Arcs
  const maxSparks = Math.max(12, Math.floor(opts?.maxSparks ?? 72));
  const TRAIL_PTS = 6;
  const SEG_PER_SPARK = TRAIL_PTS - 1;
  const sparkPos = new Float32Array(maxSparks * SEG_PER_SPARK * 2 * 3);
  const sparkCol = new Float32Array(maxSparks * SEG_PER_SPARK * 2 * 3);
  const sparkGeo = new THREE.BufferGeometry();
  const sparkPosAttr = new THREE.BufferAttribute(sparkPos, 3);
  const sparkColAttr = new THREE.BufferAttribute(sparkCol, 3);
  sparkGeo.setAttribute("position", sparkPosAttr);
  sparkGeo.setAttribute("color", sparkColAttr);
  ownedGeometries.push(sparkGeo);

  const sparkMat = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.96,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  ownedMaterials.push(sparkMat);

  const sparkLines = new THREE.LineSegments(sparkGeo, sparkMat);
  sparkLines.name = "UnboundParabolicDriftSparks";
  sparkLines.frustumCulled = false;
  sparkLines.renderOrder = 13;
  worldGroup.add(sparkLines);
  group.traverse(node => { node.userData.pressmakeRole = "vfx"; });
  if (worldGroup !== group) worldGroup.traverse(node => { node.userData.pressmakeRole = "vfx"; });

  const sparks: CurvedSparkSlot[] = Array.from({ length: maxSparks }, () => ({
    active: false,
    age: 0,
    life: 0.42,
    pos: new THREE.Vector3(),
    vel: new THREE.Vector3(),
    trail: Array.from({ length: TRAIL_PTS }, () => new THREE.Vector3()),
    color: new THREE.Color(4.2, 2.2, 0.35),
  }));

  let sparkCursor = 0;
  let sparkSpawnAccum = 0;
  let busNitroPulse = 0;
  let elapsed = 0;
  let disposed = false;

  const tmpOrigin = new THREE.Vector3();
  const tmpVel = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3(0, 0, -1);
  const tmpRight = new THREE.Vector3(1, 0, 0);

  const worldToSparkLocal = new THREE.Matrix4();
  const localA = new THREE.Vector3();
  const localB = new THREE.Vector3();
  const syncSparkBuffers = (): void => {
    worldGroup.updateWorldMatrix(true, false);
    worldToSparkLocal.copy(worldGroup.matrixWorld).invert();
    let ptr = 0;
    for (let i = 0; i < maxSparks; i++) {
      const s = sparks[i]!;
      if (!s.active) {
        for (let seg = 0; seg < SEG_PER_SPARK; seg++) {
          sparkPos[ptr] = 0; sparkPos[ptr + 1] = -9999; sparkPos[ptr + 2] = 0;
          sparkPos[ptr + 3] = 0; sparkPos[ptr + 4] = -9999; sparkPos[ptr + 5] = 0;
          sparkCol[ptr] = 0; sparkCol[ptr + 1] = 0; sparkCol[ptr + 2] = 0;
          sparkCol[ptr + 3] = 0; sparkCol[ptr + 4] = 0; sparkCol[ptr + 5] = 0;
          ptr += 6;
        }
        continue;
      }
      const lifeFade = Math.max(0, 1 - s.age / Math.max(s.life, 0.001));
      for (let seg = 0; seg < SEG_PER_SPARK; seg++) {
        const a = localA.copy(s.trail[seg]!).applyMatrix4(worldToSparkLocal);
        const b = localB.copy(s.trail[seg + 1]!).applyMatrix4(worldToSparkLocal);
        const fA = lifeFade * (1 - seg / TRAIL_PTS);
        const fB = lifeFade * (1 - (seg + 1) / TRAIL_PTS);
        sparkPos[ptr] = a.x; sparkPos[ptr + 1] = a.y; sparkPos[ptr + 2] = a.z;
        sparkPos[ptr + 3] = b.x; sparkPos[ptr + 4] = b.y; sparkPos[ptr + 5] = b.z;
        sparkCol[ptr] = s.color.r * fA; sparkCol[ptr + 1] = s.color.g * fA; sparkCol[ptr + 2] = s.color.b * fA;
        sparkCol[ptr + 3] = s.color.r * fB; sparkCol[ptr + 4] = s.color.g * fB; sparkCol[ptr + 5] = s.color.b * fB;
        ptr += 6;
      }
    }
    sparkPosAttr.needsUpdate = true;
    sparkColAttr.needsUpdate = true;
  };

  const emitSpark = (origin: VfxVec3Like, velocity: VfxVec3Like, isAccent = false): void => {
    if (disposed) return;
    readVec3(origin, tmpOrigin);
    readVec3(velocity, tmpVel);
    const s = sparks[sparkCursor % maxSparks]!;
    sparkCursor += 1;
    s.active = true;
    s.age = 0;
    s.life = 0.28 + rng() * 0.34;
    s.pos.copy(tmpOrigin);
    s.vel.copy(tmpVel);
    for (let j = 0; j < TRAIL_PTS; j++) {
      s.trail[j]!.copy(tmpOrigin);
    }
    if (isAccent) {
      s.color.setRGB(2.4, 3.6, 0.35); // Electric acid-lime Unbound spark accent
    } else {
      s.color.setRGB(4.6, 2.2, 0.32); // Blazing amber-gold titanium scrape spark
    }
  };

  const onContactEvent = (ev: ContactEvent): void => {
    if (disposed) return;
    if (ev.kind === "boost_ignite" || ev.kind === "boost_tick") {
      busNitroPulse = Math.max(busNitroPulse, Math.min(1, Math.max(0.55, ev.intensity)));
    } else if ((ev.kind === "ground_carve" || ev.kind === "hazard_hit") && ev.intensity > 0.2) {
      const burst = ev.kind === "hazard_hit" ? 8 : 3;
      for (let i = 0; i < burst; i++) {
        emitSpark(
          [ev.position[0], Math.max(groundY + 0.04, ev.position[1]), ev.position[2]],
          [
            -ev.velocity[0] * 0.35 + (rng() - 0.5) * 6.5,
            2.4 + rng() * 4.2,
            -ev.velocity[2] * 0.35 + (rng() - 0.5) * 6.5,
          ],
          rng() > 0.72,
        );
      }
    }
  };

  const clearSparks = (): void => {
    sparkCursor = 0;
    sparkSpawnAccum = 0;
    for (const spark of sparks) {
      spark.active = false;
      spark.age = 0;
      spark.pos.set(0, 0, 0);
      spark.vel.set(0, 0, 0);
      for (const point of spark.trail) point.set(0, 0, 0);
    }
  };

  const unsubscribe = bus ? bus.subscribe(onContactEvent) : null;

  return {
    group,
    worldGroup,
    wingGroup,
    flameGroup,
    sparkLines,
    emitSpark,
    activeSparkCount(): number {
      let n = 0;
      for (let i = 0; i < maxSparks; i++) {
        if (sparks[i]!.active) n += 1;
      }
      return n;
    },
    update(dt: number, state?: UnboundGraffitiState): void {
      if (disposed) return;
      const step = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
      const reducedMotion = Boolean(state?.reducedMotion);
      sharedMotionGate.value = reducedMotion ? 0 : 1;

      if (!reducedMotion) {
        elapsed += step;
      }
      sharedTime.value = elapsed;

      busNitroPulse = Math.max(0, busNitroPulse - step * 1.8);
      const nitro = Math.max(
        busNitroPulse,
        Math.max(0, Math.min(1, Number.isFinite(state?.nitro) ? state!.nitro! : 0)),
      );
      const drift = Math.max(0, Math.min(1, Number.isFinite(state?.drift) ? state!.drift! : 0));

      // Update 3D calligraphic nitro wings
      sharedEnergy.value = nitro;
      wingGroup.visible = nitro > 0.04;
      if (wingGroup.visible) {
        const spread = 0.72 + nitro * 0.38;
        const flare = reducedMotion ? 0 : Math.sin(elapsed * 14.0) * 0.04 * nitro;
        leftWingPivot.scale.set(spread, spread, 0.85 + nitro * 0.25);
        rightWingPivot.scale.set(spread, spread, 0.85 + nitro * 0.25);
        leftWingPivot.rotation.z = flare;
        rightWingPivot.rotation.z = -flare;
      }

      // Update comic lightning slashes
      const showBolts = nitro > 0.35 && !reducedMotion;
      bolts.forEach((b, i) => {
        if (!showBolts) {
          b.visible = false;
          return;
        }
        const phase = Math.sin(elapsed * 28.0 + i * 2.1);
        b.visible = phase > -0.25;
        const sc = 0.78 + nitro * 0.35 + phase * 0.12;
        b.scale.setScalar(sc);
      });

      // Update multi-layered cel plasma exhaust flames
      flamePowerUniform.value = nitro;
      flameGroup.visible = nitro > 0.03;
      if (flameGroup.visible) {
        const flicker = reducedMotion
          ? 1.0
          : 0.86 + Math.sin(elapsed * 54.0) * 0.14 + Math.cos(elapsed * 37.0) * 0.08;
        const lenScale = (0.42 + nitro * 0.96) * flicker;
        const radScale = 0.78 + nitro * 0.34;
        for (let i = 0; i < flameClusters.length; i++) {
          const cluster = flameClusters[i]!;
          cluster.scale.set(radScale, radScale, lenScale * (i === 1 ? 1.08 : 0.94));
        }
      }

      // Emit drift sparks when drifting
      if (drift > 0.18 && step > 0) {
        sparkSpawnAccum += step * (22 + drift * 38);
        group.updateWorldMatrix(true, false);
        if (state?.forward) readVec3(state.forward, tmpFwd).normalize();
        else tmpFwd.set(0, 0, -1).transformDirection(group.matrixWorld);
        if (state?.right) readVec3(state.right, tmpRight).normalize();
        else tmpRight.set(1, 0, 0).transformDirection(group.matrixWorld);

        while (sparkSpawnAccum >= 1) {
          sparkSpawnAccum -= 1;
          const useRight = rng() > 0.5;
          const sideSign = useRight ? 1 : -1;
          const baseOrigin = useRight ? state?.sparkOriginRight : state?.sparkOriginLeft;
          if (baseOrigin) readVec3(baseOrigin, tmpOrigin);
          else tmpOrigin.set(sideSign * 0.82, 0.08, 1.48).applyMatrix4(group.matrixWorld);
          tmpOrigin.y = Math.max(groundY + 0.04, tmpOrigin.y);
          const speedBoost = 5.5 + (state?.speedNorm ?? 0.6) * 8.0;
          tmpVel
            .copy(tmpFwd)
            .multiplyScalar(-speedBoost * (0.7 + rng() * 0.6))
            .addScaledVector(tmpRight, sideSign * (1.8 + rng() * 3.4));
          tmpVel.y = 2.0 + rng() * 3.8;
          emitSpark(tmpOrigin, tmpVel, rng() > 0.78);
        }
      }

      // Advance parabolic spark physics with gravity & asphalt bounce
      const drag = Math.pow(0.55, step);
      for (let i = 0; i < maxSparks; i++) {
        const s = sparks[i]!;
        if (!s.active) continue;
        s.age += step;
        if (s.age >= s.life) {
          s.active = false;
          continue;
        }
        for (let j = TRAIL_PTS - 1; j > 0; j--) {
          s.trail[j]!.copy(s.trail[j - 1]!);
        }
        s.vel.y -= 16.5 * step;
        s.vel.x *= drag;
        s.vel.z *= drag;
        s.pos.addScaledVector(s.vel, step);
        if (s.pos.y < groundY) {
          s.pos.y = groundY;
          s.vel.y = Math.abs(s.vel.y) * (0.42 + rng() * 0.24);
          s.vel.x *= 0.78;
          s.vel.z *= 0.78;
        }
        s.trail[0]!.copy(s.pos);
      }

      syncSparkBuffers();
    },
    reset(seed?: number): void {
      if (disposed) return;
      rng = createSeededRng(seed ?? initialSeed);
      elapsed = 0;
      busNitroPulse = 0;
      clearSparks();
      sharedTime.value = 0;
      sharedEnergy.value = 0;
      flamePowerUniform.value = 0;
      wingGroup.visible = false;
      flameGroup.visible = false;
      for (const b of bolts) b.visible = false;
      syncSparkBuffers();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      clearSparks();
      sparkPos.fill(0);
      sparkCol.fill(0);
      sparkGeo.setDrawRange(0, 0);
      busNitroPulse = 0;
      group.removeFromParent();
      if (worldGroup !== group) {
        worldGroup.removeFromParent();
      }
      for (const g of ownedGeometries) g.dispose();
      for (const m of ownedMaterials) m.dispose();
      for (const t of ownedTextures) t.dispose();
      ownedGeometries.length = 0;
      ownedMaterials.length = 0;
      ownedTextures.length = 0;
    },
  };
}

// ============================================================================
// 3. Comic Onomatopoeia 3D Billboard Pop-Ups (ZAP!, POW!, KA-BOOM!, WHOOSH!)
// ============================================================================

export type ComicOnomatopoeiaPresetText =
  | "ZAP!"
  | "POW!"
  | "KA-BOOM!"
  | "WHAM!"
  | "WHOOSH!"
  | "DRIFT!"
  | "BOOST!"
  | "NICE!";

export interface ComicOnomatopoeiaOptions {
  /** Maximum simultaneous pooled pop-ups (default 8). */
  readonly maxPopups?: number;
  /** Default popup lifetime in seconds (default 0.78). */
  readonly defaultDuration?: number;
  /** Default world-space billboard scale (default 1.65). */
  readonly defaultScale?: number;
  /** Default vertical rise speed in world units/sec (default 1.8). */
  readonly defaultRiseSpeed?: number;
  /** Disable elastic overshoot & playful tilt jitter when reduced motion is preferred. */
  readonly reducedMotion?: boolean;
  /** Render order for billboarded pop-ups (default 22). */
  readonly renderOrder?: number;
  readonly seed?: number;
}

export interface ComicOnomatopoeiaSpawnOptions {
  readonly color?: THREE.ColorRepresentation;
  readonly accentColor?: THREE.ColorRepresentation;
  readonly inkColor?: THREE.ColorRepresentation;
  readonly scale?: number;
  readonly duration?: number;
  readonly riseSpeed?: number;
  readonly tilt?: number;
}

export interface ComicOnomatopoeiaHandle {
  readonly group: THREE.Group;
  readonly poolMeshes: readonly THREE.Mesh[];
  spawn(text: string, position: VfxVec3Like, opts?: ComicOnomatopoeiaSpawnOptions): void;
  update(dt: number, camera?: THREE.Camera | null): void;
  getActiveCount(): number;
  setReducedMotion(reduced: boolean): void;
  isReducedMotion(): boolean;
  reset(seed?: number): void;
  dispose(): void;
}

interface ComicPopupSlot {
  active: boolean;
  age: number;
  duration: number;
  baseScale: number;
  riseSpeed: number;
  tilt: number;
  spawnSeq: number;
  text: string;
  readonly position: THREE.Vector3;
  readonly mesh: THREE.Mesh;
  readonly material: THREE.MeshBasicMaterial;
}

function detectReducedMotionPreference(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Builds a custom 4-vertex billboard quad `BufferGeometry` (zero primitive PlaneGeometry spam).
 */
function createComicPopupQuadGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -0.9, -0.45, 0,
     0.9, -0.45, 0,
     0.9,  0.45, 0,
    -0.9,  0.45, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  geo.computeBoundingSphere();
  return geo;
}

function colorToCssHex(rep: THREE.ColorRepresentation | undefined, fallback: string): string {
  if (rep === undefined) return fallback;
  try {
    return `#${new THREE.Color(rep).getHexString()}`;
  } catch {
    return fallback;
  }
}

function createComicBurstFallbackTexture(
  fillHex: string,
  accentHex: string,
  inkHex: string,
): THREE.DataTexture {
  const cFill = new THREE.Color(fillHex);
  const cAcc = new THREE.Color(accentHex);
  const cInk = new THREE.Color(inkHex);
  const width = 32;
  const height = 16;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const nx = (x / (width - 1)) * 2 - 1;
      const ny = (y / (height - 1)) * 2 - 1;
      const r = Math.hypot(nx * 0.9, ny * 1.15);
      if (r > 0.96) {
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = 0;
      } else if (r > 0.8) {
        data[idx] = Math.round(cInk.r * 255);
        data[idx + 1] = Math.round(cInk.g * 255);
        data[idx + 2] = Math.round(cInk.b * 255);
        data[idx + 3] = 255;
      } else if (Math.abs(ny) < 0.28 && Math.abs(nx) < 0.65) {
        data[idx] = Math.round(cAcc.r * 255);
        data[idx + 1] = Math.round(cAcc.g * 255);
        data[idx + 2] = Math.round(cAcc.b * 255);
        data[idx + 3] = 255;
      } else {
        data[idx] = Math.round(cFill.r * 255);
        data[idx + 1] = Math.round(cFill.g * 255);
        data[idx + 2] = Math.round(cFill.b * 255);
        data[idx + 3] = 255;
      }
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function createComicBurstTexture(
  text: string,
  fillHex: string,
  accentHex: string,
  inkHex: string,
): THREE.Texture {
  const pair = tryMakeCanvas2d(512, 256);
  if (!pair) {
    return createComicBurstFallbackTexture(fillHex, accentHex, inkHex);
  }
  const [canvas, ctx] = pair;
  ctx.clearRect(0, 0, 512, 256);

  const cx = 256;
  const cy = 128;
  const spikes = 14;
  const outerRx = 236;
  const outerRy = 112;
  const innerRx = 166;
  const innerRy = 74;

  // Outer comic starburst with bold ink contour
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < spikes * 2; i++) {
    const angle = (i / (spikes * 2)) * Math.PI * 2 - Math.PI * 0.5;
    const isOuter = i % 2 === 0;
    const jitter = isOuter ? 1.0 + ((i % 4 === 0) ? 0.04 : -0.03) : 1.0;
    const rx = (isOuter ? outerRx : innerRx) * jitter;
    const ry = (isOuter ? outerRy : innerRy) * jitter;
    const px = cx + Math.cos(angle) * rx;
    const py = cy + Math.sin(angle) * ry;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();

  const burstGrad = ctx.createRadialGradient(cx, cy - 18, 16, cx, cy, outerRx);
  burstGrad.addColorStop(0, accentHex);
  burstGrad.addColorStop(0.55, fillHex);
  burstGrad.addColorStop(1, fillHex);
  ctx.fillStyle = burstGrad;
  ctx.fill();
  ctx.lineJoin = "miter";
  ctx.lineWidth = 14;
  ctx.strokeStyle = inkHex;
  ctx.stroke();

  // Inner high-contrast accent flash
  ctx.beginPath();
  for (let i = 0; i < spikes * 2; i++) {
    const angle = (i / (spikes * 2)) * Math.PI * 2 - Math.PI * 0.5 + 0.11;
    const isOuter = i % 2 === 0;
    const rx = isOuter ? outerRx * 0.72 : innerRx * 0.68;
    const ry = isOuter ? outerRy * 0.68 : innerRy * 0.64;
    const px = cx + Math.cos(angle) * rx;
    const py = cy + Math.sin(angle) * ry;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = "rgba(255, 255, 255, 0.24)";
  ctx.fill();
  ctx.restore();

  // Bold comic onomatopoeia lettering with thick dark ink outline & punchy drop shadow
  const label = (text || "POW!").trim().toUpperCase();
  const fontSize = label.length >= 8 ? 64 : label.length >= 6 ? 76 : 88;
  ctx.save();
  ctx.translate(cx, cy + 4);
  ctx.rotate(-0.06);
  ctx.font = `900 italic ${fontSize}px "Impact", "Arial Black", "Helvetica Neue", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 16;
  ctx.strokeStyle = inkHex;
  ctx.fillStyle = inkHex;
  ctx.fillText(label, 7, 7);
  ctx.strokeText(label, 0, 0);
  const textGrad = ctx.createLinearGradient(0, -fontSize * 0.5, 0, fontSize * 0.5);
  textGrad.addColorStop(0, "#ffffff");
  textGrad.addColorStop(0.45, accentHex);
  textGrad.addColorStop(1, "#fff4cc");
  ctx.fillStyle = textGrad;
  ctx.fillText(label, 0, 0);
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Pooled 3D billboarded comic onomatopoeia pop-up system (`ZAP!`, `POW!`, `KA-BOOM!`,
 * `WHAM!`, `WHOOSH!`, `DRIFT!`, `BOOST!`, `NICE!`):
 * - Uses a single shared 4-vertex custom `BufferGeometry` quad (zero primitive spam)
 * - Renders crisp `CanvasTexture` comic bursts with headless `DataTexture` fallback
 * - Respects `reducedMotion`, pools cleanly up to `maxPopups`, and optionally subscribes
 *   to `ContactBus` (`boost_ignite`, `hazard_hit`, `objective_hit`).
 */
export function createComicOnomatopoeiaSystem(
  scene: THREE.Scene,
  bus?: ContactBus | null,
  opts?: ComicOnomatopoeiaOptions,
): ComicOnomatopoeiaHandle {
  const maxPopups = Math.max(1, Math.floor(opts?.maxPopups ?? 8));
  const defaultDuration = Math.max(0.15, Number.isFinite(opts?.defaultDuration) ? opts!.defaultDuration! : 0.78);
  const defaultScale = Math.max(0.2, Number.isFinite(opts?.defaultScale) ? opts!.defaultScale! : 1.65);
  const defaultRiseSpeed = Number.isFinite(opts?.defaultRiseSpeed) ? opts!.defaultRiseSpeed! : 1.8;
  const renderOrder = opts?.renderOrder ?? 22;
  const initialSeed = opts?.seed ?? 4421;
  let rng = createSeededRng(initialSeed);
  let reducedMotion = opts?.reducedMotion ?? detectReducedMotionPreference();

  const quadGeo = createComicPopupQuadGeometry();
  const group = new THREE.Group();
  group.name = "PressMakeComicOnomatopoeia";
  group.userData.pressmakeRole = "vfx";
  scene.add(group);

  const textureCache = new Map<string, THREE.Texture>();
  const slots: ComicPopupSlot[] = [];
  const poolMeshes: THREE.Mesh[] = [];

  for (let i = 0; i < maxPopups; i++) {
    const material = new THREE.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      opacity: 0,
    });
    const mesh = new THREE.Mesh(quadGeo, material);
    mesh.name = `ComicPopupSlot_${i}`;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    mesh.userData.pressmakeRole = "vfx";
    group.add(mesh);
    poolMeshes.push(mesh);
    slots.push({
      active: false,
      age: 0,
      duration: defaultDuration,
      baseScale: defaultScale,
      riseSpeed: defaultRiseSpeed,
      tilt: 0,
      spawnSeq: 0,
      text: "",
      position: new THREE.Vector3(),
      mesh,
      material,
    });
  }

  let spawnCounter = 0;
  let disposed = false;
  const tmpPos = new THREE.Vector3();
  const tiltQuat = new THREE.Quaternion();
  const zAxis = new THREE.Vector3(0, 0, 1);

  const getOrCreateTexture = (
    text: string,
    fillHex: string,
    accentHex: string,
    inkHex: string,
  ): THREE.Texture => {
    const key = `${text}|${fillHex}|${accentHex}|${inkHex}`;
    const cached = textureCache.get(key);
    if (cached) return cached;
    const created = createComicBurstTexture(text, fillHex, accentHex, inkHex);
    textureCache.set(key, created);
    return created;
  };

  const applySlotTransform = (slot: ComicPopupSlot, camera?: THREE.Camera | null): void => {
    const t = Math.max(0, Math.min(1, slot.age / Math.max(slot.duration, 0.001)));
    let scaleMul: number;
    if (reducedMotion) {
      scaleMul = t < 0.14 ? 0.72 + (t / 0.14) * 0.28 : 1.0;
    } else if (t < 0.22) {
      const u = t / 0.22;
      scaleMul = 0.25 + u * 0.75 + Math.sin(u * Math.PI) * 0.28;
    } else {
      const settle = Math.max(0, 1 - (t - 0.22) / 0.18);
      scaleMul = 1.0 + settle * 0.06;
    }

    const fadeOut = t > 0.72 ? Math.max(0, 1 - (t - 0.72) / 0.28) : 1.0;
    slot.mesh.position.copy(slot.position);
    slot.mesh.scale.setScalar(slot.baseScale * scaleMul);
    slot.material.opacity = fadeOut;

    if (camera) {
      slot.mesh.quaternion.copy(camera.quaternion);
      if (!reducedMotion && Math.abs(slot.tilt) > 1e-4) {
        tiltQuat.setFromAxisAngle(zAxis, slot.tilt);
        slot.mesh.quaternion.multiply(tiltQuat);
      }
    } else if (!reducedMotion) {
      slot.mesh.rotation.set(0, 0, slot.tilt);
    } else {
      slot.mesh.rotation.set(0, 0, 0);
    }
  };

  const spawn = (text: string, position: VfxVec3Like, spawnOpts?: ComicOnomatopoeiaSpawnOptions): void => {
    if (disposed) return;
    const cleanText = (text || "POW!").trim().toUpperCase();
    readVec3(position, tmpPos);

    // Reuse inactive slot first, else recycle oldest active slot
    let slot = slots.find((s) => !s.active);
    if (!slot) {
      slot = slots.reduce((oldest, candidate) =>
        candidate.spawnSeq < oldest.spawnSeq ? candidate : oldest,
      );
    }

    const fillHex = colorToCssHex(spawnOpts?.color, "#ff6a1a");
    const accentHex = colorToCssHex(spawnOpts?.accentColor, "#ffe438");
    const inkHex = colorToCssHex(spawnOpts?.inkColor, "#120e24");
    const tex = getOrCreateTexture(cleanText, fillHex, accentHex, inkHex);

    spawnCounter += 1;
    slot.active = true;
    slot.age = 0;
    slot.spawnSeq = spawnCounter;
    slot.text = cleanText;
    slot.duration = Math.max(0.15, Number.isFinite(spawnOpts?.duration) ? spawnOpts!.duration! : defaultDuration);
    slot.baseScale = Math.max(0.2, Number.isFinite(spawnOpts?.scale) ? spawnOpts!.scale! : defaultScale);
    slot.riseSpeed = Number.isFinite(spawnOpts?.riseSpeed) ? spawnOpts!.riseSpeed! : defaultRiseSpeed;
    slot.tilt = reducedMotion
      ? 0
      : Number.isFinite(spawnOpts?.tilt)
        ? spawnOpts!.tilt!
        : (rng() - 0.5) * 0.28;
    slot.position.copy(tmpPos);
    slot.material.map = tex;
    slot.material.needsUpdate = true;
    slot.mesh.visible = true;
    slot.mesh.userData.comicText = cleanText;
    applySlotTransform(slot, null);
  };

  const onContactEvent = (ev: ContactEvent): void => {
    if (disposed) return;
    const intensity = Math.max(0, Math.min(1.5, Number.isFinite(ev.intensity) ? ev.intensity : 0.7));
    if (ev.kind === "boost_ignite") {
      const label = rng() > 0.5 ? "WHOOSH!" : "BOOST!";
      spawn(label, [ev.position[0], ev.position[1] + 1.35, ev.position[2]], {
        color: "#00c8ff",
        accentColor: "#e8ff66",
        scale: defaultScale * (0.95 + intensity * 0.25),
      });
    } else if (ev.kind === "hazard_hit") {
      const label = intensity > 0.85 ? "KA-BOOM!" : rng() > 0.5 ? "WHAM!" : "POW!";
      spawn(label, [ev.position[0], ev.position[1] + 1.5, ev.position[2]], {
        color: "#ff2e4c",
        accentColor: "#ffe135",
        scale: defaultScale * (1.0 + intensity * 0.35),
      });
    } else if (ev.kind === "objective_hit") {
      const label = rng() > 0.5 ? "NICE!" : "ZAP!";
      spawn(label, [ev.position[0], ev.position[1] + 1.45, ev.position[2]], {
        color: "#38d955",
        accentColor: "#fff066",
        scale: defaultScale * (0.92 + intensity * 0.22),
      });
    }
  };

  const unsubscribe = bus ? bus.subscribe(onContactEvent) : null;

  return {
    group,
    poolMeshes,
    spawn,
    update(dt: number, camera?: THREE.Camera | null): void {
      if (disposed) return;
      const step = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
      const riseScale = reducedMotion ? 0.15 : 1.0;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        if (!slot.active) continue;
        slot.age += step;
        if (slot.age >= slot.duration) {
          slot.active = false;
          slot.mesh.visible = false;
          slot.material.opacity = 0;
          continue;
        }
        slot.position.y += slot.riseSpeed * step * riseScale;
        applySlotTransform(slot, camera);
      }
    },
    getActiveCount(): number {
      let n = 0;
      for (let i = 0; i < slots.length; i++) {
        if (slots[i]!.active) n += 1;
      }
      return n;
    },
    setReducedMotion(reduced: boolean): void {
      reducedMotion = Boolean(reduced);
      if (reducedMotion) {
        for (const slot of slots) {
          slot.tilt = 0;
        }
      }
    },
    isReducedMotion(): boolean {
      return reducedMotion;
    },
    reset(seed?: number): void {
      if (disposed) return;
      rng = createSeededRng(seed ?? initialSeed);
      spawnCounter = 0;
      for (const slot of slots) {
        slot.active = false;
        slot.age = 0;
        slot.mesh.visible = false;
        slot.material.opacity = 0;
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      group.removeFromParent();
      for (const slot of slots) {
        slot.active = false;
        slot.mesh.visible = false;
        slot.material.dispose();
      }
      for (const tex of textureCache.values()) {
        tex.dispose();
      }
      textureCache.clear();
      quadGeo.dispose();
    },
  };
}
