import * as THREE from "three";

export type GroundIndicatorVec3Like =
  | readonly [number, number, number]
  | { readonly x: number; readonly y?: number; readonly z: number };

export type GroundRangeRingState = "blue" | "gold" | "red" | "ally" | "neutral" | "warning" | "aggro";

export interface GroundSkillIndicatorsOptions {
  /** Base ground plane Y coordinate (default 0.04 to sit cleanly above terrain without z-fighting). */
  readonly groundY?: number;
  readonly maxLines?: number;
  readonly maxCircles?: number;
  readonly maxCones?: number;
  readonly maxRangeRings?: number;
  readonly maxRipples?: number;
  readonly renderOrder?: number;
}

export interface GroundLineIndicatorOptions {
  readonly id?: string;
  readonly origin: GroundIndicatorVec3Like;
  /** Planar direction vector; ignored when `target` is supplied. */
  readonly direction?: GroundIndicatorVec3Like;
  /** Optional world target point; derives both planar direction and default length. */
  readonly target?: GroundIndicatorVec3Like;
  /** Length in meters (defaults to distance to `target` or 8). */
  readonly length?: number;
  /** Strip width in meters (default 1.2). */
  readonly width?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly accentColor?: THREE.ColorRepresentation;
  readonly opacity?: number;
  /** Charge / telegraph fill progress `0..1` along the strip. */
  readonly fillProgress?: number;
  /** Auto-hide after this duration (seconds). Omit or `<= 0` for persistent indicator. */
  readonly durationSec?: number;
  readonly autoProgress?: boolean;
  readonly y?: number;
}

export interface GroundCircleIndicatorOptions {
  readonly id?: string;
  readonly center: GroundIndicatorVec3Like;
  readonly radius: number;
  /** Charge / warning fill progress `0..1` expanding from center to outer ring. */
  readonly progress?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly fillColor?: THREE.ColorRepresentation;
  readonly opacity?: number;
  readonly durationSec?: number;
  readonly autoProgress?: boolean;
  readonly y?: number;
}

export interface GroundConeIndicatorOptions {
  readonly id?: string;
  readonly origin: GroundIndicatorVec3Like;
  readonly direction?: GroundIndicatorVec3Like;
  readonly target?: GroundIndicatorVec3Like;
  readonly radius: number;
  /** Full cone spread angle in degrees (default 60, clamped 5..355). */
  readonly angleDeg?: number;
  /** Full cone spread angle in radians (overrides `angleDeg` when supplied). */
  readonly angleRad?: number;
  /** Charge / telegraph fill progress `0..1`. */
  readonly progress?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly opacity?: number;
  readonly durationSec?: number;
  readonly autoProgress?: boolean;
  readonly y?: number;
}

export interface GroundRangeRingOptions {
  readonly center: GroundIndicatorVec3Like;
  readonly radius: number;
  readonly state?: GroundRangeRingState;
  readonly color?: THREE.ColorRepresentation;
  readonly opacity?: number;
  readonly visible?: boolean;
  readonly pulse?: boolean;
  readonly y?: number;
}

export interface GroundClickRippleOptions {
  readonly color?: THREE.ColorRepresentation;
  readonly startRadius?: number;
  readonly endRadius?: number;
  readonly durationSec?: number;
  readonly opacity?: number;
  readonly y?: number;
}

export interface GroundSkillIndicatorsStats {
  readonly activeLines: number;
  readonly activeCircles: number;
  readonly activeCones: number;
  readonly activeRangeRings: number;
  readonly activeRipples: number;
  readonly poolCapacities: {
    readonly lines: number;
    readonly circles: number;
    readonly cones: number;
    readonly rangeRings: number;
    readonly ripples: number;
  };
}

export interface GroundSkillIndicatorsHandle {
  readonly root: THREE.Group;
  showLine(options: GroundLineIndicatorOptions): void;
  hideLine(id?: string): void;
  showCircle(options: GroundCircleIndicatorOptions): void;
  hideCircle(id?: string): void;
  showCone(options: GroundConeIndicatorOptions): void;
  hideCone(id?: string): void;
  setRangeRing(id: string, options: GroundRangeRingOptions | null): void;
  removeRangeRing(id: string): void;
  spawnClickRipple(position: GroundIndicatorVec3Like, options?: GroundClickRippleOptions): void;
  update(dt: number): void;
  clear(): void;
  getStats(): GroundSkillIndicatorsStats;
  dispose(): void;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function readXZ(vec: GroundIndicatorVec3Like): [number, number] {
  if (Array.isArray(vec)) {
    return [finiteOr(vec[0], 0), finiteOr(vec[2], 0)];
  }
  const obj = vec as { readonly x: number; readonly z: number };
  return [finiteOr(obj.x, 0), finiteOr(obj.z, 0)];
}

function tagVfxHelper<T extends THREE.Object3D>(obj: T): T {
  obj.userData.pressmakeRole = "vfx";
  obj.userData.pmIgnoreArtRecipe = true;
  obj.frustumCulled = false;
  return obj;
}

function resolveYawAndDistance(
  originX: number,
  originZ: number,
  direction?: GroundIndicatorVec3Like,
  target?: GroundIndicatorVec3Like,
): { yaw: number; targetDist: number | null } {
  if (target) {
    const [tx, tz] = readXZ(target);
    const dx = tx - originX;
    const dz = tz - originZ;
    const dist = Math.hypot(dx, dz);
    if (dist > 1e-5) {
      return { yaw: Math.atan2(dx, dz), targetDist: dist };
    }
    return { yaw: 0, targetDist: 0 };
  }
  if (direction) {
    const [dx, dz] = readXZ(direction);
    if (Math.hypot(dx, dz) > 1e-5) {
      return { yaw: Math.atan2(dx, dz), targetDist: null };
    }
  }
  return { yaw: 0, targetDist: null };
}

const RANGE_RING_STYLES: Readonly<
  Record<GroundRangeRingState, { readonly hex: number; readonly opacity: number; readonly pulseSpeed: number; readonly pulseAmp: number }>
> = {
  blue: { hex: 0x38bdf8, opacity: 0.56, pulseSpeed: 2.2, pulseAmp: 0.06 },
  ally: { hex: 0x38bdf8, opacity: 0.56, pulseSpeed: 2.2, pulseAmp: 0.06 },
  gold: { hex: 0xf59e0b, opacity: 0.72, pulseSpeed: 4.2, pulseAmp: 0.14 },
  neutral: { hex: 0xf59e0b, opacity: 0.68, pulseSpeed: 3.4, pulseAmp: 0.1 },
  warning: { hex: 0xf59e0b, opacity: 0.76, pulseSpeed: 4.8, pulseAmp: 0.16 },
  red: { hex: 0xef4444, opacity: 0.88, pulseSpeed: 7.5, pulseAmp: 0.2 },
  aggro: { hex: 0xef4444, opacity: 0.9, pulseSpeed: 8.0, pulseAmp: 0.22 },
};

interface LineSlot {
  active: boolean;
  id: string;
  ageSec: number;
  durationSec: number;
  autoProgress: boolean;
  initialProgress: number;
  shaftLength: number;
  width: number;
  baseOpacity: number;
  group: THREE.Group;
  bodyMesh: THREE.Mesh;
  fillMesh: THREE.Mesh;
  leftRail: THREE.Mesh;
  rightRail: THREE.Mesh;
  arrowMesh: THREE.Mesh;
  bodyMat: THREE.MeshBasicMaterial;
  fillMat: THREE.MeshBasicMaterial;
  accentMat: THREE.MeshBasicMaterial;
}

interface CircleSlot {
  active: boolean;
  id: string;
  ageSec: number;
  durationSec: number;
  autoProgress: boolean;
  initialProgress: number;
  radius: number;
  baseOpacity: number;
  group: THREE.Group;
  baseDisc: THREE.Mesh;
  fillDisc: THREE.Mesh;
  fillEdgeRing: THREE.Mesh;
  outerRing: THREE.Mesh;
  baseMat: THREE.MeshBasicMaterial;
  fillMat: THREE.MeshBasicMaterial;
  ringMat: THREE.MeshBasicMaterial;
}

interface ConeSlot {
  active: boolean;
  id: string;
  ageSec: number;
  durationSec: number;
  autoProgress: boolean;
  initialProgress: number;
  baseOpacity: number;
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
}

interface RangeRingSlot {
  active: boolean;
  id: string;
  state: GroundRangeRingState;
  pulse: boolean;
  baseOpacity: number;
  radius: number;
  group: THREE.Group;
  outerMesh: THREE.Mesh;
  innerMesh: THREE.Mesh;
  outerMat: THREE.MeshBasicMaterial;
  innerMat: THREE.MeshBasicMaterial;
}

interface ClickRippleSlot {
  active: boolean;
  ageSec: number;
  durationSec: number;
  startRadius: number;
  endRadius: number;
  baseOpacity: number;
  group: THREE.Group;
  ringMesh: THREE.Mesh;
  centerMesh: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  centerMat: THREE.MeshBasicMaterial;
}

function createForwardUnitPlaneGeometry(): THREE.BufferGeometry {
  // Unit quad spanning x in [-0.5, 0.5], z in [0, 1] on the XZ ground plane (normal +Y).
  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, 0, 0.5);
  return geo;
}

function createForwardArrowHeadGeometry(): THREE.BufferGeometry {
  // Flat triangular arrowhead spanning x in [-0.5, 0.5], z in [0, 1] pointing toward +Z.
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -0.5, 0, 0,
    0, 0, 1,
    0.5, 0, 0,
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    0.5, 1,
    1, 0,
  ]);
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function createFlatDiscGeometry(segments = 48): THREE.BufferGeometry {
  const geo = new THREE.CircleGeometry(1, segments);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

function createFlatRingGeometry(inner: number, outer: number, segments = 48): THREE.BufferGeometry {
  const geo = new THREE.RingGeometry(inner, outer, segments);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

function createConeShaderMaterial(renderOrder: number): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(0x38bdf8) },
      uOpacity: { value: 0.62 },
      uHalfAngleRad: { value: THREE.MathUtils.degToRad(30) },
      uProgress: { value: 0 },
      uTime: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vLocalXZ;
      void main() {
        vLocalXZ = position.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uHalfAngleRad;
      uniform float uProgress;
      uniform float uTime;
      varying vec2 vLocalXZ;
      void main() {
        float r = length(vLocalXZ);
        if (r > 1.0) discard;
        float theta = abs(atan(vLocalXZ.x, vLocalXZ.y));
        if (theta > uHalfAngleRad) discard;

        float outerArc = smoothstep(0.91, 0.96, r);
        float sideDist = (uHalfAngleRad - theta) * max(r, 0.08);
        float sideRail = 1.0 - smoothstep(0.025, 0.055, sideDist);
        float edgeMask = max(outerArc, sideRail);

        float baseWash = mix(0.24, 0.36, r);
        float fillMask = uProgress > 0.001 ? (1.0 - smoothstep(-0.035, 0.01, r - uProgress)) : 0.0;
        float fillRim = uProgress > 0.02 ? (1.0 - smoothstep(0.0, 0.045, abs(r - uProgress))) : 0.0;
        float pulse = 0.92 + 0.08 * sin(uTime * 5.0);

        float alpha = clamp((baseWash + fillMask * 0.34 + fillRim * 0.45 + edgeMask * 0.68) * uOpacity * pulse, 0.0, 0.96);
        vec3 col = mix(uColor, vec3(1.0), clamp(edgeMask * 0.32 + fillRim * 0.42, 0.0, 0.65));
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  void renderOrder;
  return mat;
}

/**
 * Pooled, zero-dependency 3D ground skill & navigation indicator library for MOBA / ARPG / action games:
 * - `showLine`: directional skillshot strip with rails, arrowhead & charge fill
 * - `showCircle`: AoE telegraph ring with `0..1` charge progress fill
 * - `showCone`: arbitrary-angle polar sector indicator with charge fill (zero geometry realloc)
 * - `setRangeRing`: turret/hero persistent or aggro-alert range rings (`blue` / `gold` / `red`)
 * - `spawnClickRipple`: expanding ground click-to-move ripple feedback
 */
export function createGroundSkillIndicators(
  scene: THREE.Scene,
  options: GroundSkillIndicatorsOptions = {},
): GroundSkillIndicatorsHandle {
  const baseGroundY = finiteOr(options.groundY, 0.04);
  const maxLines = clamp(Math.floor(finiteOr(options.maxLines, 6)), 1, 32);
  const maxCircles = clamp(Math.floor(finiteOr(options.maxCircles, 10)), 1, 48);
  const maxCones = clamp(Math.floor(finiteOr(options.maxCones, 6)), 1, 32);
  const maxRangeRings = clamp(Math.floor(finiteOr(options.maxRangeRings, 12)), 1, 48);
  const maxRipples = clamp(Math.floor(finiteOr(options.maxRipples, 12)), 1, 48);
  const renderOrder = Math.floor(finiteOr(options.renderOrder, 5));

  const root = tagVfxHelper(new THREE.Group());
  root.name = "PressMakeGroundSkillIndicators";
  scene.add(root);

  // Shared immutable geometries across all pooled slots (zero per-frame geometry allocation).
  const unitPlaneGeo = createForwardUnitPlaneGeometry();
  const arrowGeo = createForwardArrowHeadGeometry();
  const unitDiscGeo = createFlatDiscGeometry(48);
  const outerRingGeo = createFlatRingGeometry(0.915, 1.0, 48);
  const thinRingGeo = createFlatRingGeometry(0.945, 1.0, 48);
  const innerHaloRingGeo = createFlatRingGeometry(0.84, 0.915, 48);
  const rippleRingGeo = createFlatRingGeometry(0.76, 1.0, 36);
  const rippleDotGeo = createFlatDiscGeometry(20);
  const sharedGeometries: THREE.BufferGeometry[] = [
    unitPlaneGeo,
    arrowGeo,
    unitDiscGeo,
    outerRingGeo,
    thinRingGeo,
    innerHaloRingGeo,
    rippleRingGeo,
    rippleDotGeo,
  ];
  const ownedMaterials: THREE.Material[] = [];

  const makeBasicMat = (color: number, opacity: number): THREE.MeshBasicMaterial => {
    const mat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    ownedMaterials.push(mat);
    return mat;
  };

  // --- Line Pool ---
  const linePool: LineSlot[] = [];
  for (let i = 0; i < maxLines; i++) {
    const group = tagVfxHelper(new THREE.Group());
    group.visible = false;
    const bodyMat = makeBasicMat(0x38bdf8, 0.28);
    const fillMat = makeBasicMat(0x38bdf8, 0.52);
    const accentMat = makeBasicMat(0x7dd3fc, 0.85);

    const bodyMesh = tagVfxHelper(new THREE.Mesh(unitPlaneGeo, bodyMat));
    const fillMesh = tagVfxHelper(new THREE.Mesh(unitPlaneGeo, fillMat));
    const leftRail = tagVfxHelper(new THREE.Mesh(unitPlaneGeo, accentMat));
    const rightRail = tagVfxHelper(new THREE.Mesh(unitPlaneGeo, accentMat));
    const arrowMesh = tagVfxHelper(new THREE.Mesh(arrowGeo, accentMat));
    bodyMesh.renderOrder = renderOrder;
    fillMesh.renderOrder = renderOrder + 1;
    leftRail.renderOrder = renderOrder + 2;
    rightRail.renderOrder = renderOrder + 2;
    arrowMesh.renderOrder = renderOrder + 2;
    fillMesh.position.y = 0.004;
    leftRail.position.y = 0.006;
    rightRail.position.y = 0.006;
    arrowMesh.position.y = 0.008;

    group.add(bodyMesh, fillMesh, leftRail, rightRail, arrowMesh);
    root.add(group);
    linePool.push({
      active: false,
      id: "",
      ageSec: 0,
      durationSec: 0,
      autoProgress: false,
      initialProgress: 0,
      shaftLength: 1,
      width: 1,
      baseOpacity: 0.62,
      group,
      bodyMesh,
      fillMesh,
      leftRail,
      rightRail,
      arrowMesh,
      bodyMat,
      fillMat,
      accentMat,
    });
  }

  // --- Circle Pool ---
  const circlePool: CircleSlot[] = [];
  for (let i = 0; i < maxCircles; i++) {
    const group = tagVfxHelper(new THREE.Group());
    group.visible = false;
    const baseMat = makeBasicMat(0xf59e0b, 0.18);
    const fillMat = makeBasicMat(0xf59e0b, 0.36);
    const ringMat = makeBasicMat(0xfde68a, 0.85);

    const baseDisc = tagVfxHelper(new THREE.Mesh(unitDiscGeo, baseMat));
    const fillDisc = tagVfxHelper(new THREE.Mesh(unitDiscGeo, fillMat));
    const fillEdgeRing = tagVfxHelper(new THREE.Mesh(thinRingGeo, ringMat));
    const outerRing = tagVfxHelper(new THREE.Mesh(outerRingGeo, ringMat));
    baseDisc.renderOrder = renderOrder;
    fillDisc.renderOrder = renderOrder + 1;
    fillEdgeRing.renderOrder = renderOrder + 2;
    outerRing.renderOrder = renderOrder + 2;
    fillDisc.position.y = 0.004;
    fillEdgeRing.position.y = 0.007;
    outerRing.position.y = 0.009;

    group.add(baseDisc, fillDisc, fillEdgeRing, outerRing);
    root.add(group);
    circlePool.push({
      active: false,
      id: "",
      ageSec: 0,
      durationSec: 0,
      autoProgress: false,
      initialProgress: 0,
      radius: 1,
      baseOpacity: 0.7,
      group,
      baseDisc,
      fillDisc,
      fillEdgeRing,
      outerRing,
      baseMat,
      fillMat,
      ringMat,
    });
  }

  // --- Cone Pool ---
  const conePool: ConeSlot[] = [];
  for (let i = 0; i < maxCones; i++) {
    const material = createConeShaderMaterial(renderOrder);
    ownedMaterials.push(material);
    const mesh = tagVfxHelper(new THREE.Mesh(unitDiscGeo, material));
    mesh.visible = false;
    mesh.renderOrder = renderOrder + 1;
    root.add(mesh);
    conePool.push({
      active: false,
      id: "",
      ageSec: 0,
      durationSec: 0,
      autoProgress: false,
      initialProgress: 0,
      baseOpacity: 0.62,
      mesh,
      material,
    });
  }

  // --- Range Ring Pool ---
  const rangeRingPool: RangeRingSlot[] = [];
  for (let i = 0; i < maxRangeRings; i++) {
    const group = tagVfxHelper(new THREE.Group());
    group.visible = false;
    const outerMat = makeBasicMat(0x38bdf8, 0.56);
    const innerMat = makeBasicMat(0x38bdf8, 0.22);
    const outerMesh = tagVfxHelper(new THREE.Mesh(thinRingGeo, outerMat));
    const innerMesh = tagVfxHelper(new THREE.Mesh(innerHaloRingGeo, innerMat));
    outerMesh.renderOrder = renderOrder;
    innerMesh.renderOrder = renderOrder;
    outerMesh.position.y = 0.003;
    group.add(innerMesh, outerMesh);
    root.add(group);
    rangeRingPool.push({
      active: false,
      id: "",
      state: "blue",
      pulse: true,
      baseOpacity: 0.56,
      radius: 5,
      group,
      outerMesh,
      innerMesh,
      outerMat,
      innerMat,
    });
  }

  // --- Click Ripple Pool ---
  const ripplePool: ClickRippleSlot[] = [];
  for (let i = 0; i < maxRipples; i++) {
    const group = tagVfxHelper(new THREE.Group());
    group.visible = false;
    const ringMat = makeBasicMat(0x34d399, 0.85);
    const centerMat = makeBasicMat(0xa7f3d0, 0.9);
    const ringMesh = tagVfxHelper(new THREE.Mesh(rippleRingGeo, ringMat));
    const centerMesh = tagVfxHelper(new THREE.Mesh(rippleDotGeo, centerMat));
    ringMesh.renderOrder = renderOrder + 3;
    centerMesh.renderOrder = renderOrder + 3;
    centerMesh.position.y = 0.004;
    group.add(ringMesh, centerMesh);
    root.add(group);
    ripplePool.push({
      active: false,
      ageSec: 0,
      durationSec: 0.42,
      startRadius: 0.18,
      endRadius: 1.25,
      baseOpacity: 0.85,
      group,
      ringMesh,
      centerMesh,
      ringMat,
      centerMat,
    });
  }

  let disposed = false;
  let elapsedSec = 0;
  let rippleCursor = 0;

  function acquireKeyedSlot<T extends { active: boolean; id: string; ageSec: number }>(
    pool: T[],
    id: string,
  ): T {
    for (let i = 0; i < pool.length; i++) {
      if (pool[i]!.active && pool[i]!.id === id) return pool[i]!;
    }
    for (let i = 0; i < pool.length; i++) {
      if (!pool[i]!.active) return pool[i]!;
    }
    let oldest = pool[0]!;
    for (let i = 1; i < pool.length; i++) {
      if (pool[i]!.ageSec > oldest.ageSec) oldest = pool[i]!;
    }
    return oldest;
  }

  function applyLineFill(slot: LineSlot, progress: number): void {
    const p = clamp(progress, 0, 1);
    if (p <= 0.001) {
      slot.fillMesh.visible = false;
    } else {
      slot.fillMesh.visible = true;
      slot.fillMesh.scale.set(Math.max(0.05, slot.width * 0.82), 1, Math.max(0.01, slot.shaftLength * p));
    }
  }

  function applyCircleProgress(slot: CircleSlot, progress: number): void {
    const p = clamp(progress, 0, 1);
    const r = slot.radius;
    if (p <= 0.001) {
      slot.fillDisc.visible = false;
      slot.fillEdgeRing.visible = false;
    } else {
      const innerR = Math.max(0.02, r * 0.94 * p);
      slot.fillDisc.visible = true;
      slot.fillDisc.scale.set(innerR, 1, innerR);
      slot.fillEdgeRing.visible = true;
      slot.fillEdgeRing.scale.set(innerR, 1, innerR);
    }
  }

  function showLine(opts: GroundLineIndicatorOptions): void {
    if (disposed) return;
    const id = (opts.id ?? "default").trim() || "default";
    const slot = acquireKeyedSlot(linePool, id);
    const [ox, oz] = readXZ(opts.origin);
    const { yaw, targetDist } = resolveYawAndDistance(ox, oz, opts.direction, opts.target);
    const totalLength = Math.max(0.4, finiteOr(opts.length, targetDist !== null && targetDist > 0.2 ? targetDist : 8));
    const width = Math.max(0.15, finiteOr(opts.width, 1.2));
    const arrowLen = clamp(Math.min(totalLength * 0.28, width * 1.15), 0.25, totalLength * 0.65);
    const shaftLength = Math.max(0.1, totalLength - arrowLen);
    const railWidth = clamp(width * 0.085, 0.04, 0.16);
    const opacity = clamp(finiteOr(opts.opacity, 0.62), 0.05, 1);
    const progress = clamp(finiteOr(opts.fillProgress, 0), 0, 1);

    slot.active = true;
    slot.id = id;
    slot.ageSec = 0;
    slot.durationSec = Math.max(0, finiteOr(opts.durationSec, 0));
    slot.autoProgress = Boolean(opts.autoProgress && slot.durationSec > 0);
    slot.initialProgress = progress;
    slot.shaftLength = shaftLength;
    slot.width = width;
    slot.baseOpacity = opacity;

    slot.bodyMat.color.set(opts.color ?? 0x38bdf8);
    slot.bodyMat.opacity = opacity * 0.42;
    slot.fillMat.color.set(opts.color ?? 0x38bdf8);
    slot.fillMat.opacity = opacity * 0.72;
    slot.accentMat.color.set(opts.accentColor ?? opts.color ?? 0x7dd3fc);
    if (opts.accentColor === undefined) {
      slot.accentMat.color.lerp(new THREE.Color(0xffffff), 0.28);
    }
    slot.accentMat.opacity = clamp(opacity * 1.2, 0.1, 0.96);

    slot.group.visible = true;
    slot.group.position.set(ox, finiteOr(opts.y, baseGroundY), oz);
    slot.group.rotation.set(0, yaw, 0);

    slot.bodyMesh.scale.set(width, 1, shaftLength);
    slot.leftRail.position.x = -width * 0.5 + railWidth * 0.5;
    slot.leftRail.scale.set(railWidth, 1, shaftLength);
    slot.rightRail.position.x = width * 0.5 - railWidth * 0.5;
    slot.rightRail.scale.set(railWidth, 1, shaftLength);

    slot.arrowMesh.position.z = shaftLength;
    slot.arrowMesh.scale.set(width * 1.38, 1, arrowLen);

    applyLineFill(slot, progress);
  }

  function hideLine(id = "default"): void {
    const key = id.trim() || "default";
    for (let i = 0; i < linePool.length; i++) {
      const slot = linePool[i]!;
      if (slot.active && slot.id === key) {
        slot.active = false;
        slot.group.visible = false;
      }
    }
  }

  function showCircle(opts: GroundCircleIndicatorOptions): void {
    if (disposed) return;
    const id = (opts.id ?? "default").trim() || "default";
    const slot = acquireKeyedSlot(circlePool, id);
    const [cx, cz] = readXZ(opts.center);
    const radius = Math.max(0.15, finiteOr(opts.radius, 2.5));
    const opacity = clamp(finiteOr(opts.opacity, 0.7), 0.05, 1);
    const progress = clamp(finiteOr(opts.progress, 0), 0, 1);

    slot.active = true;
    slot.id = id;
    slot.ageSec = 0;
    slot.durationSec = Math.max(0, finiteOr(opts.durationSec, 0));
    slot.autoProgress = Boolean(opts.autoProgress && slot.durationSec > 0);
    slot.initialProgress = progress;
    slot.radius = radius;
    slot.baseOpacity = opacity;

    slot.baseMat.color.set(opts.fillColor ?? opts.color ?? 0xf59e0b);
    slot.baseMat.opacity = opacity * 0.24;
    slot.fillMat.color.set(opts.fillColor ?? opts.color ?? 0xf59e0b);
    slot.fillMat.opacity = opacity * 0.52;
    slot.ringMat.color.set(opts.color ?? 0xf59e0b);
    slot.ringMat.color.lerp(new THREE.Color(0xffffff), 0.22);
    slot.ringMat.opacity = clamp(opacity * 1.18, 0.1, 0.96);

    slot.group.visible = true;
    slot.group.position.set(cx, finiteOr(opts.y, baseGroundY), cz);
    slot.baseDisc.scale.set(radius * 0.94, 1, radius * 0.94);
    slot.outerRing.scale.set(radius, 1, radius);
    applyCircleProgress(slot, progress);
  }

  function hideCircle(id = "default"): void {
    const key = id.trim() || "default";
    for (let i = 0; i < circlePool.length; i++) {
      const slot = circlePool[i]!;
      if (slot.active && slot.id === key) {
        slot.active = false;
        slot.group.visible = false;
      }
    }
  }

  function showCone(opts: GroundConeIndicatorOptions): void {
    if (disposed) return;
    const id = (opts.id ?? "default").trim() || "default";
    const slot = acquireKeyedSlot(conePool, id);
    const [ox, oz] = readXZ(opts.origin);
    const { yaw } = resolveYawAndDistance(ox, oz, opts.direction, opts.target);
    const radius = Math.max(0.25, finiteOr(opts.radius, 5));
    const spreadRad =
      opts.angleRad !== undefined && Number.isFinite(opts.angleRad)
        ? clamp(opts.angleRad, THREE.MathUtils.degToRad(5), THREE.MathUtils.degToRad(355))
        : THREE.MathUtils.degToRad(clamp(finiteOr(opts.angleDeg, 60), 5, 355));
    const opacity = clamp(finiteOr(opts.opacity, 0.62), 0.05, 1);
    const progress = clamp(finiteOr(opts.progress, 0), 0, 1);

    slot.active = true;
    slot.id = id;
    slot.ageSec = 0;
    slot.durationSec = Math.max(0, finiteOr(opts.durationSec, 0));
    slot.autoProgress = Boolean(opts.autoProgress && slot.durationSec > 0);
    slot.initialProgress = progress;
    slot.baseOpacity = opacity;

    (slot.material.uniforms.uColor!.value as THREE.Color).set(opts.color ?? 0x38bdf8);
    slot.material.uniforms.uOpacity!.value = opacity;
    slot.material.uniforms.uHalfAngleRad!.value = spreadRad * 0.5;
    slot.material.uniforms.uProgress!.value = progress;
    slot.material.uniforms.uTime!.value = elapsedSec;

    slot.mesh.visible = true;
    slot.mesh.position.set(ox, finiteOr(opts.y, baseGroundY + 0.005), oz);
    slot.mesh.rotation.set(0, yaw, 0);
    slot.mesh.scale.set(radius, 1, radius);
  }

  function hideCone(id = "default"): void {
    const key = id.trim() || "default";
    for (let i = 0; i < conePool.length; i++) {
      const slot = conePool[i]!;
      if (slot.active && slot.id === key) {
        slot.active = false;
        slot.mesh.visible = false;
      }
    }
  }

  function removeRangeRing(id: string): void {
    const key = id.trim();
    if (!key) return;
    for (let i = 0; i < rangeRingPool.length; i++) {
      const slot = rangeRingPool[i]!;
      if (slot.active && slot.id === key) {
        slot.active = false;
        slot.group.visible = false;
      }
    }
  }

  function setRangeRing(id: string, opts: GroundRangeRingOptions | null): void {
    if (disposed) return;
    const key = id.trim();
    if (!key) return;
    if (!opts || opts.visible === false) {
      removeRangeRing(key);
      return;
    }

    let slot: RangeRingSlot | null = null;
    for (let i = 0; i < rangeRingPool.length; i++) {
      if (rangeRingPool[i]!.active && rangeRingPool[i]!.id === key) {
        slot = rangeRingPool[i]!;
        break;
      }
    }
    if (!slot) {
      for (let i = 0; i < rangeRingPool.length; i++) {
        if (!rangeRingPool[i]!.active) {
          slot = rangeRingPool[i]!;
          break;
        }
      }
    }
    if (!slot) slot = rangeRingPool[0]!;

    const state: GroundRangeRingState = opts.state && Object.hasOwn(RANGE_RING_STYLES, opts.state)
      ? opts.state
      : "blue";
    const style = RANGE_RING_STYLES[state];
    const [cx, cz] = readXZ(opts.center);
    const radius = Math.max(0.25, finiteOr(opts.radius, 6));
    const opacity = clamp(finiteOr(opts.opacity, style.opacity), 0.05, 1);

    slot.active = true;
    slot.id = key;
    slot.state = state;
    slot.pulse = opts.pulse ?? true;
    slot.baseOpacity = opacity;
    slot.radius = radius;

    slot.outerMat.color.set(opts.color ?? style.hex);
    slot.innerMat.color.set(opts.color ?? style.hex);
    slot.outerMat.opacity = opacity;
    slot.innerMat.opacity = opacity * (state === "red" || state === "aggro" ? 0.36 : 0.2);

    slot.group.visible = true;
    slot.group.position.set(cx, finiteOr(opts.y, baseGroundY - 0.005), cz);
    slot.group.scale.set(radius, 1, radius);
  }

  function spawnClickRipple(position: GroundIndicatorVec3Like, opts: GroundClickRippleOptions = {}): void {
    if (disposed) return;
    let slot: ClickRippleSlot | null = null;
    for (let i = 0; i < ripplePool.length; i++) {
      if (!ripplePool[i]!.active) {
        slot = ripplePool[i]!;
        break;
      }
    }
    if (!slot) {
      slot = ripplePool[rippleCursor % ripplePool.length]!;
      rippleCursor = (rippleCursor + 1) % ripplePool.length;
    }

    const [px, pz] = readXZ(position);
    const startRadius = Math.max(0.05, finiteOr(opts.startRadius, 0.18));
    const endRadius = Math.max(startRadius + 0.05, finiteOr(opts.endRadius, 1.25));
    const durationSec = Math.max(0.08, finiteOr(opts.durationSec, 0.42));
    const opacity = clamp(finiteOr(opts.opacity, 0.85), 0.1, 1);

    slot.active = true;
    slot.ageSec = 0;
    slot.durationSec = durationSec;
    slot.startRadius = startRadius;
    slot.endRadius = endRadius;
    slot.baseOpacity = opacity;

    slot.ringMat.color.set(opts.color ?? 0x34d399);
    slot.ringMat.opacity = opacity;
    slot.centerMat.color.set(opts.color ?? 0x34d399);
    slot.centerMat.color.lerp(new THREE.Color(0xffffff), 0.35);
    slot.centerMat.opacity = opacity;

    slot.group.visible = true;
    slot.group.position.set(px, finiteOr(opts.y, baseGroundY + 0.012), pz);
    slot.ringMesh.scale.set(startRadius, 1, startRadius);
    slot.centerMesh.scale.set(startRadius * 0.55, 1, startRadius * 0.55);
  }

  function update(rawDt: number): void {
    if (disposed) return;
    const dt = Number.isFinite(rawDt) && rawDt > 0 ? Math.min(0.25, rawDt) : 0;
    elapsedSec += dt;

    for (let i = 0; i < linePool.length; i++) {
      const slot = linePool[i]!;
      if (!slot.active) continue;
      slot.ageSec += dt;
      if (slot.durationSec > 0) {
        if (slot.ageSec >= slot.durationSec) {
          slot.active = false;
          slot.group.visible = false;
          continue;
        }
        if (slot.autoProgress) {
          const t = slot.ageSec / slot.durationSec;
          applyLineFill(slot, slot.initialProgress + (1 - slot.initialProgress) * t);
        }
      }
    }

    for (let i = 0; i < circlePool.length; i++) {
      const slot = circlePool[i]!;
      if (!slot.active) continue;
      slot.ageSec += dt;
      if (slot.durationSec > 0) {
        if (slot.ageSec >= slot.durationSec) {
          slot.active = false;
          slot.group.visible = false;
          continue;
        }
        if (slot.autoProgress) {
          const t = slot.ageSec / slot.durationSec;
          applyCircleProgress(slot, slot.initialProgress + (1 - slot.initialProgress) * t);
        }
      }
    }

    for (let i = 0; i < conePool.length; i++) {
      const slot = conePool[i]!;
      if (!slot.active) continue;
      slot.ageSec += dt;
      slot.material.uniforms.uTime!.value = elapsedSec;
      if (slot.durationSec > 0) {
        if (slot.ageSec >= slot.durationSec) {
          slot.active = false;
          slot.mesh.visible = false;
          continue;
        }
        if (slot.autoProgress) {
          const t = slot.ageSec / slot.durationSec;
          slot.material.uniforms.uProgress!.value = clamp(
            slot.initialProgress + (1 - slot.initialProgress) * t,
            0,
            1,
          );
        }
      }
    }

    for (let i = 0; i < rangeRingPool.length; i++) {
      const slot = rangeRingPool[i]!;
      if (!slot.active) continue;
      const style = RANGE_RING_STYLES[slot.state];
      if (slot.pulse) {
        const wave = 0.5 + 0.5 * Math.sin(elapsedSec * style.pulseSpeed);
        const factor = 1 - style.pulseAmp * 0.5 + style.pulseAmp * wave;
        slot.outerMat.opacity = clamp(slot.baseOpacity * factor, 0.08, 0.98);
        slot.innerMat.opacity = clamp(
          slot.baseOpacity * (slot.state === "red" || slot.state === "aggro" ? 0.42 : 0.22) * factor,
          0.04,
          0.65,
        );
      }
    }

    for (let i = 0; i < ripplePool.length; i++) {
      const slot = ripplePool[i]!;
      if (!slot.active) continue;
      slot.ageSec += dt;
      if (slot.ageSec >= slot.durationSec) {
        slot.active = false;
        slot.group.visible = false;
        continue;
      }
      const u = clamp(slot.ageSec / slot.durationSec, 0, 1);
      const easeOut = 1 - (1 - u) * (1 - u) * (1 - u);
      const radius = slot.startRadius + (slot.endRadius - slot.startRadius) * easeOut;
      const fade = (1 - u) * (1 - u * 0.35);
      slot.ringMesh.scale.set(radius, 1, radius);
      slot.ringMat.opacity = clamp(slot.baseOpacity * fade, 0, 1);
      const dotR = Math.max(0.01, slot.startRadius * 0.55 * (1 - u));
      slot.centerMesh.scale.set(dotR, 1, dotR);
      slot.centerMat.opacity = clamp(slot.baseOpacity * (1 - u), 0, 1);
    }
  }

  function clear(): void {
    elapsedSec = 0;
    rippleCursor = 0;
    for (let i = 0; i < linePool.length; i++) {
      linePool[i]!.active = false;
      linePool[i]!.group.visible = false;
    }
    for (let i = 0; i < circlePool.length; i++) {
      circlePool[i]!.active = false;
      circlePool[i]!.group.visible = false;
    }
    for (let i = 0; i < conePool.length; i++) {
      conePool[i]!.active = false;
      conePool[i]!.mesh.visible = false;
    }
    for (let i = 0; i < rangeRingPool.length; i++) {
      rangeRingPool[i]!.active = false;
      rangeRingPool[i]!.group.visible = false;
    }
    for (let i = 0; i < ripplePool.length; i++) {
      ripplePool[i]!.active = false;
      ripplePool[i]!.group.visible = false;
    }
  }

  function getStats(): GroundSkillIndicatorsStats {
    let activeLines = 0;
    let activeCircles = 0;
    let activeCones = 0;
    let activeRangeRings = 0;
    let activeRipples = 0;
    for (let i = 0; i < linePool.length; i++) if (linePool[i]!.active) activeLines += 1;
    for (let i = 0; i < circlePool.length; i++) if (circlePool[i]!.active) activeCircles += 1;
    for (let i = 0; i < conePool.length; i++) if (conePool[i]!.active) activeCones += 1;
    for (let i = 0; i < rangeRingPool.length; i++) if (rangeRingPool[i]!.active) activeRangeRings += 1;
    for (let i = 0; i < ripplePool.length; i++) if (ripplePool[i]!.active) activeRipples += 1;
    return {
      activeLines,
      activeCircles,
      activeCones,
      activeRangeRings,
      activeRipples,
      poolCapacities: {
        lines: maxLines,
        circles: maxCircles,
        cones: maxCones,
        rangeRings: maxRangeRings,
        ripples: maxRipples,
      },
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clear();
    root.removeFromParent();
    root.clear();
    for (let i = 0; i < sharedGeometries.length; i++) {
      sharedGeometries[i]!.dispose();
    }
    for (let i = 0; i < ownedMaterials.length; i++) {
      ownedMaterials[i]!.dispose();
    }
    linePool.length = circlePool.length = conePool.length = rangeRingPool.length = ripplePool.length = 0;
    sharedGeometries.length = ownedMaterials.length = 0;
  }

  return {
    root,
    showLine,
    hideLine,
    showCircle,
    hideCircle,
    showCone,
    hideCone,
    setRangeRing,
    removeRangeRing,
    spawnClickRipple,
    update,
    clear,
    getStats,
    dispose,
  };
}
