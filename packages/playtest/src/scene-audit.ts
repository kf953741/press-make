import {
  SceneAuditViewportReportSchema,
  normalizeSceneAuditViewportReport,
  type LookPresetId,
  type SceneAuditPolicy,
  type SceneAuditCameraContext,
  type SceneAuditViewportReport,
  type ViewportId,
  type WheelRotationEvidence,
} from "@pressmake/protocol";

/**
 * Returns a clean fallback V2 report when `window.__PRESSMAKE_SCENE_PROBE__` is absent
 * so legacy games and existing tests without a live probe remain 100% compatible.
 */
export function createEmptySceneAuditReport(viewportId?: ViewportId): SceneAuditViewportReport {
  return SceneAuditViewportReportSchema.parse({
    schemaVersion: 2,
    ...(viewportId ? { viewportId } : {}),
    probeDetected: false,
    shadowMapEnabled: false,
    activeShadowLightCount: 0,
    visibleShadowCasterCount: 0,
    visibleShadowReceiverCount: 0,
    unlitOpaqueWorldMeshRatio: 0,
    unlitOpaqueWorldTriangleRatio: 0,
    repeatedPrimitiveDressingInstances: 0,
    texturedWorldSurfaceCount: 0,
    defects: [],
  });
}

/**
 * Validates and normalizes the raw JSON object returned by `IN_PAGE_RUN_SCENE_AUDIT_FN`,
 * recomputing deterministic V2 defects against the trusted `lookPreset`.
 */
export function parseSceneAuditViewportReport(
  raw: unknown,
  viewportId?: ViewportId,
  lookPreset?: LookPresetId,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
): SceneAuditViewportReport | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const parsed = SceneAuditViewportReportSchema.safeParse({
    schemaVersion: 2,
    ...(viewportId ? { viewportId } : record.viewportId ? { viewportId: record.viewportId } : {}),
    probeDetected: Boolean(record.probeDetected),
    shadowMapEnabled: Boolean(record.shadowMapEnabled),
    activeShadowLightCount: typeof record.activeShadowLightCount === "number" ? Math.max(0, Math.round(record.activeShadowLightCount)) : 0,
    visibleShadowCasterCount: typeof record.visibleShadowCasterCount === "number" ? Math.max(0, Math.round(record.visibleShadowCasterCount)) : 0,
    visibleShadowReceiverCount: typeof record.visibleShadowReceiverCount === "number" ? Math.max(0, Math.round(record.visibleShadowReceiverCount)) : 0,
    ...(typeof record.shadowReceiverDeltaRatio === "number" && Number.isFinite(record.shadowReceiverDeltaRatio)
      ? { shadowReceiverDeltaRatio: Math.max(0, Math.min(1, record.shadowReceiverDeltaRatio)) }
      : {}),
    unlitOpaqueWorldMeshRatio:
      typeof record.unlitOpaqueWorldMeshRatio === "number" && Number.isFinite(record.unlitOpaqueWorldMeshRatio)
        ? Math.max(0, Math.min(1, record.unlitOpaqueWorldMeshRatio))
        : 0,
    unlitOpaqueWorldTriangleRatio:
      typeof record.unlitOpaqueWorldTriangleRatio === "number" && Number.isFinite(record.unlitOpaqueWorldTriangleRatio)
        ? Math.max(0, Math.min(1, record.unlitOpaqueWorldTriangleRatio))
        : 0,
    repeatedPrimitiveDressingInstances:
      typeof record.repeatedPrimitiveDressingInstances === "number" && Number.isFinite(record.repeatedPrimitiveDressingInstances)
        ? Math.max(0, Math.round(record.repeatedPrimitiveDressingInstances))
        : 0,
    ...(typeof record.verifiedTrackStructureInstances === "number" && Number.isFinite(record.verifiedTrackStructureInstances)
      ? { verifiedTrackStructureInstances: Math.max(0, Math.round(record.verifiedTrackStructureInstances)) }
      : {}),
    texturedWorldSurfaceCount:
      typeof record.texturedWorldSurfaceCount === "number" && Number.isFinite(record.texturedWorldSurfaceCount)
        ? Math.max(0, Math.round(record.texturedWorldSurfaceCount))
        : 0,
    ...(typeof record.heroViewportWidthRatio === "number" && Number.isFinite(record.heroViewportWidthRatio)
      ? { heroViewportWidthRatio: Math.max(0, Math.min(1, record.heroViewportWidthRatio)) }
      : {}),
    ...(record.focalGeometry === "detailed" || record.focalGeometry === "plain-box" || record.focalGeometry === "missing"
      ? { focalGeometry: record.focalGeometry }
      : {}),
    ...(typeof record.foregroundBoxScreenCoverage === "number" && Number.isFinite(record.foregroundBoxScreenCoverage)
      ? { foregroundBoxScreenCoverage: Math.max(0, Math.min(1, record.foregroundBoxScreenCoverage)) }
      : {}),
    ...(typeof record.heroClipped === "boolean" ? { heroClipped: record.heroClipped } : {}),
    ...(typeof record.worldLuminanceSpreadP95P10 === "number" && Number.isFinite(record.worldLuminanceSpreadP95P10)
      ? { worldLuminanceSpreadP95P10: Math.max(0, Math.min(1, record.worldLuminanceSpreadP95P10)) }
      : {}),
    ...(typeof record.heroLuminanceSpreadP95P10 === "number" && Number.isFinite(record.heroLuminanceSpreadP95P10)
      ? { heroLuminanceSpreadP95P10: Math.max(0, Math.min(1, record.heroLuminanceSpreadP95P10)) }
      : {}),
    ...(typeof record.detectedCoastalKitInstances === "number" && Number.isFinite(record.detectedCoastalKitInstances)
      ? { detectedCoastalKitInstances: Math.max(0, Math.round(record.detectedCoastalKitInstances)) }
      : {}),
    ...(typeof record.visibleDriverDetected === "boolean"
      ? { visibleDriverDetected: record.visibleDriverDetected }
      : {}),
    ...(typeof record.rivalPrimitiveBlobCount === "number" && Number.isFinite(record.rivalPrimitiveBlobCount)
      ? { rivalPrimitiveBlobCount: Math.max(0, Math.round(record.rivalPrimitiveBlobCount)) }
      : {}),
    ...(typeof record.rivalGlbCount === "number" && Number.isFinite(record.rivalGlbCount)
      ? { rivalGlbCount: Math.max(0, Math.round(record.rivalGlbCount)) }
      : {}),
    ...(typeof record.heroInSafeArea === "boolean" ? { heroInSafeArea: record.heroInSafeArea } : {}),
    ...(typeof record.heroSafeAreaClipped === "boolean" ? { heroSafeAreaClipped: record.heroSafeAreaClipped } : {}),
    ...(typeof record.heroOcclusionRatio === "number" && Number.isFinite(record.heroOcclusionRatio)
      ? { heroOcclusionRatio: Math.max(0, Math.min(1, record.heroOcclusionRatio)) }
      : {}),
    ...(record.cameraStyle === "top-down-arena" || record.cameraStyle === "third-person"
      ? { cameraStyle: record.cameraStyle }
      : {}),
    ...(typeof record.cameraPitchDeg === "number" && record.cameraPitchDeg >= -90 && record.cameraPitchDeg <= 90
      ? { cameraPitchDeg: record.cameraPitchDeg }
      : {}),
    defects: [],
  });
  if (!parsed.success) return undefined;
  return normalizeSceneAuditViewportReport(parsed.data, lookPreset, policy, cameraContext);
}

/**
 * Self-contained browser script evaluated inside Playwright Chromium & Electron playtest runners.
 * Inspects `window.__PRESSMAKE_SCENE_PROBE__` directly on the live Three.js scene graph without
 * requiring a global `THREE` namespace, gracefully returning `{ probeDetected: false, ... }` when absent.
 */
export const IN_PAGE_RUN_SCENE_AUDIT_FN = String.raw`(() => {
  const empty = () => ({
    schemaVersion: 2,
    probeDetected: false,
    shadowMapEnabled: false,
    activeShadowLightCount: 0,
    visibleShadowCasterCount: 0,
    visibleShadowReceiverCount: 0,
    unlitOpaqueWorldMeshRatio: 0,
    unlitOpaqueWorldTriangleRatio: 0,
    repeatedPrimitiveDressingInstances: 0,
    texturedWorldSurfaceCount: 0,
    defects: [],
  });

  const round4 = (v) => Number(Math.max(0, Math.min(1, v)).toFixed(4));

  const resolveProbe = () => {
    const win = typeof window !== "undefined" ? window : undefined;
    const raw = (win && win.__PRESSMAKE_SCENE_PROBE__) || globalThis.__PRESSMAKE_SCENE_PROBE__;
    if (!raw) return null;
    if (typeof raw === "function") {
      try { const res = raw(); return res && res.scene ? res : null; } catch { return null; }
    }
    if (raw.scene) return raw;
    if (raw.active && raw.active.scene) return raw.active;
    return null;
  };

  const entry = resolveProbe();
  if (!entry || !entry.scene) return empty();

  const scene = entry.scene;
  const renderer = entry.renderer || null;
  const gl = window.__pmGetGameplayAuditContext?.(entry);
  if (!gl) return empty();
  // Three records the draw list for each scene. A scene that never rendered on this
  // renderer cannot supply evidence for the marked gameplay frame.
  const renderList = renderer?.renderLists?.get(scene, 0);
  if (renderList && !(renderList.opaque.length || renderList.transmissive.length || renderList.transparent.length)) return empty();
  const camera = entry.camera || null;
  const roleTags = entry.roleTags || null;

  const isVisible = (obj) => {
    const scale = obj.scale;
    return obj.visible !== false && (!scale || [scale.x, scale.y, scale.z].every(n => Math.abs(n) >= 1e-6));
  };
  const isAncestryVisible = (obj) => {
    let cur = obj;
    while (cur) {
      if (!isVisible(cur)) return false;
      if (cur === scene) return true;
      cur = cur.parent;
    }
    return false;
  };

  const getOwnRoleTag = (obj) => {
    if (!obj || typeof obj !== "object") return "";
    let tag = undefined;
    try {
      if (roleTags && typeof roleTags.get === "function") tag = roleTags.get(obj);
    } catch {}
    if (!tag && obj.userData) tag = obj.userData.pressmakeRole || obj.userData.role;
    return typeof tag === "string" && tag.trim() ? tag.trim().toLowerCase() : "";
  };
  const getRoleTag = (obj) => {
    let cur = obj;
    while (cur) {
      const tag = getOwnRoleTag(cur);
      if (tag) return tag;
      cur = cur.parent;
    }
    return "";
  };

  const getMaxWorldScale = (obj) => {
    const e = obj.matrixWorld && obj.matrixWorld.elements;
    if (e && e.length === 16) {
      const sx = Math.hypot(e[0], e[1], e[2]);
      const sy = Math.hypot(e[4], e[5], e[6]);
      const sz = Math.hypot(e[8], e[9], e[10]);
      const m = Math.max(sx, sy, sz);
      if (Number.isFinite(m) && m > 0) return m;
    }
    let sx = 1, sy = 1, sz = 1;
    let cur = obj;
    while (cur) {
      if (cur.scale) {
        sx *= Math.abs(cur.scale.x ?? 1);
        sy *= Math.abs(cur.scale.y ?? 1);
        sz *= Math.abs(cur.scale.z ?? 1);
      }
      cur = cur.parent;
    }
    return Math.max(sx, sy, sz, 1e-6);
  };

  const getLocalBox = (geom) => {
    if (!geom) return null;
    if (!geom.boundingBox && typeof geom.computeBoundingBox === "function") {
      try { geom.computeBoundingBox(); } catch {}
    }
    if (geom.boundingBox && geom.boundingBox.min && geom.boundingBox.max) {
      const b = geom.boundingBox;
      if (
        Number.isFinite(b.min.x) && Number.isFinite(b.max.x) &&
        Number.isFinite(b.min.y) && Number.isFinite(b.max.y) &&
        Number.isFinite(b.min.z) && Number.isFinite(b.max.z)
      ) {
        return {
          minX: b.min.x, minY: b.min.y, minZ: b.min.z,
          maxX: b.max.x, maxY: b.max.y, maxZ: b.max.z,
        };
      }
    }
    const pos = geom.attributes && geom.attributes.position;
    const arr = pos && pos.array;
    if (arr && arr.length >= 3) {
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const itemSize = pos.itemSize || 3;
      const count = Math.min(pos.count || Math.floor(arr.length / itemSize), Math.floor(arr.length / itemSize));
      const step = Math.max(1, Math.floor(count / 256));
      for (let i = 0; i < count; i += step) {
        const base = i * itemSize;
        const x = arr[base], y = arr[base + 1], z = arr[base + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      if (Number.isFinite(minX)) return { minX, minY, minZ, maxX, maxY, maxZ };
    }
    const p = geom.parameters;
    if (p) {
      if (typeof p.radius === "number" && Number.isFinite(p.radius)) {
        const r = Math.abs(p.radius);
        const h = typeof p.height === "number" && Number.isFinite(p.height) ? Math.abs(p.height) * 0.5 : r;
        return { minX: -r, minY: -h, minZ: -r, maxX: r, maxY: h, maxZ: r };
      }
      if (typeof p.width === "number" || typeof p.height === "number" || typeof p.depth === "number") {
        const hx = Math.abs(p.width ?? 1) * 0.5;
        const hy = Math.abs(p.height ?? 1) * 0.5;
        const hz = Math.abs(p.depth ?? 1) * 0.5;
        return { minX: -hx, minY: -hy, minZ: -hz, maxX: hx, maxY: hy, maxZ: hz };
      }
    }
    return null;
  };

  const getWorldRadius = (obj, localBox) => {
    const geom = obj.geometry;
    const scale = getMaxWorldScale(obj);
    if (geom && geom.parameters && typeof geom.parameters.radius === "number" && Number.isFinite(geom.parameters.radius)) {
      return Math.abs(geom.parameters.radius) * scale;
    }
    if (localBox) {
      const dx = localBox.maxX - localBox.minX;
      const dy = localBox.maxY - localBox.minY;
      const dz = localBox.maxZ - localBox.minZ;
      return 0.5 * Math.hypot(dx, dy, dz) * scale;
    }
    if (geom) {
      if (!geom.boundingSphere && typeof geom.computeBoundingSphere === "function") {
        try { geom.computeBoundingSphere(); } catch {}
      }
      if (geom.boundingSphere && Number.isFinite(geom.boundingSphere.radius)) {
        return Math.abs(geom.boundingSphere.radius) * scale;
      }
    }
    return 0;
  };

  const isBasicMaterial = (m) => Boolean(m && (m.isMeshBasicMaterial === true || m.type === "MeshBasicMaterial"));
  const isNonShadowMaterial = (m) =>
    Boolean(
      !m ||
      m.isMeshBasicMaterial === true ||
      m.type === "MeshBasicMaterial" ||
      m.isMeshDepthMaterial === true ||
      m.type === "MeshDepthMaterial" ||
      m.isMeshNormalMaterial === true ||
      m.type === "MeshNormalMaterial"
    );
  const isTransparentMaterial = (m) =>
    Boolean(
      m && (
        m.transparent === true ||
        (typeof m.opacity === "number" && m.opacity < 0.95) ||
        m.depthWrite === false ||
        m.blending === 2
      )
    );
  const isTextureLike = (val) =>
    Boolean(val && typeof val === "object" && (val.isTexture === true || ("image" in val && Boolean(val.image))));
  const hasActiveTexture = (m) => {
    if (!m || typeof m !== "object") return false;
    if (
      isTextureLike(m.map) ||
      isTextureLike(m.normalMap) ||
      isTextureLike(m.roughnessMap) ||
      isTextureLike(m.metalnessMap) ||
      isTextureLike(m.bumpMap) ||
      isTextureLike(m.aoMap) ||
      isTextureLike(m.emissiveMap)
    ) {
      return true;
    }
    const uniforms = m.uniforms || (m.userData && m.userData.shaderUniforms);
    if (uniforms && typeof uniforms === "object") {
      for (const key of Object.keys(uniforms)) {
        const u = uniforms[key];
        if (isTextureLike(u) || (u && typeof u === "object" && isTextureLike(u.value))) return true;
      }
    }
    return false;
  };

  const KNOWN_PRIMITIVE_RE = /^(Icosahedron|Sphere|Octahedron|Dodecahedron|Tetrahedron|Cone|Box|Polyhedron|Cylinder)(?:Buffer)?Geometry$/i;
  const SKY_ROLE_SET = new Set(["sky", "skydome", "skybox", "cloud", "clouds", "backdrop", "backdrop-sky"]);
  const VFX_ROLE_SET = new Set(["hud", "ui", "overlay", "vfx", "effect", "contact-shadow", "particle", "smoke", "flame", "spark", "trail", "decal", "beam", "sprite", "onomatopoeia", "comic-popup"]);
  const isVfx = (obj) =>
    VFX_ROLE_SET.has(getRoleTag(obj)) ||
    /\b(?:hud|ui|vfx|particle|smoke|spark|flame|beam|haze|glow|aura|trail|skid|plume|graffiti|onomatopoeia|comic[_-]?popup)\b/i.test(obj.name || "");
  const isOutline = (obj) =>
    Boolean(obj.userData && (obj.userData.pressmakeOutline === true || obj.userData.__pressmakeOutline === true || obj.userData.isOutline === true)) ||
    getRoleTag(obj) === "outline" ||
    /outline|ink[_-]?shell|silhouette[_-]?hull/i.test(obj.name || "");
  const LAMP_ROLE_SET = new Set(["lamp", "emissive", "headlight", "taillight", "beacon", "sign-bulb", "emissive-lamp"]);
  const COASTAL_KIT_NAME_RE = /(?:Mediterranean_Villa|Cliff_Voussoir_Arch|Coastal_Gantry_Arch|Pine_Cluster_A|Cypress_Tall_B|coastal[_-]?kit)/i;
  const COASTAL_KIT_MAT_RE = /(?:mat_bougainvillea|mat_coastal_banner|mat_terracotta_roof|mat_foliage_cypress|mat_foliage_pine|mat_shutter_blue)/i;
  const DRIVER_NODE_NAME_RE = /(?:driver|pilot|rider|racer)/i;
  const VEHICLE_HERO_RE = /(?:kart|car|coupe|vehicle|buggy|racer|chassis|wheel|tire|cockpit|seat|skiff|boat|ship|bike|moto|hovercraft|PressMakeHeroRoot)/i;
  const RIVAL_ID_RE = /^(?:rival|opponent)/i;
  const RIVAL_EXCLUDE_RE = /(?:wheel|tire|rim|vfx|particle|smoke|spark|flame|trail|lod[_-]?(?:far|distant|2|3)|distant[_-]?lod)/i;
  const isMeshNode = (node) =>
    Boolean(
      node &&
      (node.isMesh === true ||
        node.isInstancedMesh === true ||
        node.isSkinnedMesh === true ||
        /^(Mesh|InstancedMesh|SkinnedMesh)$/i.test(node.type || "")),
    );
  const projectBox = (mw, localBox) => {
    if (!camera || !localBox) return undefined;
    const proj = camera.projectionMatrix && camera.projectionMatrix.elements;
    const inv = camera.matrixWorldInverse && camera.matrixWorldInverse.elements;
    if (!proj || proj.length !== 16 || !inv || inv.length !== 16 || !mw || mw.length !== 16) return undefined;
    // getLocalBox normalizes Three.Box3, raw vertices, and primitives to flat extents.
    const bx = [localBox.minX, localBox.maxX];
    const by = [localBox.minY, localBox.maxY];
    const bz = [localBox.minZ, localBox.maxZ];
    let minNdcX = Infinity, maxNdcX = -Infinity;
    let minNdcY = Infinity, maxNdcY = -Infinity;
    let anyFront = false;
    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        for (let iz = 0; iz < 2; iz++) {
          const lx = bx[ix], ly = by[iy], lz = bz[iz];
          const wx = mw[0] * lx + mw[4] * ly + mw[8] * lz + mw[12];
          const wy = mw[1] * lx + mw[5] * ly + mw[9] * lz + mw[13];
          const wz = mw[2] * lx + mw[6] * ly + mw[10] * lz + mw[14];
          const vx = inv[0] * wx + inv[4] * wy + inv[8] * wz + inv[12];
          const vy = inv[1] * wx + inv[5] * wy + inv[9] * wz + inv[13];
          const vz = inv[2] * wx + inv[6] * wy + inv[10] * wz + inv[14];
          const cx = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
          const cy = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
          const cz = proj[2] * vx + proj[6] * vy + proj[10] * vz + proj[14];
          const cw = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
          if (cw > 1e-4) {
            const nz = cz / cw;
            if (nz >= -1.05 && nz <= 1.05) anyFront = true;
            const nx = cx / cw;
            const ny = cy / cw;
            if (nx < minNdcX) minNdcX = nx;
            if (nx > maxNdcX) maxNdcX = nx;
            if (ny < minNdcY) minNdcY = ny;
            if (ny > maxNdcY) maxNdcY = ny;
          }
        }
      }
    }
    if (!anyFront || maxNdcX < -1.05 || minNdcX > 1.05 || maxNdcY < -1.05 || minNdcY > 1.05) return null;
    return [minNdcX, minNdcY, maxNdcX, maxNdcY];
  };
  const isMatrixBoxInCameraFrustum = (mw, localBox) => projectBox(mw, localBox) !== null;
  const isObjectInCameraFrustum = (obj, localBox) =>
    isMatrixBoxInCameraFrustum(obj && obj.matrixWorld && obj.matrixWorld.elements, localBox);
  const combinedInstanceMatrix = new Array(16);
  const countVisibleInstancesInCameraFrustum = (obj, localBox, isInstanced, instances, onProjection) => {
    const mw = obj.matrixWorld && obj.matrixWorld.elements;
    const projects = matrix => {
      const rect = projectBox(matrix, localBox);
      if (rect && onProjection) onProjection(rect);
      return rect !== null;
    };
    if (!isInstanced) return projects(mw) ? 1 : 0;
    const im = obj.instanceMatrix && obj.instanceMatrix.array;
    if (!im || typeof im.length !== "number" || im.length < 16 || !mw || mw.length !== 16) {
      return projects(mw) ? instances : 0;
    }
    const maxCount = Math.min(instances, Math.floor(im.length / 16));
    let visible = 0;
    for (let idx = 0; idx < maxCount; idx++) {
      const off = idx * 16;
      for (let col = 0; col < 4; col++) {
        const b0 = im[off + col * 4];
        const b1 = im[off + col * 4 + 1];
        const b2 = im[off + col * 4 + 2];
        const b3 = im[off + col * 4 + 3];
        combinedInstanceMatrix[col * 4] = mw[0] * b0 + mw[4] * b1 + mw[8] * b2 + mw[12] * b3;
        combinedInstanceMatrix[col * 4 + 1] = mw[1] * b0 + mw[5] * b1 + mw[9] * b2 + mw[13] * b3;
        combinedInstanceMatrix[col * 4 + 2] = mw[2] * b0 + mw[6] * b1 + mw[10] * b2 + mw[14] * b3;
        combinedInstanceMatrix[col * 4 + 3] = mw[3] * b0 + mw[7] * b1 + mw[11] * b2 + mw[15] * b3;
      }
      if (projects(combinedInstanceMatrix)) visible += 1;
    }
    return visible;
  };
  const hasCoastalKitAncestry = (obj, mats) => {
    if (Array.isArray(mats) && mats.some((m) => m && typeof m.name === "string" && COASTAL_KIT_MAT_RE.test(m.name))) {
      return true;
    }
    let cur = obj;
    while (cur) {
      if (typeof cur.name === "string" && COASTAL_KIT_NAME_RE.test(cur.name)) return true;
      if (
        cur.userData &&
        ((typeof cur.userData.pressmakeKit === "string" && /coastal[_-]?kit/i.test(cur.userData.pressmakeKit)) ||
          (typeof cur.userData.pressmakeAssetId === "string" && /coastal[_-]?kit/i.test(cur.userData.pressmakeAssetId)))
      ) {
        return true;
      }
      if (cur === scene) break;
      cur = cur.parent;
    }
    return false;
  };
  const hasNonEmptyVisibleGeometry = (node) => {
    if (!node || !isVisible(node) || isVfx(node) || isOutline(node)) return false;
    if (isMeshNode(node) && node.geometry) {
      const isInst = node.isInstancedMesh === true || node.type === "InstancedMesh";
      const instCount = isInst ? (typeof node.count === "number" ? Math.max(0, Math.floor(node.count)) : 0) : 1;
      if (instCount > 0) {
        const pos = node.geometry.attributes && node.geometry.attributes.position;
        const vCount = pos && typeof pos.count === "number" ? pos.count : 0;
        if (vCount > 0 || getLocalBox(node.geometry) !== null) return true;
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (hasNonEmptyVisibleGeometry(child)) return true;
      }
    }
    return false;
  };

  const heroObject = (() => {
    try {
      if (typeof entry.getHeroObject === "function") return entry.getHeroObject() || null;
      return entry.heroObject || null;
    } catch {
      return null;
    }
  })();

  const heroNodes = new WeakSet();
  const collectSubtree = (node, targetSet) => {
    if (!node || typeof node !== "object") return;
    targetSet.add(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) collectSubtree(child, targetSet);
    }
  };
  if (heroObject) collectSubtree(heroObject, heroNodes);

  const normalizeAspectKey = (localBox) => {
    if (!localBox) return "10x10x10";
    const dims = [
      Math.abs(localBox.maxX - localBox.minX),
      Math.abs(localBox.maxY - localBox.minY),
      Math.abs(localBox.maxZ - localBox.minZ),
    ].sort((a, b) => b - a);
    const maxD = dims[0] || 1;
    if (maxD <= 1e-6) return "10x10x10";
    return dims.map((d) => Math.round((d / maxD) * 10)).join("x");
  };

  const getUniqueSpatialVertices = (pos, localBox) => {
    const arr = pos?.array;
    const getPosition = typeof pos?.getX === "function"
      ? (i) => [pos.getX(i), pos.getY(i), pos.getZ(i)]
      : arr ? (i) => [arr[i * (pos.itemSize || 3)], arr[i * (pos.itemSize || 3) + 1], arr[i * (pos.itemSize || 3) + 2]]
        : null;
    const count = pos?.count ?? 0;
    if (!getPosition || count <= 0 || count > 1024) return null;
    const extent = localBox
      ? Math.max(
          Math.abs(localBox.maxX - localBox.minX),
          Math.abs(localBox.maxY - localBox.minY),
          Math.abs(localBox.maxZ - localBox.minZ),
          1e-4,
        )
      : 1;
    const scale = 1000 / extent;
    const seen = new Map();
    for (let i = 0; i < count; i++) {
      const [x, y, z] = getPosition(i);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
      seen.set(Math.round(x * scale) + "," + Math.round(y * scale) + "," + Math.round(z * scale), [x, y, z]);
    }
    return [...seen.values()];
  };

  const boxAxes = (b) => [[b.minX, b.maxX], [b.minY, b.maxY], [b.minZ, b.maxZ]];
  const hasBoxHull = (points, box) => {
    if (!points || points.length < 8 || !box) return false;
    const axes = boxAxes(box);
    if (axes.some(([min, max]) => max - min <= 1e-6)) return false;
    const corners = new Set();
    for (const p of points) {
      const sides = axes.map(([min, max], i) => {
        const tol = (max - min) * 0.005;
        return Math.abs(p[i] - min) <= tol ? 0 : Math.abs(p[i] - max) <= tol ? 1 : -1;
      });
      if (sides.every(side => side < 0)) return false;
      if (sides.every(side => side >= 0)) corners.add(sides.join(""));
    }
    return corners.size === 8;
  };

  const hasBoxTopology = (geom, vCount, triCount, localBox) => {
    if (triCount !== 12) return false;
    const vertices = getUniqueSpatialVertices(geom?.attributes?.position, localBox);
    if (vertices) return vertices.length === 8 && hasBoxHull(vertices, localBox);
    return vCount === 8 || vCount === 24 || vCount === 36;
  };

  const canonicalPolyVertCount = (vCount, triCount, uniqueVerts) => {
    if (uniqueVerts > 0) {
      if ((uniqueVerts === 12 && triCount === 20) || (uniqueVerts === 42 && triCount === 80) ||
          (uniqueVerts === 162 && triCount === 320) || (uniqueVerts === 6 && triCount === 8) ||
          (uniqueVerts === 4 && triCount === 4) || (uniqueVerts === 20 && triCount === 36)) {
        return uniqueVerts;
      }
    }
    if ((vCount === 12 || vCount === 60) && triCount === 20) return 12;
    if ((vCount === 42 || vCount === 240) && triCount === 80) return 42;
    if ((vCount === 162 || vCount === 960) && triCount === 320) return 162;
    if ((vCount === 6 || vCount === 24) && triCount > 0 && triCount <= 8) return 6;
    if ((vCount === 18 || vCount === 96) && triCount === 32) return 18;
    if ((vCount === 4 || vCount === 12) && triCount > 0 && triCount <= 4) return 4;
    if ((vCount === 20 || vCount === 108) && triCount === 36) return 20;
    return 0;
  };

  const isSphericalShellGeometry = (points, box) => {
    if (!box || !points || points.length < 4 || points.length > 260) return false;
    const axes = boxAxes(box);
    const fitsRadius = (center, radius) => radius > 1e-5 && points.every(([x, y, z]) =>
      Math.abs(Math.hypot(x - center[0], y - center[1], z - center[2]) - radius) <= radius * 0.015);
    const boxCenter = axes.map(([min, max]) => (min + max) * 0.5);
    const boxCenterRadius = Math.hypot(...points[0].map((value, i) => value - boxCenter[i]));
    if (fitsRadius(boxCenter, boxCenterRadius)) return true;
    // The polar axis supplies antipodal vertices even when an odd sector count
    // makes the sampled bounds asymmetric in the other axes.
    return axes.some(([min, max], i) => {
      const size = max - min;
      if (size <= 1e-5) return false;
      const a = points.find(p => p[i] === min);
      const b = points.find(p => p[i] === max);
      if (!a || !b || a.some((value, j) => i !== j && Math.abs(value - b[j]) > size * 0.002)) return false;
      const center = a.map((value, j) => (value + b[j]) * 0.5);
      return fitsRadius(center, size * 0.5);
    });
  };

  const hasCircularFrustumHull = (points, box) => {
    if (!box || !points || points.length < 4 || points.length > 260) return false;
    return boxAxes(box).some(([min, max], axis) => {
      const height = max - min;
      if (height <= 1e-5) return false;
      const rings = new Map();
      const u = (axis + 1) % 3;
      const v = (axis + 2) % 3;
      for (const p of points) {
        const level = Math.round((p[axis] - min) / height * 1000);
        if (!rings.has(level)) rings.set(level, []);
        rings.get(level).push(p);
      }
      if (rings.size < 2 || rings.size > 17 || !rings.has(0) || !rings.has(1000)) return false;
      const largestRing = [...rings.values()].reduce((a, b) => a.length >= b.length ? a : b);
      if (largestRing.length < 3) return false;
      const cu = largestRing.reduce((sum, p) => sum + p[u], 0) / largestRing.length;
      const cv = largestRing.reduce((sum, p) => sum + p[v], 0) / largestRing.length;
      const radius = (p) => Math.hypot(p[u] - cu, p[v] - cv);
      const first = Math.max(...rings.get(0).map(radius));
      const last = Math.max(...rings.get(1000).map(radius));
      const tolerance = Math.max(first, last) * 0.005;
      if (tolerance <= 1e-6) return false;
      for (const [level, ring] of rings) {
        const expected = first + (last - first) * level / 1000;
        const edgeCount = ring.filter(p => Math.abs(radius(p) - expected) <= tolerance).length;
        // A cap may add one vertex at the center, and a cone may end in a tip.
        if (expected <= tolerance ? edgeCount !== ring.length : edgeCount < 3 || ring.length - edgeCount > 1 ||
          ring.some(p => Math.abs(radius(p) - expected) > tolerance && (radius(p) > tolerance || (level !== 0 && level !== 1000)))) return false;
      }
      return true;
    });
  };

  const primitiveFingerprintCache = new WeakMap();
  const classifyPrimitiveFingerprint = (geom, vCount, triCount, localBox, hasTex, specialPresentation) => {
    let cached = primitiveFingerprintCache.get(geom);
    if (!cached) {
      const aspect = normalizeAspectKey(localBox);
      const rawType = typeof geom.type === "string" ? geom.type : "";
      const pos = geom.attributes?.position;
      const points = triCount <= 320 ? getUniqueSpatialVertices(pos, localBox) : null;
      const uniqueVerts = points?.length ?? -1;
      const isBox = hasBoxHull(points, localBox);
      const isFrustum = !isBox && hasCircularFrustumHull(points, localBox);
      const isSphere = !isBox && !isFrustum && isSphericalShellGeometry(points, localBox);
      let strictFp = null;
      if (/^Box(?:Buffer)?Geometry$/i.test(rawType) || isBox ||
          (!points && triCount === 12 && [8, 24, 36].includes(vCount))) {
        strictFp = "box:" + aspect;
      } else {
        const polyVerts = canonicalPolyVertCount(vCount, triCount, uniqueVerts);
        if (polyVerts > 0) {
          strictFp = "lowpoly:" + polyVerts + ":" + triCount + ":" + aspect;
        } else if (/^(?:Cone|Cylinder)(?:Buffer)?Geometry$/i.test(rawType) || isFrustum) {
          strictFp = "frustum:" + (uniqueVerts > 0 ? uniqueVerts : triCount) + ":" + triCount + ":" + aspect;
        } else if (/^Sphere(?:Buffer)?Geometry$/i.test(rawType) || isSphere) {
          strictFp = "sphere:" + (uniqueVerts > 0 ? uniqueVerts : triCount) + ":" + triCount + ":" + aspect;
        } else if (KNOWN_PRIMITIVE_RE.test(rawType)) {
          const topoCount = uniqueVerts > 0 ? uniqueVerts : triCount;
          strictFp = "primitive:" + rawType.replace(/BufferGeometry$/i, "Geometry") + ":" + topoCount + ":" + triCount + ":" + aspect;
        }
      }
      const effVerts = uniqueVerts > 0 ? uniqueVerts : vCount;
      const untexturedLowPolyFp =
        !strictFp && effVerts >= 4 && effVerts <= 96 && triCount > 0 && triCount <= 128
          ? "buf-lowpoly:" + effVerts + ":" + triCount + ":" + aspect
          : null;
      cached = { strictFp, untexturedLowPolyFp, matchesPrimitiveHull: !points || isBox || isFrustum || isSphere };
      primitiveFingerprintCache.set(geom, cached);
    }
    // Effect meshes can retain their source geometry type after vertex sculpting.
    // A role or name alone never exempts a mesh that still has a primitive hull.
    if (specialPresentation) return cached.matchesPrimitiveHull ? cached.strictFp : null;
    return cached.strictFp ?? (!hasTex ? cached.untexturedLowPolyFp : null);
  };

  const recordStructureLocations = (group, obj, instances, localBox) => {
    const world = obj.matrixWorld?.elements;
    if (!world || world.length !== 16 || group.instances > 160) return;
    const offsets = obj.isInstancedMesh ? obj.instanceMatrix?.array : null;
    if (obj.isInstancedMesh && (!offsets || offsets.length < 16 * instances)) return;
    const center = [(localBox.minX + localBox.maxX) / 2, (localBox.minY + localBox.maxY) / 2, (localBox.minZ + localBox.maxZ) / 2];
    for (let i = 0; i < instances; i++) {
      let [x, y, z] = center;
      if (offsets) {
        const m = offsets.subarray ? offsets.subarray(16 * i, 16 * (i + 1)) : offsets.slice(16 * i, 16 * (i + 1));
        [x, y, z] = [
          m[0] * x + m[4] * y + m[8] * z + m[12],
          m[1] * x + m[5] * y + m[9] * z + m[13],
          m[2] * x + m[6] * y + m[10] * z + m[14],
        ];
      }
      const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
      const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
      if (Number.isFinite(wx) && Number.isFinite(wz)) {
        group.cells.add(Math.round(wx * 4) + "," + Math.round(wz * 4));
      }
    }
  };

  let activeShadowLightCount = 0;
  let visibleShadowCasterCount = 0;
  let visibleShadowReceiverCount = 0;
  let totalOpaqueWorldMeshes = 0;
  let unlitOpaqueWorldMeshes = 0;
  let totalOpaqueWorldTris = 0;
  let unlitOpaqueWorldTris = 0;
  let texturedWorldSurfaceCount = 0;
  let detectedCoastalKitInstances = 0;
  const primitiveCounts = new Map();
  const structuralPrimitiveCounts = new Map();
  const verifiedTrackStructureGroups = new Map();
  const litMaterials = new Set();

  const visit = (obj, ancestorVfx = false) => {
    if (!obj || typeof obj !== "object") return;
    if (!isVisible(obj)) return;
    const vfx = ancestorVfx || isVfx(obj);

    const isShadowLight =
      obj.isDirectionalLight === true ||
      obj.isSpotLight === true ||
      obj.isPointLight === true ||
      /^(Directional|Spot|Point)Light$/i.test(obj.type || "");
    if (!vfx && isShadowLight && obj.castShadow === true && (obj.intensity === undefined || obj.intensity > 0.01)) {
      activeShadowLightCount += 1;
    }

    const isMesh =
      obj.isMesh === true ||
      obj.isInstancedMesh === true ||
      obj.isSkinnedMesh === true ||
      /^(Mesh|InstancedMesh|SkinnedMesh)$/i.test(obj.type || "");

    if (isMesh && obj.geometry) {
      const isInstanced = obj.isInstancedMesh === true || obj.type === "InstancedMesh";
      const instances = isInstanced ? (typeof obj.count === "number" ? Math.max(0, Math.floor(obj.count)) : 0) : 1;
      if (instances > 0) {
        const geom = obj.geometry;
        const name = typeof obj.name === "string" ? obj.name : "";
        const role = getRoleTag(obj);
        const mats = (Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : []).filter(Boolean);
        const localBox = getLocalBox(geom);
        const worldRadius = getWorldRadius(obj, localBox);

        for (const mat of mats) if (!vfx && !isNonShadowMaterial(mat)) litMaterials.add(mat);
        const outline = isOutline(obj) || (mats.length > 0 && mats.every((m) => m.name === "PressMakeSmoothOutline"));
        if (!vfx && !outline && hasCoastalKitAncestry(obj, mats)) {
          detectedCoastalKitInstances += countVisibleInstancesInCameraFrustum(obj, localBox, isInstanced, instances);
        }

        const isSkyOrCloud =
          SKY_ROLE_SET.has(role) ||
          /sky(?:dome|box|sphere|cloud)?|cel[_-]?sky|\bcloud(?:s|bank|puff)?\b/i.test(name) ||
          (geom.parameters && typeof geom.parameters.radius === "number" && geom.parameters.radius > 200) ||
          (worldRadius > 200 && mats.some((m) => m.side === 1 || m.depthWrite === false));

        const transparent = mats.length > 0 && mats.every(isTransparentMaterial);

        const isPureBackSide = mats.length > 0 && mats.every((m) => m.side === 1);

        const isSmallEmissiveLamp =
          LAMP_ROLE_SET.has(role) ||
          (worldRadius > 0 && worldRadius <= 1.5 && /(?:headlight|taillight|brake[_-]?light|street[_-]?lamp|lamp|bulb|led|beacon|signal|neon[_-]?tube|emissive)/i.test(name));

        const posAttr = geom.attributes?.position;
        const vCount = posAttr && typeof posAttr.count === "number" ? posAttr.count : 0;
        const iCount = geom.index && typeof geom.index.count === "number" ? geom.index.count : 0;
        const baseTris = iCount > 0 ? Math.floor(iCount / 3) : Math.floor(vCount / 3);
        const specialPresentation = vfx || outline || isSkyOrCloud;
        if (!specialPresentation && !transparent) {
          if (obj.castShadow === true && !isPureBackSide) {
            visibleShadowCasterCount += 1;
          }
          if (obj.receiveShadow === true && !isPureBackSide && mats.some((m) => !isNonShadowMaterial(m))) {
            visibleShadowReceiverCount += 1;
          }

          if (!isPureBackSide && !isSmallEmissiveLamp && mats.length > 0) {
            const basicCount = mats.filter(isBasicMaterial).length;
            const isUnlit = basicCount > mats.length * 0.5;
            totalOpaqueWorldMeshes += 1;
            if (isUnlit) unlitOpaqueWorldMeshes += 1;
            if (baseTris > 0) {
              const totalMeshTris = baseTris * instances;
              totalOpaqueWorldTris += totalMeshTris;
              if (isUnlit) unlitOpaqueWorldTris += totalMeshTris;
            }
            if (!isUnlit && mats.some(hasActiveTexture)) {
              texturedWorldSurfaceCount += 1;
            }
          }

        }

        // Presentation names and inherited role tags cannot exempt opaque, front-facing primitive topology.
        if (!heroNodes.has(obj) && !transparent && !isPureBackSide && vCount > 0) {
          const fp = classifyPrimitiveFingerprint(geom, vCount, baseTris, localBox, mats.some(hasActiveTexture), specialPresentation);
          if (fp) {
            const lengths = localBox ? boxAxes(localBox).map(([min, max]) => max - min) : [1, 1, 1];
            const slenderness = Math.min(...lengths) / Math.max(...lengths, 1e-6);
            const fullyTexturedAndLit = mats.length > 0 && mats.every(m => !isNonShadowMaterial(m) && hasActiveTexture(m));
            if (localBox && slenderness <= 0.35 && fullyTexturedAndLit) {
              const group = verifiedTrackStructureGroups.get(fp) || { instances: 0, drawCalls: 0, cells: new Set() };
              group.instances += instances;
              group.drawCalls += Math.max(1, mats.length);
              recordStructureLocations(group, obj, instances, localBox);
              verifiedTrackStructureGroups.set(fp, group);
            } else {
              const counts = slenderness <= 0.67 ? structuralPrimitiveCounts : primitiveCounts;
              counts.set(fp, (counts.get(fp) || 0) + instances);
            }
          }
        }
      }
    }

    if (Array.isArray(obj.children)) {
      for (const child of obj.children) visit(child, vfx);
    }
  };

  if (typeof scene.updateMatrixWorld === "function") {
    try { scene.updateMatrixWorld(true); } catch {}
  }
  visit(scene);

  let focalGeometry;
  let foregroundBoxScreenCoverage;
  if (entry.auditOriginalGeometry && renderList && camera) {
    // Inspect the completed gameplay draw lists. Author role tags and snapshot telemetry
    // do not establish the visible focal geometry or the amount of plain world boxes.
    const gridSize = 48;
    const boxCells = new Uint8Array(gridSize * gridSize);
    const materialDetail = new WeakMap();
    const hasDrawnSurfaceDetail = material => {
      if (materialDetail.has(material)) return materialDetail.get(material);
      const uniforms = renderer.properties?.get(material)?.currentProgram?.getUniforms()?.map;
      const textured = ["map", "normalMap", "roughnessMap", "metalnessMap", "bumpMap", "aoMap", "emissiveMap"]
        .some(key => {
          const image = material[key]?.image;
          return uniforms?.[key] && image && image.width > 1 && image.height > 1;
        });
      // The procedural facade has surface detail in its linked shader, even with no image maps.
      const facade = uniforms?.uCellSize && uniforms?.uMullionTint && uniforms?.uLitThreshold;
      const detailed = Boolean(textured || facade);
      materialDetail.set(material, detailed);
      return detailed;
    };
    let focalDetailArea = 0;
    let focalBoxArea = 0;
    let drawnOpaqueMeshes = 0, drawnOpaqueTris = 0, drawnUnlitMeshes = 0, drawnUnlitTris = 0;
    for (const item of [...renderList.opaque, ...renderList.transmissive, ...renderList.transparent]) {
      const { object: obj, geometry: geom, material: mat } = item;
      if (!geom || !mat || mat.visible === false || mat.opacity <= 0.05 || item.group?.count === 0) continue;
      const vCount = geom.attributes?.position?.count ?? 0;
      const indexCount = geom.index?.count ?? 0;
      const tris = Math.floor(Math.min(item.group?.count ?? Infinity, geom.drawRange?.count ?? Infinity, indexCount || vCount) / 3);
      if (tris <= 0) continue;
      const opaque = !isTransparentMaterial(mat) && mat.side !== 1;
      const focal = heroNodes.has(obj);
      if (!opaque && !focal) continue;
      const plainBox = !hasDrawnSurfaceDetail(mat) &&
        (/^Box(?:Buffer)?Geometry$/i.test(geom.type || "") || hasBoxTopology(geom, vCount, tris, getLocalBox(geom)));
      const instances = obj.isInstancedMesh ? obj.count : 1;
      const projected = (plainBox || focal) ? rect => {
        const left = Math.max(-1, rect[0]), bottom = Math.max(-1, rect[1]);
        const right = Math.min(1, rect[2]), top = Math.min(1, rect[3]);
        if (left >= right || bottom >= top) return;
        const area = (right - left) * (top - bottom) * 0.25;
        if (focal) {
          if (plainBox) focalBoxArea = Math.max(focalBoxArea, area);
          else focalDetailArea = Math.max(focalDetailArea, area);
        } else if (plainBox) {
          const cell = coord => (coord + 1) * 0.5 * gridSize - 0.5;
          const x0 = Math.ceil(cell(left)), x1 = Math.floor(cell(right));
          const y0 = Math.ceil(cell(bottom)), y1 = Math.floor(cell(top));
          for (let y = y0; y <= y1; y++) boxCells.fill(1, y * gridSize + x0, y * gridSize + x1 + 1);
        }
      } : undefined;
      const visibleCount = countVisibleInstancesInCameraFrustum(obj, getLocalBox(geom), obj.isInstancedMesh, instances, projected);
      if (opaque) {
        drawnOpaqueMeshes += visibleCount;
        drawnOpaqueTris += tris * visibleCount;
        if (isBasicMaterial(mat)) {
          drawnUnlitMeshes += visibleCount;
          drawnUnlitTris += tris * visibleCount;
        }
      }
    }
    focalGeometry = focalDetailArea > 0 && focalDetailArea >= focalBoxArea * 0.12 ? "detailed"
      : focalBoxArea > 0 ? "plain-box" : "missing";
    foregroundBoxScreenCoverage = round4(boxCells.reduce((total, covered) => total + covered, 0) / boxCells.length);
    if (drawnOpaqueMeshes > 0) {
      totalOpaqueWorldMeshes = drawnOpaqueMeshes;
      unlitOpaqueWorldMeshes = drawnUnlitMeshes;
      totalOpaqueWorldTris = drawnOpaqueTris;
      unlitOpaqueWorldTris = drawnUnlitTris;
    }
  }

  let repeatedPrimitiveDressingInstances = 0;
  let verifiedTrackStructureInstances = 0;
  for (const count of primitiveCounts.values()) {
    if (count >= 4) repeatedPrimitiveDressingInstances += count;
  }
  for (const [fingerprint, group] of verifiedTrackStructureGroups) {
    // World-space horizontal spread prevents stacked copies from passing as roadside props.
    if (group.instances >= 5 && group.drawCalls <= 32 &&
      group.instances <= 160 && group.cells.size >= Math.ceil(group.instances * 0.75)) {
      verifiedTrackStructureInstances += group.instances;
    } else {
      structuralPrimitiveCounts.set(fingerprint, (structuralPrimitiveCounts.get(fingerprint) || 0) + group.instances);
    }
  }
  for (const count of structuralPrimitiveCounts.values()) {
    if (count >= 5) repeatedPrimitiveDressingInstances += count;
  }

  // Inspect hero vehicle for visible seated driver & textured/GLB hero craft.
  let visibleDriverDetected = undefined;
  let heroUsesTexturesOrGlb = false;
  if (heroObject && isAncestryVisible(heroObject)) {
    let heroIsVehicle = false;
    let driverFound = false;
    const inspectHeroBrief = (node) => {
      if (!node || !isVisible(node) || isVfx(node) || isOutline(node)) return;
      const ud = node.userData || {};
      const name = typeof node.name === "string" ? node.name : "";
      const ownRole = getOwnRoleTag(node);
      if (
        ud.pressmakeVehicle === true ||
        ud.pressmakeHeroKind === "vehicle" ||
        (typeof ud.pressmakeObjectId === "string" && VEHICLE_HERO_RE.test(ud.pressmakeObjectId)) ||
        VEHICLE_HERO_RE.test(name)
      ) {
        heroIsVehicle = true;
      }
      if (
        ud.pressmakeAssetSource === "shared-glb" ||
        ud.pressmakeAssetSource === "glb" ||
        typeof ud.pressmakeGlbNodeName === "string" ||
        typeof ud.pressmakeGlbNodeIndex === "number"
      ) {
        heroUsesTexturesOrGlb = true;
      }
      if (isMeshNode(node) && node.geometry) {
        const mats = (Array.isArray(node.material) ? node.material : node.material ? [node.material] : []).filter(Boolean);
        if (mats.some((m) => !isBasicMaterial(m) && (isTextureLike(m.map) || hasActiveTexture(m)))) {
          heroUsesTexturesOrGlb = true;
        }
      }
      const isDriverCandidate =
        ud.pressmakeVisibleDriver === true ||
        ownRole === "driver" ||
        (node !== heroObject && DRIVER_NODE_NAME_RE.test(name));
      if (isDriverCandidate && hasNonEmptyVisibleGeometry(node)) {
        // Verify at least one visible driver mesh projects inside the camera frustum (rejecting hidden/off-screen dummy nodes).
        let driverMeshInView = false;
        const checkDriverMesh = (dn) => {
          if (driverMeshInView || !dn || !isVisible(dn) || isVfx(dn) || isOutline(dn)) return;
          if (isMeshNode(dn) && dn.geometry) {
            const dBox = getLocalBox(dn.geometry);
            if (!dBox || isObjectInCameraFrustum(dn, dBox)) driverMeshInView = true;
          }
          if (Array.isArray(dn.children)) {
            for (const c of dn.children) checkDriverMesh(c);
          }
        };
        checkDriverMesh(node);
        if (driverMeshInView) driverFound = true;
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) inspectHeroBrief(child);
      }
    };
    inspectHeroBrief(heroObject);
    if (driverFound) {
      visibleDriverDetected = true;
    } else if (heroIsVehicle) {
      visibleDriverDetected = false;
    }
  }

  // Inspect visible top-level rival/opponent roots for shared GLB / textured fleet cohesion vs primitive blobs.
  let rivalPrimitiveBlobCount = undefined;
  let rivalGlbCount = undefined;
  const rivalRoots = [];
  const isRivalRootCandidate = (node) => {
    if (!node || node === scene || heroNodes.has(node)) return false;
    if (!isVisible(node) || isVfx(node) || isOutline(node)) return false;
    const name = typeof node.name === "string" ? node.name : "";
    if (RIVAL_EXCLUDE_RE.test(name)) return false;
    if (node.userData && node.userData.pressmakeLod === "distant") return false;
    const ownRole = getOwnRoleTag(node);
    if (ownRole === "opponent" || ownRole === "rival") return true;
    const objId = node.userData && typeof node.userData.pressmakeObjectId === "string" ? node.userData.pressmakeObjectId.trim() : "";
    if (objId && RIVAL_ID_RE.test(objId)) return true;
    return false;
  };
  const findRivalRoots = (node) => {
    if (!node || typeof node !== "object") return;
    if (!isVisible(node) || isVfx(node) || isOutline(node)) return;
    if (isRivalRootCandidate(node)) {
      rivalRoots.push(node);
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) findRivalRoots(child);
    }
  };
  findRivalRoots(scene);
  if (rivalRoots.length > 0) {
    let glbRivals = 0;
    let primRivals = 0;
    for (const root of rivalRoots) {
      let hasSharedGlb = false;
      let hasTexturedBodyMesh = false;
      let hasGeometry = false;
      const inspectRival = (node) => {
        if (!node || !isVisible(node) || isVfx(node) || isOutline(node)) return;
        const ud = node.userData || {};
        if (
          ud.pressmakeAssetSource === "shared-glb" ||
          ud.pressmakeAssetSource === "glb" ||
          typeof ud.pressmakeGlbNodeName === "string" ||
          typeof ud.pressmakeGlbNodeIndex === "number"
        ) {
          hasSharedGlb = true;
        }
        if (isMeshNode(node) && node.geometry) {
          const isInst = node.isInstancedMesh === true || node.type === "InstancedMesh";
          const instCount = isInst ? (typeof node.count === "number" ? Math.max(0, Math.floor(node.count)) : 0) : 1;
          const pos = node.geometry.attributes && node.geometry.attributes.position;
          const vCount = pos && typeof pos.count === "number" ? pos.count : 0;
          const localBox = getLocalBox(node.geometry);
          if (instCount > 0 && (vCount > 0 || localBox !== null)) {
            hasGeometry = true;
            const mats = (Array.isArray(node.material) ? node.material : node.material ? [node.material] : []).filter(Boolean);
            const r = getWorldRadius(node, localBox);
            const isSmallDecalPlate =
              /(?:plate|badge|decal|number|sticker)/i.test(node.name || "") ||
              (r > 0 && r < 0.35 && vCount < 64);
            if (!isSmallDecalPlate && mats.some((m) => !isBasicMaterial(m) && (isTextureLike(m.map) || hasActiveTexture(m)))) {
              hasTexturedBodyMesh = true;
            }
          }
        }
        if (Array.isArray(node.children)) {
          for (const child of node.children) inspectRival(child);
        }
      };
      inspectRival(root);
      if (!hasGeometry) continue;
      if (hasSharedGlb || hasTexturedBodyMesh) {
        glbRivals += 1;
      } else if (heroUsesTexturesOrGlb) {
        primRivals += 1;
      }
    }
    rivalGlbCount = glbRivals;
    rivalPrimitiveBlobCount = primRivals;
  }

  const shadowMapEnabled = Boolean(renderer && renderer.shadowMap && renderer.shadowMap.enabled === true);

  // Measure live camera downward pitch directly from camera.matrixWorld (for top-down-arena detection).
  let cameraPitchDeg = undefined;
  let cameraStyle = undefined;
  if (camera) {
    try {
      if (typeof camera.updateMatrixWorld === "function") camera.updateMatrixWorld(true);
      const cmw = camera.matrixWorld && camera.matrixWorld.elements;
      if (cmw && cmw.length === 16) {
        const fx = -cmw[8], fy = -cmw[9], fz = -cmw[10];
        const flen = Math.hypot(fx, fy, fz);
        if (Number.isFinite(flen) && flen > 1e-6) {
          const sinPitch = Math.max(-1, Math.min(1, -fy / flen));
          cameraPitchDeg = (Math.asin(sinPitch) * 180) / Math.PI;
        }
      }
    } catch {}
    const camUd = (camera && camera.userData) || {};
    const declaredStyle =
      typeof camUd.pressmakeCameraStyle === "string"
        ? camUd.pressmakeCameraStyle
        : typeof entry.cameraStyle === "string"
          ? entry.cameraStyle
          : undefined;
    if (declaredStyle === "top-down-arena" || declaredStyle === "third-person") {
      cameraStyle = declaredStyle;
    }
  }

  // Measure hero projected width & clipping in camera frustum.
  let heroViewportWidthRatio = undefined;
  let heroClipped = undefined;
  let heroRegion;
  let heroWorldBox;
  if (heroObject && isAncestryVisible(heroObject) && camera) {
    try {
      if (typeof heroObject.updateWorldMatrix === "function") heroObject.updateWorldMatrix(true, true);
      if (typeof camera.updateMatrixWorld === "function") camera.updateMatrixWorld(true);
      const proj = camera.projectionMatrix && camera.projectionMatrix.elements;
      const inv = camera.matrixWorldInverse && camera.matrixWorldInverse.elements;
      if (proj && proj.length === 16 && inv && inv.length === 16) {
        // Project each mesh's oriented bounds. Projecting a single world AABB
        // adds empty corners, which can clip a camera-mounted model as the camera turns.
        const vp = new Float64Array(16);
        for (let c = 0; c < 4; c++) {
          for (let r = 0; r < 4; r++) {
            vp[c * 4 + r] = proj[r] * inv[c * 4] + proj[4 + r] * inv[c * 4 + 1] +
              proj[8 + r] * inv[c * 4 + 2] + proj[12 + r] * inv[c * 4 + 3];
          }
        }
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let minNdcX = Infinity, maxNdcX = -Infinity;
        let minNdcY = Infinity, maxNdcY = -Infinity;
        let clipped = false;
        let inFrontCount = 0;
        const expandPoint = (x, y, z) => {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
          const w = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
          if (w <= 1e-4) {
            clipped = true;
            return;
          }
          inFrontCount += 1;
          const nx = (vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) / w;
          const ny = (vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) / w;
          const nz = (vp[2] * x + vp[6] * y + vp[10] * z + vp[14]) / w;
          if (nx < -1 || nx > 1 || ny < -1 || ny > 1 || nz < -1 || nz > 1) clipped = true;
          minNdcX = Math.min(minNdcX, nx); maxNdcX = Math.max(maxNdcX, nx);
          minNdcY = Math.min(minNdcY, ny); maxNdcY = Math.max(maxNdcY, ny);
        };
        const visitHero = (node) => {
          if (!node || !isVisible(node) || node.userData?.ignoreBounds === true || isVfx(node) || isOutline(node)) return;
          const isM = node.isMesh === true || node.isInstancedMesh === true || node.isSkinnedMesh === true || /^(Mesh|InstancedMesh|SkinnedMesh)$/i.test(node.type || "");
          if (isM && node.geometry) {
            const lb = getLocalBox(node.geometry);
            const mw = node.matrixWorld && node.matrixWorld.elements;
            if (lb && mw && mw.length === 16) {
              const xs = [lb.minX, lb.maxX], ys = [lb.minY, lb.maxY], zs = [lb.minZ, lb.maxZ];
              for (let xi = 0; xi < 2; xi++) {
                for (let yi = 0; yi < 2; yi++) {
                  for (let zi = 0; zi < 2; zi++) {
                    const lx = xs[xi], ly = ys[yi], lz = zs[zi];
                    const wx = mw[0] * lx + mw[4] * ly + mw[8] * lz + mw[12];
                    const wy = mw[1] * lx + mw[5] * ly + mw[9] * lz + mw[13];
                    const wz = mw[2] * lx + mw[6] * ly + mw[10] * lz + mw[14];
                    expandPoint(wx, wy, wz);
                  }
                }
              }
            }
          }
          if (Array.isArray(node.children)) {
            for (const c of node.children) visitHero(c);
          }
        };
        visitHero(heroObject);
        if (Number.isFinite(minX)) {
          heroWorldBox = { minX, minY, minZ, maxX, maxY, maxZ };
          heroClipped = clipped;
          if (inFrontCount > 0 && Number.isFinite(minNdcX) && Number.isFinite(maxNdcX)) {
            const visMin = Math.max(-1, minNdcX);
            const visMax = Math.min(1, maxNdcX);
            heroViewportWidthRatio = round4(Math.max(0, visMax - visMin) * 0.5);
            heroRegion = [visMin, Math.max(-1, minNdcY), visMax, Math.min(1, maxNdcY)];
          } else {
            heroViewportWidthRatio = 0;
          }
        }
      }
    } catch {}
  }

  // Hero HUD safe area: visible DOM overlays (HUD panels, touch controls) covering the hero's
  // projected screen rect. Skipped when no DOM is available (pure scene-graph mocks).
  let heroInSafeArea = undefined;
  let heroSafeAreaClipped = undefined;
  try {
    const doc = typeof document !== "undefined" ? document : undefined;
    if (heroRegion && doc && typeof doc.querySelectorAll === "function") {
      const canvasEl = renderer && renderer.domElement;
      let cr = null;
      if (canvasEl && typeof canvasEl.getBoundingClientRect === "function") cr = canvasEl.getBoundingClientRect();
      else if (typeof innerWidth === "number" && typeof innerHeight === "number") cr = { left: 0, top: 0, width: innerWidth, height: innerHeight };
      if (cr && cr.width > 0 && cr.height > 0) {
        const vw = typeof innerWidth === "number" && innerWidth > 0 ? innerWidth : cr.left + cr.width;
        const vh = typeof innerHeight === "number" && innerHeight > 0 ? innerHeight : cr.top + cr.height;
        const [nl, nb, nr, nt] = heroRegion;
        const hx0 = cr.left + (nl + 1) * 0.5 * cr.width;
        const hx1 = cr.left + (nr + 1) * 0.5 * cr.width;
        const hy0 = cr.top + (1 - nt) * 0.5 * cr.height;
        const hy1 = cr.top + (1 - nb) * 0.5 * cr.height;
        const sx0 = Math.max(hx0, cr.left, 0), sx1 = Math.min(hx1, cr.left + cr.width, vw);
        const sy0 = Math.max(hy0, cr.top, 0), sy1 = Math.min(hy1, cr.top + cr.height, vh);
        if (sx1 - sx0 >= 1 && sy1 - sy0 >= 1) {
          const canvasArea = cr.width * cr.height;
          const styleOf = typeof getComputedStyle === "function" ? getComputedStyle : null;
          const PAINTED_TAGS = new Set(["BUTTON", "IMG", "SVG", "INPUT", "SELECT", "TEXTAREA", "VIDEO", "PROGRESS", "METER", "PICTURE"]);
          const transparentColor = (c) => !c || c === "transparent" || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/i.test(String(c));
          const overlays = [];
          const nodes = doc.querySelectorAll("body *");
          const limit = Math.min(nodes.length || 0, 1500);
          for (let i = 0; i < limit; i++) {
            const el = nodes[i];
            if (!el || el === canvasEl || typeof el.getBoundingClientRect !== "function") continue;
            const tag = String(el.tagName || "").toUpperCase();
            if (tag === "CANVAS" || tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "META") continue;
            if (canvasEl && typeof el.contains === "function" && el.contains(canvasEl)) continue;
            const st = styleOf ? styleOf(el) : null;
            if (st && (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) <= 0.05)) continue;
            const r = el.getBoundingClientRect();
            if (!r || !(r.width >= 4) || !(r.height >= 4)) continue;
            // Full-canvas transparent layers are containers, not occluding HUD.
            if (r.width * r.height >= canvasArea * 0.5) continue;
            const hasText = Array.from(el.childNodes || []).some((n) => n && n.nodeType === 3 && String(n.textContent || "").trim());
            const painted = PAINTED_TAGS.has(tag) || hasText ||
              (st && (!transparentColor(st.backgroundColor) || (st.backgroundImage && st.backgroundImage !== "none") ||
                (parseFloat(st.borderTopWidth) > 0 && !transparentColor(st.borderTopColor))));
            if (!painted) continue;
            overlays.push(r);
          }
          const N = 10;
          let covered = 0;
          for (let gy = 0; gy < N; gy++) {
            const py = sy0 + ((gy + 0.5) / N) * (sy1 - sy0);
            for (let gx = 0; gx < N; gx++) {
              const px = sx0 + ((gx + 0.5) / N) * (sx1 - sx0);
              for (const r of overlays) {
                if (px >= r.left && px <= r.left + r.width && py >= r.top && py <= r.top + r.height) { covered++; break; }
              }
            }
          }
          const coverage = covered / (N * N);
          heroSafeAreaClipped = coverage >= 0.4;
          heroInSafeArea = coverage <= 0.05 && heroClipped !== true;
        }
      }
    }
  } catch {}

  // Camera→hero line of sight: pure-math ray vs local AABB (exact for boxes) refined by
  // Möller–Trumbore triangles, against opaque world meshes (hero, VFX, sky, water, transparent skipped).
  let heroOcclusionRatio = undefined;
  try {
    if (heroWorldBox && camera) {
      const invertAffine = (m) => {
        if (!m || m.length !== 16) return null;
        const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], k = m[10];
        const A = e * k - f * h, B = -(d * k - f * g), C = d * h - e * g;
        const det = a * A + b * B + c * C;
        if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
        const id = 1 / det;
        const r00 = A * id, r01 = -(b * k - c * h) * id, r02 = (b * f - c * e) * id;
        const r10 = B * id, r11 = (a * k - c * g) * id, r12 = -(a * f - c * d) * id;
        const r20 = C * id, r21 = -(a * h - b * g) * id, r22 = (a * e - b * d) * id;
        const tx = m[12], ty = m[13], tz = m[14];
        return [
          r00, r10, r20, 0,
          r01, r11, r21, 0,
          r02, r12, r22, 0,
          -(r00 * tx + r01 * ty + r02 * tz), -(r10 * tx + r11 * ty + r12 * tz), -(r20 * tx + r21 * ty + r22 * tz), 1,
        ];
      };
      const xf = (m, x, y, z) => [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
      ];
      const mul = (p, q) => {
        const out = new Array(16);
        for (let col = 0; col < 4; col++) {
          for (let row = 0; row < 4; row++) {
            out[col * 4 + row] = p[row] * q[col * 4] + p[4 + row] * q[col * 4 + 1] + p[8 + row] * q[col * 4 + 2] + p[12 + row] * q[col * 4 + 3];
          }
        }
        return out;
      };
      let camPos = null;
      const cmw = camera.matrixWorld && camera.matrixWorld.elements;
      if (cmw && cmw.length === 16 && [cmw[12], cmw[13], cmw[14]].every(Number.isFinite)) camPos = [cmw[12], cmw[13], cmw[14]];
      if (!camPos) {
        const view = camera.matrixWorldInverse && camera.matrixWorldInverse.elements;
        const world = invertAffine(view);
        if (world) camPos = [world[12], world[13], world[14]];
      }
      if (camPos) {
        const hb = heroWorldBox;
        const cx = (hb.minX + hb.maxX) / 2, cy = (hb.minY + hb.maxY) / 2, cz = (hb.minZ + hb.maxZ) / 2;
        const shrink = 0.85;
        const targets = [[cx, cy, cz]];
        for (const sxn of [-1, 1]) for (const syn of [-1, 1]) for (const szn of [-1, 1]) {
          targets.push([
            cx + sxn * shrink * (hb.maxX - hb.minX) / 2,
            cy + syn * shrink * (hb.maxY - hb.minY) / 2,
            cz + szn * shrink * (hb.maxZ - hb.minZ) / 2,
          ]);
        }
        const WATER_RE = /\b(?:ocean|water|sea|lake|river|wave)s?\b/i;
        const SKY_NAME_RE = /sky(?:dome|box|sphere|cloud)?|cel[_-]?sky|\bcloud(?:s|bank|puff)?\b/i;
        const occluders = [];
        const collect = (obj) => {
          if (!obj || typeof obj !== "object" || occluders.length >= 4000) return;
          if (!isVisible(obj) || isVfx(obj) || isOutline(obj) || heroNodes.has(obj)) return;
          const role = getRoleTag(obj);
          if (role === "hero") return;
          if (isMeshNode(obj) && obj.geometry && obj.isSkinnedMesh !== true && obj.type !== "SkinnedMesh") {
            const geom = obj.geometry;
            const mats = (Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : []).filter(Boolean);
            const name = typeof obj.name === "string" ? obj.name : "";
            const localBox = getLocalBox(geom);
            const mw = obj.matrixWorld && obj.matrixWorld.elements;
            const skip =
              !localBox || !mw || mw.length !== 16 || mats.length === 0 ||
              mats.every(isTransparentMaterial) || mats.every((m) => m.side === 1 || m.visible === false || m.colorWrite === false) ||
              SKY_ROLE_SET.has(role) || role === "ocean" || role === "water" || SKY_NAME_RE.test(name) || WATER_RE.test(name) ||
              getWorldRadius(obj, localBox) > 200;
            if (!skip) {
              const isInst = obj.isInstancedMesh === true || obj.type === "InstancedMesh";
              const pos = geom.attributes && geom.attributes.position;
              const doubleSided = mats.some((m) => m.side === 2);
              const entryBase = { localBox, geom, pos, doubleSided, boxLike: KNOWN_PRIMITIVE_RE.test(String(geom.type || "")) || /^(Plane)(?:Buffer)?Geometry$/i.test(String(geom.type || "")) || (pos && typeof pos.count === "number" && pos.count <= 36) };
              if (isInst) {
                const instances = typeof obj.count === "number" ? Math.max(0, Math.floor(obj.count)) : 0;
                const im = obj.instanceMatrix && obj.instanceMatrix.array;
                if (im && im.length >= 16) {
                  const maxCount = Math.min(instances, Math.floor(im.length / 16), 256);
                  for (let idx = 0; idx < maxCount; idx++) {
                    const combined = mul(mw, Array.prototype.slice.call(im, idx * 16, idx * 16 + 16));
                    const inv = invertAffine(combined);
                    if (inv) occluders.push({ ...entryBase, inv });
                  }
                }
              } else {
                const inv = invertAffine(mw);
                if (inv) occluders.push({ ...entryBase, inv });
              }
            }
          }
          if (Array.isArray(obj.children)) for (const child of obj.children) collect(child);
        };
        collect(scene);

        const segmentBox = (p0, p1, b) => {
          let t0 = 0, t1 = 1;
          const mins = [b.minX, b.minY, b.minZ], maxs = [b.maxX, b.maxY, b.maxZ];
          for (let ax = 0; ax < 3; ax++) {
            const d = p1[ax] - p0[ax];
            if (Math.abs(d) < 1e-12) {
              if (p0[ax] < mins[ax] || p0[ax] > maxs[ax]) return false;
            } else {
              let ta = (mins[ax] - p0[ax]) / d, tb = (maxs[ax] - p0[ax]) / d;
              if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
              if (ta > t0) t0 = ta;
              if (tb < t1) t1 = tb;
              if (t0 > t1) return false;
            }
          }
          return true;
        };
        const inside = (p, b) => p[0] > b.minX && p[0] < b.maxX && p[1] > b.minY && p[1] < b.maxY && p[2] > b.minZ && p[2] < b.maxZ;
        let triBudget = 1500000;
        const END_T = 0.985;
        const segmentTriangles = (p0, p1, occ) => {
          const arr = occ.pos && occ.pos.array;
          if (!arr || arr.length < 9) return undefined;
          const itemSize = occ.pos.itemSize || 3;
          const idx = occ.geom.index && occ.geom.index.array;
          const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(arr.length / itemSize / 3);
          if (triCount > 120000 || triCount > triBudget) return undefined;
          triBudget -= triCount;
          const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
          for (let t = 0; t < triCount; t++) {
            const i0 = (idx ? idx[t * 3] : t * 3) * itemSize;
            const i1 = (idx ? idx[t * 3 + 1] : t * 3 + 1) * itemSize;
            const i2 = (idx ? idx[t * 3 + 2] : t * 3 + 2) * itemSize;
            const ax = arr[i0], ay = arr[i0 + 1], az = arr[i0 + 2];
            const e1x = arr[i1] - ax, e1y = arr[i1 + 1] - ay, e1z = arr[i1 + 2] - az;
            const e2x = arr[i2] - ax, e2y = arr[i2 + 1] - ay, e2z = arr[i2 + 2] - az;
            const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
            const det = e1x * px + e1y * py + e1z * pz;
            if (occ.doubleSided ? Math.abs(det) < 1e-12 : det < 1e-12) continue;
            const inv = 1 / det;
            const sx = p0[0] - ax, sy = p0[1] - ay, sz = p0[2] - az;
            const u = (sx * px + sy * py + sz * pz) * inv;
            if (u < 0 || u > 1) continue;
            const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
            const v = (dx * qx + dy * qy + dz * qz) * inv;
            if (v < 0 || u + v > 1) continue;
            const hitT = (e2x * qx + e2y * qy + e2z * qz) * inv;
            if (hitT > 1e-4 && hitT < END_T) return true;
          }
          return false;
        };
        let tested = 0;
        let blocked = 0;
        for (const target of targets) {
          const dist = Math.hypot(target[0] - camPos[0], target[1] - camPos[1], target[2] - camPos[2]);
          if (!(dist > 1e-4)) continue;
          tested++;
          // Stop the segment just short of the hero so touching ground/props do not count.
          const end = [
            camPos[0] + (target[0] - camPos[0]) * END_T,
            camPos[1] + (target[1] - camPos[1]) * END_T,
            camPos[2] + (target[2] - camPos[2]) * END_T,
          ];
          let hit = false;
          for (const occ of occluders) {
            const p0 = xf(occ.inv, camPos[0], camPos[1], camPos[2]);
            const p1 = xf(occ.inv, end[0], end[1], end[2]);
            if (!segmentBox(p0, p1, occ.localBox)) continue;
            const full = xf(occ.inv, target[0], target[1], target[2]);
            const tri = segmentTriangles(p0, full, occ);
            if (tri === true) { hit = true; break; }
            if (tri === false) continue;
            if (occ.boxLike && !inside(p0, occ.localBox) && !inside(full, occ.localBox)) { hit = true; break; }
          }
          if (hit) blocked++;
        }
        if (tested > 0) heroOcclusionRatio = round4(blocked / tested);
      }
    }
  } catch {}

  // Use the gameplay camera and current shadow maps without rendering into the displayed framebuffer.
  let worldLuminanceSpreadP95P10;
  let heroLuminanceSpreadP95P10;
  let shadowReceiverDeltaRatio;
  const width = 160;
  const height = 90;
  let target;
  try {
    if (camera && renderer.isWebGLRenderer && typeof entry.createAuditRenderTarget === "function") {
      target = entry.createAuditRenderTarget(width, height);
      if (!target?.isWebGLRenderTarget || target.width !== width || target.height !== height) return empty();
      const previousTarget = renderer.getRenderTarget();
      if (target === previousTarget) return empty();
      const face = renderer.getActiveCubeFace();
      const mip = renderer.getActiveMipmapLevel();
      const viewport = renderer.getViewport(target.viewport.clone());
      const scissor = renderer.getScissor(target.scissor.clone());
      const scissorTest = renderer.getScissorTest();
      const currentViewport = renderer.getCurrentViewport(target.viewport.clone());
      const currentScissor = target.scissor.clone().fromArray(gl.getParameter(gl.SCISSOR_BOX));
      const currentScissorTest = gl.isEnabled(gl.SCISSOR_TEST);
      const clearColor = renderer.getClearColor({ copy: color => color.clone() });
      const clearAlpha = renderer.getClearAlpha();
      const autoClear = renderer.autoClear;
      const autoClearColor = renderer.autoClearColor;
      const autoClearDepth = renderer.autoClearDepth;
      const autoClearStencil = renderer.autoClearStencil;
      const shadowMap = renderer.shadowMap;
      const shadowState = {
        enabled: shadowMap.enabled,
        autoUpdate: shadowMap.autoUpdate,
        needsUpdate: shadowMap.needsUpdate,
        type: shadowMap.type,
      };
      const setRenderTarget = renderer.setRenderTarget;
      let shadowsToggled = false;
      const invalidateLitPrograms = () => {
        for (const material of litMaterials) material.needsUpdate = true;
      };

      const pixels = new Uint8Array(width * height * 4);
      const sampleLumaGrid = () => {
        renderer.setRenderTarget(target);
        if (!gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) throw new Error("Scene audit requires an offscreen framebuffer");
        renderer.render(scene, camera);
        if (renderer.getRenderTarget() !== target || !gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) {
          throw new Error("Scene audit render did not retain its offscreen target");
        }
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const luma = new Float32Array(width * height);
        for (let i = 0; i < luma.length; i++) {
          const offset = i * 4;
          luma[i] = (0.2126 * pixels[offset] + 0.7152 * pixels[offset + 1] + 0.0722 * pixels[offset + 2]) / 255;
        }
        return luma;
      };
      const spread = (values) => {
        const sorted = Float32Array.from(values).sort();
        const p10 = sorted[Math.floor(sorted.length * 0.1)];
        const p95 = sorted[Math.floor(sorted.length * 0.95)];
        return round4(p95 - p10);
      };

      try {
        // Nested render passes may use their own targets but must keep the gameplay buffer untouched.
        renderer.setRenderTarget = function (next, ...args) {
          if (!next) throw new Error("Scene audit cannot render to the gameplay canvas");
          return setRenderTarget.call(this, next, ...args);
        };
        renderer.autoClear = renderer.autoClearColor = renderer.autoClearDepth = renderer.autoClearStencil = true;
        shadowMap.autoUpdate = shadowMap.needsUpdate = false;
        const lumaOn = sampleLumaGrid();

        if (shadowMapEnabled && activeShadowLightCount && visibleShadowCasterCount && visibleShadowReceiverCount) {
          shadowMap.enabled = false;
          shadowsToggled = true;
          // r174 does not invalidate the cached shader program when shadowMap.enabled changes.
          invalidateLitPrograms();
          const lumaOff = sampleLumaGrid();
          let changed = 0;
          for (let i = 0; i < lumaOn.length; i++) {
            if (lumaOff[i] - lumaOn[i] >= 0.025) changed++;
          }
          shadowReceiverDeltaRatio = round4(changed / lumaOn.length);
        }

        worldLuminanceSpreadP95P10 = spread(lumaOn);
        if (heroRegion && heroRegion[0] < heroRegion[2] && heroRegion[1] < heroRegion[3]) {
          const [left, bottom, right, top] = heroRegion;
          const padX = Math.max(2 / width, (right - left) * 0.2);
          const padY = Math.max(2 / height, (top - bottom) * 0.2);
          const x0 = Math.max(0, Math.floor((left - padX + 1) * width / 2));
          const x1 = Math.min(width, Math.ceil((right + padX + 1) * width / 2));
          const y0 = Math.max(0, Math.floor((bottom - padY + 1) * height / 2));
          const y1 = Math.min(height, Math.ceil((top + padY + 1) * height / 2));
          const subject = [];
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) subject.push(lumaOn[y * width + x]);
          }
          if (subject.length > 3) heroLuminanceSpreadP95P10 = spread(subject);
        }
      } finally {
        renderer.setRenderTarget = setRenderTarget;
        Object.assign(shadowMap, shadowState);
        if (shadowsToggled) invalidateLitPrograms();
        renderer.autoClear = autoClear;
        renderer.autoClearColor = autoClearColor;
        renderer.autoClearDepth = autoClearDepth;
        renderer.autoClearStencil = autoClearStencil;
        renderer.setClearColor(clearColor, clearAlpha);
        renderer.setViewport(viewport);
        renderer.setScissor(scissor);
        renderer.setScissorTest(scissorTest);
        if (previousTarget) {
          // setRenderTarget reads these fields into its current GL viewport/scissor state.
          const savedViewport = previousTarget.viewport.clone();
          const savedScissor = previousTarget.scissor.clone();
          const savedScissorTest = previousTarget.scissorTest;
          try {
            previousTarget.viewport.copy(currentViewport);
            previousTarget.scissor.copy(currentScissor);
            previousTarget.scissorTest = currentScissorTest;
            renderer.setRenderTarget(previousTarget, face, mip);
          } finally {
            previousTarget.viewport.copy(savedViewport);
            previousTarget.scissor.copy(savedScissor);
            previousTarget.scissorTest = savedScissorTest;
          }
        } else {
          renderer.setRenderTarget(null, face, mip);
          renderer.state.viewport(currentViewport);
          renderer.state.scissor(currentScissor);
          renderer.state.setScissorTest(currentScissorTest);
        }
      }
    }
  } catch {
    // Scene-graph inspection still works if the renderer cannot produce a readback.
  } finally {
    // Never dispose a target borrowed from the gameplay renderer.
    if (target?.isWebGLRenderTarget && target !== renderer.getRenderTarget()) target.dispose();
  }

  return {
    schemaVersion: 2,
    probeDetected: true,
    shadowMapEnabled,
    activeShadowLightCount,
    visibleShadowCasterCount,
    visibleShadowReceiverCount,
    ...(shadowReceiverDeltaRatio !== undefined ? { shadowReceiverDeltaRatio } : {}),
    unlitOpaqueWorldMeshRatio: totalOpaqueWorldMeshes > 0 ? round4(unlitOpaqueWorldMeshes / totalOpaqueWorldMeshes) : 0,
    unlitOpaqueWorldTriangleRatio: totalOpaqueWorldTris > 0 ? round4(unlitOpaqueWorldTris / totalOpaqueWorldTris) : 0,
    repeatedPrimitiveDressingInstances,
    ...(verifiedTrackStructureInstances > 0 ? { verifiedTrackStructureInstances } : {}),
    texturedWorldSurfaceCount,
    ...(heroViewportWidthRatio !== undefined ? { heroViewportWidthRatio } : {}),
    ...(focalGeometry !== undefined ? { focalGeometry } : {}),
    ...(foregroundBoxScreenCoverage !== undefined ? { foregroundBoxScreenCoverage } : {}),
    ...(heroClipped !== undefined ? { heroClipped } : {}),
    ...(worldLuminanceSpreadP95P10 !== undefined ? { worldLuminanceSpreadP95P10 } : {}),
    ...(heroLuminanceSpreadP95P10 !== undefined ? { heroLuminanceSpreadP95P10 } : {}),
    detectedCoastalKitInstances,
    ...(visibleDriverDetected !== undefined ? { visibleDriverDetected } : {}),
    ...(rivalPrimitiveBlobCount !== undefined ? { rivalPrimitiveBlobCount } : {}),
    ...(rivalGlbCount !== undefined ? { rivalGlbCount } : {}),
    ...(heroInSafeArea !== undefined ? { heroInSafeArea } : {}),
    ...(heroSafeAreaClipped !== undefined ? { heroSafeAreaClipped } : {}),
    ...(heroOcclusionRatio !== undefined ? { heroOcclusionRatio } : {}),
    ...(cameraStyle !== undefined ? { cameraStyle } : {}),
    ...(cameraPitchDeg !== undefined ? { cameraPitchDeg } : {}),
    defects: [],
  };
})()`;

export type WheelRoleId = "fl" | "fr" | "rl" | "rr";

export interface SampledWheelNodeTransform {
  readonly role: WheelRoleId;
  readonly spinNodeName: string;
  readonly steerNodeName: string;
  readonly spinNodeId: string;
  readonly steerNodeId: string;
  readonly hasVisibleGeometry: boolean;
  readonly isFallbackOrAccent: boolean;
  /** Local quaternion [x, y, z, w] of spin pivot (relative to steer pivot / wheel hub). */
  readonly spinLocalQuat: readonly [number, number, number, number];
  /** Local quaternion [x, y, z, w] of steer pivot (relative to chassis / wheel group). */
  readonly steerLocalQuat: readonly [number, number, number, number];
  /** World-space rotation quaternion [x, y, z, w] of spin pivot. */
  readonly spinWorldQuat: readonly [number, number, number, number];
  readonly steerWorldQuat: readonly [number, number, number, number];
  readonly spinWorldPos: readonly [number, number, number];
  /** Optional stationary brake caliper transform inside the wheel assembly. */
  readonly caliper?: {
    readonly id: string;
    readonly name: string;
    readonly hasVisibleGeometry: boolean;
    readonly localQuat: readonly [number, number, number, number];
    readonly worldQuat: readonly [number, number, number, number];
  };
}

export interface SampledWheelRigSnapshot {
  readonly probeDetected: boolean;
  readonly heroDetected: boolean;
  readonly heroWorldPos: readonly [number, number, number];
  readonly heroWorldQuat: readonly [number, number, number, number];
  readonly usedFallbackOrAccentOnly: boolean;
  readonly wheels: readonly SampledWheelNodeTransform[];
}

/**
 * Self-contained browser script reading real live scene-graph transforms of the 4 visible wheel pivots
 * (`fl`, `fr`, `rl`, `rr`) and any visible brake calipers directly from `window.__PRESSMAKE_SCENE_PROBE__`.
 * Rejects game-reported counters, hidden nodes, empty pivots, and `fallback_wheel_*` / `rim-accent-only` rigs.
 */
export const IN_PAGE_SAMPLE_WHEEL_RIG_FN = String.raw`(() => {
  const empty = () => ({
    probeDetected: false,
    heroDetected: false,
    heroWorldPos: [0, 0, 0],
    heroWorldQuat: [0, 0, 0, 1],
    usedFallbackOrAccentOnly: false,
    wheels: [],
  });

  const resolveProbe = () => {
    const win = typeof window !== "undefined" ? window : undefined;
    const raw = (win && win.__PRESSMAKE_SCENE_PROBE__) || globalThis.__PRESSMAKE_SCENE_PROBE__;
    if (!raw) return null;
    if (typeof raw === "function") {
      try { const res = raw(); return res && res.scene ? res : null; } catch { return null; }
    }
    if (raw.scene) return raw;
    if (raw.active && raw.active.scene) return raw.active;
    return null;
  };

  const entry = resolveProbe();
  if (!entry || !entry.scene) return empty();
  const scene = entry.scene;
  if (!scene.isScene || typeof scene.updateMatrixWorld !== "function") return empty();
  try { scene.updateMatrixWorld(true); } catch { return empty(); }

  const heroObject = (() => {
    try {
      if (typeof entry.getHeroObject === "function") return entry.getHeroObject() || null;
      return entry.heroObject || null;
    } catch {
      return null;
    }
  })();
  if (!heroObject?.isObject3D || typeof heroObject.updateWorldMatrix !== "function") return { ...empty(), probeDetected: true };
  try { heroObject.updateWorldMatrix(true, true); } catch { return { ...empty(), probeDetected: true }; }

  const isVis = (obj) => {
    let cur = obj;
    while (cur) {
      if (cur.visible === false) return false;
      if (cur.scale && [cur.scale.x, cur.scale.y, cur.scale.z].some((n) => Math.abs(n) < 1e-6)) return false;
      if (cur === scene) return true;
      cur = cur.parent;
    }
    return false;
  };

  const hasVisibleMesh = (node, includeCalipers = false) => {
    if (!node || !isVis(node)) return false;
    if (!includeCalipers && (node.userData?.pressmakeBrakeCaliper === true || node.userData?.pressmakeWheelRole === "caliper" || node.userData?.pressmakeRole === "brake-caliper" || /caliper/i.test(node.name))) return false;
    if (node.isMesh && node.geometry?.isBufferGeometry) {
      const materials = Array.isArray(node.material) ? node.material : [node.material];
      const count = node.geometry.index?.count ?? node.geometry.attributes?.position?.count ?? 0;
      if ((!node.isInstancedMesh || node.count > 0) && Math.min(count, node.geometry.drawRange.count) >= 3 &&
        materials.some((mat) => mat?.visible !== false && mat?.colorWrite !== false && mat?.opacity > 0.05)) return true;
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) {
        if (hasVisibleMesh(c, includeCalipers)) return true;
      }
    }
    return false;
  };

  const quatFromMatrix4 = (elements) => {
    if (!elements || elements.length !== 16) return [0, 0, 0, 1];
    let m00 = elements[0], m10 = elements[1], m20 = elements[2];
    let m01 = elements[4], m11 = elements[5], m21 = elements[6];
    let m02 = elements[8], m12 = elements[9], m22 = elements[10];
    const sx = Math.hypot(m00, m10, m20) || 1;
    const sy = Math.hypot(m01, m11, m21) || 1;
    const sz = Math.hypot(m02, m12, m22) || 1;
    m00 /= sx; m10 /= sx; m20 /= sx;
    m01 /= sy; m11 /= sy; m21 /= sy;
    m02 /= sz; m12 /= sz; m22 /= sz;
    const trace = m00 + m11 + m22;
    let x, y, z, w;
    if (trace > 0) {
      const s = 0.5 / Math.sqrt(trace + 1.0);
      w = 0.25 / s;
      x = (m21 - m12) * s;
      y = (m02 - m20) * s;
      z = (m10 - m01) * s;
    } else if (m00 > m11 && m00 > m22) {
      const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + m00 - m11 - m22));
      w = (m21 - m12) / s;
      x = 0.25 * s;
      y = (m01 + m10) / s;
      z = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + m11 - m00 - m22));
      w = (m02 - m20) / s;
      x = (m01 + m10) / s;
      y = 0.25 * s;
      z = (m12 + m21) / s;
    } else {
      const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + m22 - m00 - m11));
      w = (m10 - m01) / s;
      x = (m02 + m20) / s;
      y = (m12 + m21) / s;
      z = 0.25 * s;
    }
    const len = Math.hypot(x, y, z, w) || 1;
    return [x / len, y / len, z / len, w / len];
  };

  const localQuatOf = (obj) => {
    if (obj && obj.quaternion && Number.isFinite(obj.quaternion.x) && Number.isFinite(obj.quaternion.w)) {
      const q = obj.quaternion;
      const len = Math.hypot(q.x, q.y, q.z, q.w) || 1;
      return [q.x / len, q.y / len, q.z / len, q.w / len];
    }
    if (obj && obj.matrix && obj.matrix.elements) return quatFromMatrix4(obj.matrix.elements);
    return [0, 0, 0, 1];
  };

  const worldQuatOf = (obj) =>
    obj && obj.matrixWorld && obj.matrixWorld.elements ? quatFromMatrix4(obj.matrixWorld.elements) : localQuatOf(obj);

  const heroMw = heroObject.matrixWorld && heroObject.matrixWorld.elements;
  const heroWorldPos = heroMw && heroMw.length === 16 ? [heroMw[12], heroMw[13], heroMw[14]] : [0, 0, 0];
  const heroWorldQuat = worldQuatOf(heroObject);

  const inferRole = (node) => {
    const ud = (node && node.userData) || {};
    const explicit = String(ud.pressmakeWheelSlot || ud.pressmakeWheelRole || ud.wheelRole || "").trim().toLowerCase();
    if (explicit === "fl" || explicit === "fr" || explicit === "rl" || explicit === "rr") return explicit;
    const n = String(node.name || "").toLowerCase();
    if (/(?:^|[_-])fl(?:[_-]|$)|front[_-]?left|wheel[_-]?fl/.test(n)) return "fl";
    if (/(?:^|[_-])fr(?:[_-]|$)|front[_-]?right|wheel[_-]?fr/.test(n)) return "fr";
    if (/(?:^|[_-])rl(?:[_-]|$)|rear[_-]?left|back[_-]?left|wheel[_-]?rl/.test(n)) return "rl";
    if (/(?:^|[_-])rr(?:[_-]|$)|rear[_-]?right|back[_-]?right|wheel[_-]?rr/.test(n)) return "rr";
    return null;
  };

  let usedFallbackOrAccentOnly = false;
  const wheelMap = new Map();
  const calipersByRole = new Map();
  const visited = new Set();

  const walk = (node) => {
    if (!node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);
    const ud = node.userData || {};
    const name = String(node.name || "");
    if (
      ud.pressmakeWheelMode === "rim-accent-only" ||
      ud.pressmakeWheelRig?.mode === "rim-accent-only" ||
      ud.pressmakeWheelFallback === true ||
      ud.pressmakeFallbackWheel === true ||
      /^fallback_wheel_/i.test(name)
    ) {
      usedFallbackOrAccentOnly = true;
    }

    const isCaliper =
      ud.pressmakeBrakeCaliper === true ||
      ud.pressmakeWheelRole === "caliper" ||
      ud.pressmakeRole === "brake-caliper" ||
      /caliper|brake[_-]?caliper/i.test(name);
    if (isCaliper && isVis(node) && hasVisibleMesh(node, true)) {
      const role = inferRole(node) || (node.parent ? inferRole(node.parent) : null);
      if (role && !calipersByRole.has(role)) {
        calipersByRole.set(role, {
          id: node.uuid,
          name: name || ("caliper_" + role),
          hasVisibleGeometry: true,
          localQuat: localQuatOf(node),
          worldQuat: worldQuatOf(node),
        });
      }
    }

    const isSpinPivot =
      ud.pressmakeWheelSpinPivot === true ||
      ud.pressmakeWheelRole === "spin-pivot" ||
      /_spin_pivot$/i.test(name);
    if (isSpinPivot && isVis(node) && node.isObject3D && node.matrixWorld?.isMatrix4) {
      const role = inferRole(node) || (node.parent ? inferRole(node.parent) : null);
      if (role && wheelMap.has(role)) {
        wheelMap.set(role, null);
      } else if (role) {
        const parent = node.parent;
        const hasSeparateSteerPivot = Boolean(
          parent && (parent.userData?.pressmakeWheelSteerPivot === true || parent.userData?.pressmakeWheelRole === "steer-pivot" || /_steer_pivot$/i.test(String(parent.name || ""))),
        );
        const steerPivot = hasSeparateSteerPivot ? parent : node;
        const isFallback =
          ud.pressmakeFallbackWheel === true ||
          ud.pressmakeWheelMode === "rim-accent-only" ||
          /^fallback_wheel_/i.test(name) ||
          /^fallback_wheel_/i.test(String(steerPivot.name || ""));
        wheelMap.set(role, {
          role,
          spinNodeName: name || ("spin_" + role),
          steerNodeName: String(steerPivot.name || ("steer_" + role)),
          spinNodeId: node.uuid,
          steerNodeId: steerPivot.uuid,
          hasVisibleGeometry: hasVisibleMesh(node),
          isFallbackOrAccent: isFallback,
          spinLocalQuat: localQuatOf(node),
          steerLocalQuat: localQuatOf(steerPivot),
          spinWorldQuat: worldQuatOf(node),
          steerWorldQuat: worldQuatOf(steerPivot),
          spinWorldPos: node.matrixWorld.elements.slice(12, 15),
        });
      }
    }

    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c);
    }
  };

  walk(heroObject);
  // The imported body and its wheel rig may be mounted as siblings.
  const rigs = globalThis.__PRESSMAKE_VEHICLE_WHEEL_RIGS__;
  if (Array.isArray(rigs)) {
    for (const rig of rigs) {
      const group = rig?.wheelGroundGroup;
      let model = rig?.modelRoot;
      while (model && model !== heroObject && model !== scene) model = model.parent;
      if (!group || model !== heroObject || group.userData?.pressmakeWheelRig !== rig || !isVis(group)) continue;
      walk(group);
    }
  }

  const wheels = [];
  for (const role of ["fl", "fr", "rl", "rr"]) {
    const w = wheelMap.get(role);
    if (!w) continue;
    const cal = calipersByRole.get(role);
    wheels.push(cal ? { ...w, caliper: cal } : w);
  }

  return {
    probeDetected: true,
    heroDetected: true,
    heroWorldPos,
    heroWorldQuat,
    usedFallbackOrAccentOnly,
    wheels,
  };
})()`;

function quatAngleRad(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  const clamped = Math.max(-1, Math.min(1, dot));
  return 2 * Math.acos(clamped);
}

function quatInverse(q: readonly [number, number, number, number]): [number, number, number, number] {
  return [-q[0], -q[1], -q[2], q[3]];
}

function quatMultiply(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): [number, number, number, number] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quatRotateXAxis(q: readonly [number, number, number, number]): [number, number, number] {
  const [qx, qy, qz, qw] = q;
  return [
    1 - 2 * (qy * qy + qz * qz),
    2 * (qx * qy + qw * qz),
    2 * (qx * qz - qw * qy),
  ];
}

function axleSteerAngleRad(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  const va = quatRotateXAxis(a);
  const vb = quatRotateXAxis(b);
  const yaw = Math.atan2(va[0] * vb[2] - va[2] * vb[0], va[0] * vb[0] + va[2] * vb[2]);
  return Math.abs(yaw);
}

/**
 * Evaluates scene-graph wheel-rig samples (`baseline` -> `straight` [with optional intermediate slices] -> `steer`) to verify:
 * 1. All 4 distinct visible wheels (`fl`, `fr`, `rl`, `rr`) exist with real mesh geometry (no fallback/rim-accent-only).
 * 2. Hero moved >= 0.35m during straight travel (rejecting idle-only RPM/contact spoofing).
 * 3. All 4 spin pivots rotated >= 0.15 rad in both local AND chassis-relative world space (piecewise-accumulated to avoid 2π aliasing).
 * 4. Front 2 steer pivots deflected >= 0.06 rad during steering while rear 2 did NOT deflect similarly.
 * 5. Visible brake calipers did NOT spin with the tires (`<= 0.05 rad`) and front calipers steered with the front hubs.
 */
export function evaluateWheelRotationSamples(params: {
  readonly viewportId: ViewportId;
  readonly baseline: SampledWheelRigSnapshot;
  readonly straight: SampledWheelRigSnapshot;
  readonly straightSamples?: readonly SampledWheelRigSnapshot[];
  readonly steer: SampledWheelRigSnapshot;
}): WheelRotationEvidence {
  const { viewportId, baseline, straight, steer } = params;
  const straightChain =
    params.straightSamples && params.straightSamples.length > 0
      ? [baseline, ...params.straightSamples]
      : [baseline, straight];
  const straightEnd = straightChain[straightChain.length - 1] ?? straight;
  const detectedRoles = baseline.wheels.map((w) => w.role);
  const usedFallbackOrAccentOnly =
    straightChain.some((s) => s.usedFallbackOrAccentOnly) ||
    steer.usedFallbackOrAccentOnly ||
    baseline.wheels.some((w) => w.isFallbackOrAccent);

  const straightDisplacementMeters = Number(
    Math.hypot(
      straightEnd.heroWorldPos[0] - baseline.heroWorldPos[0],
      straightEnd.heroWorldPos[1] - baseline.heroWorldPos[1],
      straightEnd.heroWorldPos[2] - baseline.heroWorldPos[2],
    ).toFixed(4),
  );

  const fail = (failureReason: string, extra?: Partial<WheelRotationEvidence>): WheelRotationEvidence => ({
    viewportId,
    wheelCount: baseline.wheels.length,
    detectedRoles,
    usedFallbackOrAccentOnly,
    straightDisplacementMeters,
    passed: false,
    failureReason,
    ...extra,
  });

  if (!baseline.probeDetected || !baseline.heroDetected) {
    return fail("Live scene probe or hero vehicle missing for 4-wheel rotation audit");
  }
  if (usedFallbackOrAccentOnly) {
    return fail("Fallback or rim-accent-only wheels detected; real articulated 4-wheel pivots required");
  }
  const requiredRoles: readonly WheelRoleId[] = ["fl", "fr", "rl", "rr"];
  for (const sample of [...straightChain, steer]) {
    if (!sample.heroDetected || !sample.heroWorldPos.every(Number.isFinite) || !sample.heroWorldQuat.every(Number.isFinite)) {
      return fail("Invalid chassis world transform during the wheel probe", { straightDisplacementMeters: 0 });
    }
  }
  const byRole = (snap: SampledWheelRigSnapshot) => new Map(snap.wheels.map((w) => [w.role, w]));
  const chainMaps = straightChain.map(byRole);
  const baseMap = chainMaps[0]!;
  const straightMap = chainMaps[chainMaps.length - 1]!;
  const steerMap = byRole(steer);

  for (const role of requiredRoles) {
    for (const m of [...chainMaps, steerMap]) {
      const node = m.get(role);
      if (!node) {
        return fail(`Missing visible wheel pivot for role "${role}" (found: ${detectedRoles.join(",") || "none"})`);
      }
      const original = baseMap.get(role)!;
      if (!node.spinNodeId || node.spinNodeId !== original.spinNodeId || !node.steerNodeId || node.steerNodeId !== original.steerNodeId) {
        return fail(`Wheel pivot identity changed for role "${role}"`);
      }
      if (!node.hasVisibleGeometry || !node.spinWorldPos.every(Number.isFinite) ||
        ![node.spinWorldQuat, node.spinLocalQuat, node.steerLocalQuat, node.steerWorldQuat].every((q) => q.every(Number.isFinite))) {
        return fail(`Wheel pivot "${node.spinNodeName}" (${role}) has no visible mesh geometry`);
      }
    }
  }
  const wheels = requiredRoles.map((role) => baseMap.get(role)!);
  if (new Set(wheels.map((wheel) => wheel.spinNodeId)).size !== 4 || wheels.some((wheel, i) =>
    wheels.slice(i + 1).some((other) => Math.hypot(...wheel.spinWorldPos.map((coordinate, j) => coordinate - other.spinWorldPos[j]!)) < 0.02),
  )) {
    return fail("Wheel pivots must represent four distinct wheel positions");
  }

  if (straightDisplacementMeters < 0.35) {
    return fail(`Vehicle displacement during straight drive too small (${straightDisplacementMeters}m < 0.35m); idle spin cannot pass`);
  }

  // Measure real piecewise-accumulated local + chassis-relative world spin deltas across all 4 wheels during straight driving
  const spinDeltas: Record<WheelRoleId, number> = { fl: 0, fr: 0, rl: 0, rr: 0 };
  for (const role of requiredRoles) {
    let localAccum = 0;
    let worldAccum = 0;
    for (let i = 1; i < straightChain.length; i++) {
      const prevSnap = straightChain[i - 1]!;
      const nextSnap = straightChain[i]!;
      const prevW = chainMaps[i - 1]!.get(role)!;
      const nextW = chainMaps[i]!.get(role)!;
      const travel = Math.hypot(...nextSnap.heroWorldPos.map((coordinate, j) => coordinate - prevSnap.heroWorldPos[j]!));
      if (travel < 0.01) continue;
      localAccum += quatAngleRad(prevW.spinLocalQuat, nextW.spinLocalQuat);
      const relBefore = quatMultiply(quatInverse(prevSnap.heroWorldQuat), prevW.spinWorldQuat);
      const relAfter = quatMultiply(quatInverse(nextSnap.heroWorldQuat), nextW.spinWorldQuat);
      worldAccum += quatAngleRad(relBefore, relAfter);
    }
    spinDeltas[role] = Number(Math.min(localAccum, worldAccum).toFixed(4));
  }

  const staticWheels = requiredRoles.filter((r) => spinDeltas[r] < 0.15);
  if (staticWheels.length > 0) {
    return fail(
      `Wheel(s) [${staticWheels.join(",")}] did not spin proportionally during ${straightDisplacementMeters}m drive (deltas=${JSON.stringify(spinDeltas)})`,
      { spinAngleDeltasRad: spinDeltas },
    );
  }

  // Measure front vs rear steer deflection between straight sample and steer sample.
  // If a wheel has no separate steer pivot (steerPivot === spinPivot), isolate axle yaw deflection so pure X-axis spin is ignored.
  const steerDelta = (role: WheelRoleId) => {
    const a = straightMap.get(role)!;
    const b = steerMap.get(role)!;
    return axleSteerAngleRad(
      quatMultiply(quatInverse(straightEnd.heroWorldQuat), a.steerWorldQuat),
      quatMultiply(quatInverse(steer.heroWorldQuat), b.steerWorldQuat),
    );
  };
  const flSteer = steerDelta("fl");
  const frSteer = steerDelta("fr");
  const rlSteer = steerDelta("rl");
  const rrSteer = steerDelta("rr");
  const frontSteerDeflectionRad = Number(Math.min(flSteer, frSteer).toFixed(4));
  const rearSteerDeflectionRad = Number(Math.max(rlSteer, rrSteer).toFixed(4));

  if (frontSteerDeflectionRad < 0.06) {
    return fail(
      `Front steer pivots did not deflect visibly under steering input (fl=${flSteer.toFixed(3)}, fr=${frSteer.toFixed(3)} rad < 0.06)`,
      { spinAngleDeltasRad: spinDeltas, frontSteerDeflectionRad, rearSteerDeflectionRad },
    );
  }
  if (rearSteerDeflectionRad > Math.max(0.03, frontSteerDeflectionRad * 0.35)) {
    return fail(
      `Rear wheel pivots deflected like front steering (rear=${rearSteerDeflectionRad} rad vs front=${frontSteerDeflectionRad} rad)`,
      { spinAngleDeltasRad: spinDeltas, frontSteerDeflectionRad, rearSteerDeflectionRad },
    );
  }

  // Verify any visible brake calipers remain stationary while wheels spin (and front calipers follow steering!)
  let caliperMaxSpinDeltaRad: number | undefined;
  let caliperSteerFollowsFront: boolean | undefined;
  const straightHeroInv = quatInverse(straightEnd.heroWorldQuat);
  const steerHeroInv = quatInverse(steer.heroWorldQuat);
  for (const role of requiredRoles) {
    const bCal = baseMap.get(role)!.caliper;
    const sCal = straightMap.get(role)!.caliper;
    const tCal = steerMap.get(role)!.caliper;
    if (!bCal && !sCal && !tCal) continue;
    if (!bCal || !sCal || !tCal || ![...chainMaps, steerMap].every((m) => m.get(role)?.caliper?.id === bCal.id)) {
      return fail(`Brake caliper for wheel "${role}" disappeared or changed identity`);
    }
    let maxStepSpin = 0;
    for (let i = 1; i < straightChain.length; i++) {
      const prevCal = chainMaps[i - 1]!.get(role)!.caliper;
      const nextCal = chainMaps[i]!.get(role)!.caliper;
      if (!prevCal || !nextCal) continue;
      const calWorldBefore = quatMultiply(quatInverse(straightChain[i - 1]!.heroWorldQuat), prevCal.worldQuat);
      const calWorldAfter = quatMultiply(quatInverse(straightChain[i]!.heroWorldQuat), nextCal.worldQuat);
      maxStepSpin = Math.max(
        maxStepSpin,
        quatAngleRad(prevCal.localQuat, nextCal.localQuat),
        quatAngleRad(calWorldBefore, calWorldAfter),
      );
    }
    const baseHeroInv = quatInverse(baseline.heroWorldQuat);
    const totalSpinDelta = Math.max(
      maxStepSpin,
      quatAngleRad(bCal.localQuat, sCal.localQuat),
      quatAngleRad(quatMultiply(baseHeroInv, bCal.worldQuat), quatMultiply(straightHeroInv, sCal.worldQuat)),
    );
    caliperMaxSpinDeltaRad = Number(Math.max(caliperMaxSpinDeltaRad ?? 0, totalSpinDelta).toFixed(4));
    if (totalSpinDelta > 0.05) {
      return fail(
        `Brake caliper "${bCal.name}" (${role}) spun with the tire (${totalSpinDelta.toFixed(3)} rad > 0.05 rad); attach calipers to steer hub, not spin pivot`,
        { spinAngleDeltasRad: spinDeltas, frontSteerDeflectionRad, rearSteerDeflectionRad, caliperMaxSpinDeltaRad },
      );
    }
    if ((role === "fl" || role === "fr") && tCal) {
      const calSteerBefore = quatMultiply(straightHeroInv, sCal.worldQuat);
      const calSteerAfter = quatMultiply(steerHeroInv, tCal.worldQuat);
      const calSteerDelta = quatAngleRad(calSteerBefore, calSteerAfter);
      const follows = calSteerDelta >= 0.04;
      caliperSteerFollowsFront = caliperSteerFollowsFront === undefined ? follows : (caliperSteerFollowsFront && follows);
    }
  }
  if (caliperSteerFollowsFront === false) {
    return fail("Visible front brake calipers did not follow steering", { caliperSteerFollowsFront });
  }

  return {
    viewportId,
    wheelCount: 4,
    detectedRoles: ["fl", "fr", "rl", "rr"],
    usedFallbackOrAccentOnly: false,
    straightDisplacementMeters,
    spinAngleDeltasRad: spinDeltas,
    frontSteerDeflectionRad,
    rearSteerDeflectionRad,
    ...(caliperMaxSpinDeltaRad !== undefined ? { caliperMaxSpinDeltaRad } : {}),
    ...(caliperSteerFollowsFront !== undefined ? { caliperSteerFollowsFront } : {}),
    passed: true,
  };
}
