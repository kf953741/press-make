import * as THREE from "three";
import {
  FrameTimeTracker,
  bindSceneLiveArtRecipe,
  createAtmosphericSkyRig,
  createContactVfxSystem,
  createFollowCamera3C,
  createHumanoidPoseController,
  createLayeredAudioEngine,
  createStylizedArticulatedRig,
  createSurfaceTrailSystem,
  createTieredRenderer,
  type BoundArtRecipe,
  type LayeredAudioEngine,
  type LiveArtRecipeDescriptor,
  type LiveArtRecipePatchResponse,
} from "@pressmake/three-runtime";
import type { ObjectRef, QualityRuntimeMetrics, SandKiteRescueSim, SandKiteTuning } from "./sim.js";

export interface SandKiteRenderPose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly heading: number;
  readonly carveAngle: number;
  readonly speed: number;
  readonly normal: readonly [number, number, number];
  readonly grounded: boolean;
  readonly boosting: boolean;
  readonly airTime: number;
  readonly lastLandingImpact: number;
}

export interface SandKiteViewHandle {
  readonly audio: LayeredAudioEngine;
  render(
    sim: SandKiteRescueSim,
    dt: number,
    tuning: SandKiteTuning,
    present?: boolean,
    poseOverride?: Readonly<SandKiteRenderPose>,
  ): void;
  reset(sim: SandKiteRescueSim, present?: boolean): void;
  setTuning(tuning: SandKiteTuning): void;
  objects(sim: SandKiteRescueSim): ObjectRef[];
  getArtRecipeDescriptor(sceneId: string): LiveArtRecipeDescriptor;
  applyObjectPatch(
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ): LiveArtRecipePatchResponse | null;
  pickAtNormalized(nx: number, ny: number, sim: SandKiteRescueSim): ObjectRef | null;
  setSelectedObjectId(id: string | null): void;
  getQualityMetrics(): QualityRuntimeMetrics;
  dispose(): void;
}

export function clippedScreenBounds(cx: number, cy: number, halfW: number, halfH: number) {
  const x = Math.max(0, cx - halfW), y = Math.max(0, cy - halfH);
  const right = Math.min(1, cx + halfW), bottom = Math.min(1, cy + halfH);
  if (!(right > x && bottom > y)) return undefined;
  return { x, y, w: right - x, h: bottom - y };
}

function releaseMeshes(group: THREE.Object3D): void {
  const materials = new Set<THREE.Material>(), geometries = new Set<THREE.BufferGeometry>();
  group.traverse(node => {
    const mesh = node as THREE.Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    if (mesh.material) for (const material of [mesh.material].flat()) materials.add(material);
  });
  geometries.forEach(geometry => geometry.dispose());
  materials.forEach(material => material.dispose());
  group.clear();
}

function createSandRippleTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const pixels = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = 2 * Math.PI * x / size, v = 2 * Math.PI * y / size;
    const wave = Math.cos(7*v + u + 1.2*Math.sin(u) + 0.38*Math.sin(2*u-v));
    const grain = ((Math.imul(x+1, 73856093) ^ Math.imul(y+1,19349663)) >>> 0) % 7;
    const shade = Math.round(224 + 20 * Math.pow((1+wave)/2, 2.4) + grain);
    const i = 4 * (y * size + x);
    pixels.data[i] = pixels.data[i+1] = pixels.data[i+2] = shade;
    pixels.data[i+3] = 255;
  }
  ctx.putImageData(pixels,0,0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(220 / 7.5, 620 / 6);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * High-craft 3D Desert Kite Rescue view composed cleanly from @pressmake/three-runtime:
 * - Sunlit golden desert sky dome & 3-point lighting rig
 * - Shaded procedural sand dune sea with ridge variation & desert mesas
 * - Articulated surfer rig with live enforceFootLock + sandboard + soaring parafoil kite & taut dual lines
 * - Persistent dark-ochre sand carve tracks, contact-driven sand/kite VFX, and layered WebAudio mixer
 */
export function createSandKiteView(stageEl: HTMLElement, sim: SandKiteRescueSim): SandKiteViewHandle {
  const rt = createTieredRenderer(stageEl, { exposure: 1.14, maxDpr: 2 });
  const audio = createLayeredAudioEngine(sim.bus);
  const frameTracker = new FrameTimeTracker(120);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    60,
    (stageEl.clientWidth || 1280) / Math.max(1, stageEl.clientHeight || 720),
    0.2,
    1600,
  );
  const sky = createAtmosphericSkyRig(scene, "desert-gold");
  const trails = createSurfaceTrailSystem(scene, sim.bus, {
    maxPoints: 380,
    color: 0x8f592c,
    width: 0.72,
    length: 1.6,
  });
  const vfx = createContactVfxSystem(scene, sim.bus, {
    surfacePrimary: 0xffcf82,
    boostCore: 0x38bdf8,
    boostHalo: 0xffd16a,
    celebration: 0x10b981,
  });
  const cam3c = createFollowCamera3C(camera, sim.terrain, sim.bus, {
    distance: 8.8,
    height: 3.9,
    lookAhead: 7.5,
    terrainClearance: 1.6,
  });

  // Procedural shaded sand dune sea mesh
  const lowCore =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;
  const sandRipple = rt.renderer ? createSandRippleTexture() : null;
  if (sandRipple && rt.renderer) sandRipple.anisotropy = lowCore ? 1 : Math.min(8, rt.renderer.capabilities.getMaxAnisotropy());
  let duneMesh: THREE.Mesh | null = null;
  let builtWorldSeed: number | null = null;
  function rebuildTerrainMesh(s: SandKiteRescueSim): void {
    if (duneMesh) {
      duneMesh.geometry.dispose();
      (duneMesh.material as THREE.Material).dispose();
      scene.remove(duneMesh);
    }
    const width = 220;
    const depth = 620;
    const segX = lowCore ? 48 : 76;
    const segZ = lowCore ? 88 : 140;
    const geo = new THREE.PlaneGeometry(width, depth, segX, segZ);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colArr = new Float32Array(pos.count * 3);
    const warmSand = new THREE.Color(0xb87943);
    const brightCrest = new THREE.Color(0xffdda1);
    const ridgeRock = new THREE.Color(0x9a5534);
    const c = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i) - 240;
      const sample = s.terrain.sample(x, z);
      pos.setXYZ(i, x, sample.height, z);
      const slopeLit = THREE.MathUtils.clamp(0.42 + sample.normal[0]*2.2 - sample.normal[2]*2.4, 0, 1);
      const rockyEdge = THREE.MathUtils.smoothstep(Math.abs(x), 48, 88);
      c.copy(warmSand).lerp(brightCrest, slopeLit).lerp(ridgeRock, rockyEdge * (0.60 - 0.26*slopeLit));
      colArr[i * 3] = c.r;
      colArr[i * 3 + 1] = c.g;
      colArr[i * 3 + 2] = c.b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colArr, 3));
    geo.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: sandRipple,
      bumpMap: sandRipple,
      bumpScale: 0.06,
      roughness: 0.92,
      metalness: 0.04,
    });
    duneMesh = new THREE.Mesh(geo, mat);
    duneMesh.receiveShadow = true;
    scene.add(duneMesh);
  }


  // Articulated surfer + carved sandboard + soaring parafoil kite
  const rig = createStylizedArticulatedRig({
    suit: 0x294762,
    accent: 0xf97316,
    scarf: 0x38bdf8,
    visor: 0xfde68a,
  });
  const pose = createHumanoidPoseController(rig);
  pose.root.userData.pressmakeObjectId = "player-surfer";
  pose.root.userData.pressmakeLabel = "沙海救援滑手";
  scene.add(pose.root);

  const boardGeo = new THREE.BoxGeometry(0.46, 0.07, 1.55);
  const boardMat = new THREE.MeshStandardMaterial({
    color: 0xf97316,
    roughness: 0.32,
    metalness: 0.35,
  });
  const boardMesh = new THREE.Mesh(boardGeo, boardMat);
  boardMesh.position.set(0, 0.04, 0);
  boardMesh.castShadow = true;
  pose.boardMount.add(boardMesh);

  // Soaring parafoil kite + dual tether lines
  const kiteGroup = new THREE.Group();
  kiteGroup.userData.pressmakeObjectId = "parafoil-kite";
  kiteGroup.userData.pressmakeLabel = "疾风翼伞风筝";
  // Each row follows the arched leading edge, with a tapered chord at the wingtips.
  function canopyPoint(u: number, v: number): THREE.Vector3 {
    const chord = 1.35 - 0.48 * u*u;
    return new THREE.Vector3(2.8*u, 0.65 - 1.05*u*u + (1-v*v)*0.26, v*chord*0.5 + 0.38*u*u);
  }
  const canopy = new THREE.PlaneGeometry(2, 2, 28, 8);
  const vertices = canopy.getAttribute("position");
  const colors = new Float32Array(vertices.count * 3);
  for (let i = 0; i < vertices.count; i++) {
    const u = vertices.getX(i), v = vertices.getY(i);
    const p = canopyPoint(u, v);
    vertices.setXYZ(i, p.x, p.y, p.z);
    new THREE.Color(v > 0.6 || (Math.abs(u) > 0.66 && Math.abs(u) < 0.81) ? 0x48d8ed : 0xff8b26).toArray(colors, i*3);
  }
  canopy.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  canopy.computeVertexNormals();
  const sail = new THREE.Mesh(canopy, new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.62, emissive: 0xff8433, emissiveIntensity: 0.14 }));
  sail.castShadow = true;
  kiteGroup.add(sail);
  const bridles = [canopyPoint(-0.82, 0), canopyPoint(0.82, 0)];
  scene.add(kiteGroup);

  const linePositions = new Float32Array(12);
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute("position", new THREE.BufferAttribute(linePositions, 3));
  const lineMat = new THREE.LineBasicMaterial({ color: 0xfef3c7, transparent: true, opacity: 0.85 });
  const tetherLines = new THREE.LineSegments(lineGeo, lineMat);
  tetherLines.frustumCulled = false;
  scene.add(tetherLines);

  // Dynamic travelers & sandstorm vortices
  const propGroup = new THREE.Group();
  scene.add(propGroup);
  const travelerMeshes = new Map<string, THREE.Group>();
  const stormMeshes = new Map<string, THREE.Group>();

  const beaconCanvas = document.createElement("canvas");
  beaconCanvas.width = 4; beaconCanvas.height = 128;
  const beaconCtx = beaconCanvas.getContext("2d")!;
  const beamFade = beaconCtx.createLinearGradient(0,0,0,128);
  beamFade.addColorStop(0,"#000"); beamFade.addColorStop(0.35,"#666"); beamFade.addColorStop(1,"#fff");
  beaconCtx.fillStyle = beamFade; beaconCtx.fillRect(0,0,4,128);
  const beamMask = new THREE.CanvasTexture(beaconCanvas);

  function rebuildWorldProps(s: SandKiteRescueSim): void {
    releaseMeshes(propGroup);
    travelerMeshes.clear();
    stormMeshes.clear();

    for (const tr of s.travelers) {
      const g = new THREE.Group();
      g.position.set(tr.x, tr.y, tr.z);
      g.userData.pressmakeObjectId = tr.id;
      g.userData.pressmakeLabel = tr.highRisk ? "险道遇险旅人 (2×)" : "遇险旅人";

      const beacon = new THREE.Mesh(
        new THREE.CylinderGeometry(0.38, 1.1, 28, 10, 1, true),
        new THREE.MeshBasicMaterial({
          color: tr.highRisk ? 0x38bdf8 : 0x10b981,
          transparent: true,
          opacity: 0.68,
          alphaMap: beamMask,
          toneMapped: false,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      beacon.position.y = 14;
      g.add(beacon);

      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(3.2, 0.2, 8, 24),
        new THREE.MeshStandardMaterial({
          color: tr.highRisk ? 0xfde047 : 0x34d399,
          emissive: tr.highRisk ? 0xf59e0b : 0x10b981,
          emissiveIntensity: 0.55,
        }),
      );
      ring.name = "rescue-ring";
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.65;
      g.add(ring);

      const person = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.36, 1.0, 6, 10),
        new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.4 }),
      );
      person.position.y = 0.9;
      person.castShadow = true;
      g.add(person);

      propGroup.add(g);
      travelerMeshes.set(tr.id, g);
    }

    for (const st of s.storms) {
      const g = new THREE.Group();
      g.position.set(st.x, st.y, st.z);
      g.userData.pressmakeObjectId = st.id;
      g.userData.pressmakeLabel = "赤红沙暴旋涡";
      const funnel = new THREE.Mesh(
        new THREE.ConeGeometry(st.radius * 0.72, 16, 14, 1, true),
        new THREE.MeshBasicMaterial({
          color: 0xdc2626,
          transparent: true,
          opacity: 0.36,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      funnel.rotation.x = Math.PI;
      funnel.position.y = 8;
      g.add(funnel);

      const floorRing = new THREE.Mesh(
        new THREE.RingGeometry(st.radius * 0.65, st.radius, 24),
        new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.42, side: THREE.DoubleSide }),
      );
      floorRing.rotation.x = -Math.PI / 2;
      floorRing.position.y = 0.14;
      g.add(floorRing);

      propGroup.add(g);
      stormMeshes.set(st.id, g);
    }
  }


  const selectionRing = new THREE.Mesh(
    new THREE.TorusGeometry(1.4, 0.08, 8, 24),
    new THREE.MeshBasicMaterial({ color: 0xfde047 }),
  );
  selectionRing.rotation.x = Math.PI / 2;
  selectionRing.visible = false;
  scene.add(selectionRing);

  let activeArtRecipe: BoundArtRecipe | null = null;
  const liveArt = bindSceneLiveArtRecipe({
    scene,
    renderer: rt.renderer,
    skyRig: sky,
    tintMaterials: true,
    onApply: (recipe) => {
      activeArtRecipe = recipe;
    },
  });

  let selectedObjectId: string | null = null;
  let elapsed = 0;
  let lastPoseTel = pose.getTelemetry();
  const upVec = new THREE.Vector3(0, 1, 0);
  const surfNorm = new THREE.Vector3();
  const rollAxis = new THREE.Vector3(0, 0, 1);
  const handWorld = new THREE.Vector3(), bridleWorld = new THREE.Vector3();
  const alignQ = new THREE.Quaternion();
  const yawQ = new THREE.Quaternion();
  const leanQ = new THREE.Quaternion();
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const projVec = new THREE.Vector3();

  const onResize = () => {
    const w = stageEl.clientWidth || window.innerWidth || 1280;
    const h = stageEl.clientHeight || window.innerHeight || 720;
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    rt.resize(w, h);
  };
  window.addEventListener("resize", onResize);

  let paintedTrailPoints = 0;
  const trailMatrix = new THREE.Matrix4();
  const projected = new THREE.Vector3();
  function renderCanvas2dFallback(s: SandKiteRescueSim, st: SandKiteRescueSim["state"] = s.state): void {
    const ctx = rt.ctx2d;
    if (!ctx) return;
    const w = rt.canvas.width;
    const h = rt.canvas.height;
    const skyGrad = ctx.createLinearGradient(0, 0, 0, h * 0.55);
    skyGrad.addColorStop(0, activeArtRecipe ? activeArtRecipe.palette.skyZenith : "#1d4e89");
    skyGrad.addColorStop(1, activeArtRecipe ? activeArtRecipe.palette.skyHorizon : "#f9c784");
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, w, h * 0.55);

    const sandGrad = ctx.createLinearGradient(0, h * 0.52, 0, h);
    sandGrad.addColorStop(0, activeArtRecipe ? activeArtRecipe.palette.surfaceBase : "#ebb977");
    sandGrad.addColorStop(1, activeArtRecipe ? activeArtRecipe.palette.shadowTint : "#b46b37");
    ctx.fillStyle = sandGrad;
    ctx.fillRect(0, h * 0.52, w, h * 0.48);

    const px = w * 0.5 + Math.max(-0.35, Math.min(0.35, st.x * 0.008)) * w;
    const py = h * 0.72 - Math.min(h * 0.2, (st.y - s.terrain.sample(st.x, st.z).height) * 8);

    function project(x: number, y: number, z: number) {
      projected.set(x,y,z).project(camera);
      if (projected.z < -1 || projected.z > 1 || Math.abs(projected.x) > 1.1) return;
      return [(projected.x+1)*w/2, (1-projected.y)*h/2] as const;
    }
    ctx.fillStyle = "rgba(142,83,40,.32)";
    paintedTrailPoints = 0;
    for (let i = 0; i < trails.pointCount(); i++) {
      trails.mesh.getMatrixAt(i, trailMatrix);
      const p = project(trailMatrix.elements[12], trailMatrix.elements[13], trailMatrix.elements[14]);
      if (p) { ctx.beginPath(); ctx.ellipse(...p, 3, 6, -st.carveAngle, 0, 2*Math.PI); ctx.fill(); paintedTrailPoints++; }
    }
    for (const storm of s.storms) {
      const p = project(storm.x,storm.y,storm.z);
      if (!p) continue;
      ctx.fillStyle = "rgba(183,65,35,.68)";
      ctx.beginPath(); ctx.moveTo(p[0],p[1]); ctx.lineTo(p[0]-15,p[1]-35); ctx.lineTo(p[0]+15,p[1]-32); ctx.fill();
    }
    for (const tr of s.travelers) {
      const p = !tr.rescued && project(tr.x,tr.y,tr.z);
      if (!p) continue;
      const ht = Math.max(10, h * 2 / Math.max(8, Math.abs(tr.z-st.z)));
      ctx.fillStyle = "#21e6a1"; ctx.fillRect(p[0]-2,p[1]-ht,4,ht);
      ctx.strokeStyle = "#91ffd7"; ctx.beginPath(); ctx.ellipse(...p, 7, 3, 0, 0, Math.PI*2); ctx.stroke();
    }

    // Kite lines + kite sail
    const kx = px + st.carveAngle * 24;
    const ky = py - (st.boosting ? 118 : 88);
    ctx.strokeStyle = "#fef3c7";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px - 8, py - 18);
    ctx.lineTo(kx - 28, ky);
    ctx.moveTo(px + 8, py - 18);
    ctx.lineTo(kx + 28, ky);
    ctx.stroke();

    ctx.fillStyle = "#f97316";
    ctx.beginPath();
    ctx.moveTo(kx, ky - 22);
    ctx.lineTo(kx + 42, ky + 10);
    ctx.lineTo(kx - 42, ky + 10);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#162447";
    ctx.fillRect(px - 12, py - 32, 24, 32);
    ctx.fillStyle = "#38bdf8";
    ctx.fillRect(px - 18, py - 2, 36, 8);
  }

  function render(
    s: SandKiteRescueSim,
    dt: number,
    tuning: SandKiteTuning,
    present = true,
    poseOverride?: Readonly<SandKiteRenderPose>,
  ): void {
    const t0 = performance.now();
    elapsed += dt;
    const st = poseOverride ? { ...s.state, ...poseOverride } : s.state;

    setTuning(tuning);

    // Orient rider on terrain normal + heading + carve roll
    pose.root.position.set(st.x, st.y, st.z);
    surfNorm.set(st.normal[0], st.normal[1], st.normal[2]).normalize();
    alignQ.setFromUnitVectors(upVec, st.grounded ? surfNorm : upVec);
    yawQ.setFromAxisAngle(upVec, st.heading);
    leanQ.setFromAxisAngle(rollAxis, -st.carveAngle * 0.34);
    pose.root.quaternion.copy(alignQ).multiply(yawQ).multiply(leanQ);

    lastPoseTel = pose.update(
      {
        speed: st.speed,
        carveAngle: st.carveAngle,
        grounded: st.grounded,
        airTime: st.airTime,
        boosting: st.boosting,
        landingCompression: st.lastLandingImpact,
        time: elapsed,
      },
      dt,
    );

    // Position soaring kite ahead/above rider and update dual tether lines
    const fwdX = -Math.sin(st.heading);
    const fwdZ = -Math.cos(st.heading);
    const rightX = Math.cos(st.heading);
    const rightZ = -Math.sin(st.heading);
    const kiteHeight = st.boosting ? 7.6 : 5.4;
    const kiteAhead = st.boosting ? 4.8 : 3.2;
    const kx = st.x + fwdX * kiteAhead + rightX * (st.carveAngle * 2.2);
    const ky = st.y + kiteHeight + Math.sin(elapsed * 3.2) * 0.35;
    const kz = st.z + fwdZ * kiteAhead + rightZ * (st.carveAngle * 2.2);
    kiteGroup.position.set(kx, ky, kz);
    kiteGroup.rotation.set(st.boosting ? -0.35 : -0.18, st.heading, -st.carveAngle * 0.48);

    const posAttr = lineGeo.attributes.position as THREE.BufferAttribute;
    for (const [index, side] of ["l", "r"].entries()) {
      const hand = pose.bones.get(side === "l" ? "hand_l" : "hand_r");
      const start = hand ? hand.localToWorld(handWorld.set(0,0,0)) :
        pose.root.localToWorld(handWorld.set(index ? 0.28 : -0.28, 1.2, 0));
      const end = kiteGroup.localToWorld(bridleWorld.copy(bridles[index]!));
      posAttr.setXYZ(index*2, start.x, start.y, start.z);
      posAttr.setXYZ(index*2+1, end.x, end.y, end.z);
    }
    posAttr.needsUpdate = true;

    // Update rescue beacon & sandstorm animations
    for (const tr of s.travelers) {
      const m = travelerMeshes.get(tr.id);
      if (m) {
        m.visible = !tr.rescued;
        m.getObjectByName("rescue-ring")?.scale.setScalar(1 + 0.09 * Math.sin(elapsed * 3));
      }
    }
    for (const storm of s.storms) {
      const m = stormMeshes.get(storm.id);
      if (m) m.rotation.y = elapsed * 2.8;
    }

    sky.updateAnchor(st.x, st.y, st.z);
    cam3c.update(
      {
        x: st.x,
        y: st.y,
        z: st.z,
        heading: st.heading,
        speed: st.speed,
        carveAngle: st.carveAngle,
        boosting: st.boosting,
      },
      dt,
    );
    vfx.update(dt);

    audio.updateContinuous({
      speed: s.phase === "playing" ? st.speed : 0,
      carveIntensity: s.phase === "playing" ? Math.abs(st.carveAngle) : 0,
      grounded: s.phase === "playing" && st.grounded,
      boosting: s.phase === "playing" && st.boosting,
      surface: st.surface,
    });

    if (selectedObjectId === "player-surfer") {
      selectionRing.visible = true;
      selectionRing.position.set(st.x, st.y + 0.18, st.z);
    } else if (selectedObjectId && travelerMeshes.has(selectedObjectId)) {
      const target = travelerMeshes.get(selectedObjectId)!;
      selectionRing.visible = target.visible;
      selectionRing.position.set(target.position.x, target.position.y + 0.25, target.position.z);
    } else {
      selectionRing.visible = false;
    }

    if (!present) return;
    camera.updateMatrixWorld();
    if (rt.renderer) {
      rt.renderer.render(scene, camera);
    } else {
      renderCanvas2dFallback(s, st);
    }
    frameTracker.record(performance.now() - t0);
  }

  function projectToScreenBounds(worldPos: THREE.Vector3, wHalf: number, hHalf: number) {
    projVec.copy(worldPos).project(camera);
    if (projVec.z < -1 || projVec.z > 1) return undefined;
    const cx = (projVec.x + 1) * 0.5;
    const cy = (1 - projVec.y) * 0.5;
    return clippedScreenBounds(cx, cy, wHalf, hHalf);
  }

  function objects(s: SandKiteRescueSim): ObjectRef[] {
    const out: ObjectRef[] = [
      {
        sceneId: s.sceneId,
        objectId: "player-surfer",
        kind: "player",
        label: "沙海救援滑手",
        screenBounds: projectToScreenBounds(pose.root.position, 0.08, 0.12),
      },
      {
        sceneId: s.sceneId,
        objectId: "parafoil-kite",
        kind: "prop",
        label: "疾风翼伞风筝",
        screenBounds: projectToScreenBounds(kiteGroup.position, 0.1, 0.07),
      },
    ];
    for (const tr of s.travelers) {
      if (tr.rescued) continue;
      const b = projectToScreenBounds(new THREE.Vector3(tr.x, tr.y + 1.5, tr.z), 0.05, 0.09);
      if (b) {
        out.push({
          sceneId: s.sceneId,
          objectId: tr.id,
          kind: "goal",
          label: tr.highRisk ? "险道遇险旅人 (2×)" : "遇险旅人",
          screenBounds: b,
        });
      }
    }
    for (const storm of s.storms) {
      const screenBounds = projectToScreenBounds(projVec.set(storm.x, storm.y + 4, storm.z), 0.06, 0.10);
      if (screenBounds) out.push({ sceneId: s.sceneId, objectId: storm.id, kind: "hazard", label: "沙暴旋涡", screenBounds });
    }
    return out.filter(object => object.screenBounds);
  }

  function pickAtNormalized(nx: number, ny: number, s: SandKiteRescueSim): ObjectRef | null {
    ndc.set(nx * 2 - 1, -(ny * 2 - 1));
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects([pose.root, kiteGroup, propGroup], true);
    for (const hit of hits) {
      let cur: THREE.Object3D | null = hit.object;
      while (cur) {
        if (typeof cur.userData.pressmakeObjectId === "string") {
          const id = cur.userData.pressmakeObjectId;
          return objects(s).find(o => o.objectId === id) ?? null;
        }
        cur = cur.parent;
      }
    }
    return null;
  }

  function setTuning(tuning: SandKiteTuning): void {
    vfx.setIntensity(tuning.vfxIntensity);
    cam3c.setReducedMotion(tuning.reducedMotion);
  }

  return {
    audio, setTuning,
    render,
    reset(s: SandKiteRescueSim, present = true) {
      trails.reset();
      elapsed = paintedTrailPoints = 0;
      selectedObjectId = null;
      audio.reset();
      vfx.reset(s.seed);
      setTuning(s.getTuning());
      cam3c.setTerrain(s.terrain);
      pose.reset();
      lastPoseTel = pose.getTelemetry();
      if (builtWorldSeed !== s.seed) {
        rebuildTerrainMesh(s);
        rebuildWorldProps(s);
        builtWorldSeed = s.seed;
        if (liveArt.getCurrentId() !== "original") {
          liveArt.apply(liveArt.getCurrentId());
        }
      } else {
        for (const tr of s.travelers) {
          const mesh = travelerMeshes.get(tr.id);
          if (mesh) mesh.visible = !tr.rescued;
        }
      }
      cam3c.reset({
        x: s.state.x,
        y: s.state.y,
        z: s.state.z,
        heading: s.state.heading,
        speed: s.state.speed,
        carveAngle: s.state.carveAngle,
        boosting: s.state.boosting,
      });
      render(s, 0, s.getTuning(), present);
      frameTracker.reset();
    },
    objects,
    getArtRecipeDescriptor(sceneId: string) {
      return liveArt.getDescriptor(sceneId);
    },
    applyObjectPatch(objectId, patch, meta) {
      return liveArt.applyObjectPatch(objectId, patch, meta);
    },
    pickAtNormalized,
    setSelectedObjectId(id: string | null) {
      selectedObjectId = id;
    },
    getQualityMetrics(): QualityRuntimeMetrics {
      const a = audio.getTelemetry();
      return {
        rendererBackend: rt.backend,
        degraded: rt.degraded,
        activeBoneCount: rt.renderer ? lastPoseTel.activeBoneCount : 0,
        animatedBoneDelta: rt.renderer ? lastPoseTel.animatedBoneDelta : 0,
        footSlipMeters: rt.renderer ? lastPoseTel.footSlipMeters : null,
        surfaceTrailPoints: rt.renderer ? trails.pointCount() : paintedTrailPoints,
        cameraFov: camera.fov,
        vfxSpawnedCount: rt.renderer ? vfx.totalSpawned() : 0,
        audioCueCount: a.audioCueCount, audioUnlocked: a.audioUnlocked,
        audioContextState: a.audioContextState, audioPeakDelta: a.audioPeakDelta, audioOutputPeak: a.audioOutputPeak,
        audioMuted: a.muted,
        audioActiveCues: a.transientCount,
        audioWindLevel: a.windLevel,
        frameTimeP95Ms: frameTracker.p95(),
      };
    },
    dispose() {
      window.removeEventListener("resize", onResize);
      liveArt.dispose();
      sky.dispose();
      sandRipple?.dispose();
      beamMask.dispose();
      trails.dispose();
      vfx.dispose();
      cam3c.dispose();
      audio.dispose();
      releaseMeshes(scene);
      travelerMeshes.clear();
      stormMeshes.clear();
      rt.dispose();
    },
  };
}
