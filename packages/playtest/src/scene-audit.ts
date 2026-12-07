import {
  SceneAuditViewportReportSchema,
  normalizeSceneAuditViewportReport,
  type LookPresetId,
  type SceneAuditPolicy,
  type SceneAuditViewportReport,
  type ViewportId,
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
    ...(typeof record.cameraPitchDeg === "number" && Number.isFinite(record.cameraPitchDeg)
      ? { cameraPitchDeg: Math.max(-90, Math.min(90, record.cameraPitchDeg)) }
      : {}),
    defects: [],
  });
  if (!parsed.success) return undefined;
  return normalizeSceneAuditViewportReport(parsed.data, lookPreset, policy);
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
    Boolean(obj.userData && obj.userData.ignoreBounds === true) ||
    VFX_ROLE_SET.has(getRoleTag(obj)) ||
    /\b(?:hud|ui|vfx|particle|smoke|spark|flame|beam|haze|glow|aura|trail|skid|plume|graffiti|onomatopoeia|comic[_-]?popup)\b/i.test(obj.name || "");
  const isOutline = (obj) =>
    Boolean(obj.userData && (obj.userData.pressmakeOutline === true || obj.userData.__pressmakeOutline === true || obj.userData.isOutline === true)) ||
    getRoleTag(obj) === "outline" ||
    /outline|ink[_-]?shell|silhouette[_-]?hull/i.test(obj.name || "");
  const LAMP_ROLE_SET = new Set(["lamp", "emissive", "headlight", "taillight", "beacon", "sign-bulb", "emissive-lamp"]);
  const WORLD_STRUCT_ROLE_SET = new Set(["hero", "road", "terrain", "ocean", "water"]);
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

  const isSphericalShellGeometry = (pos) => {
    const arr = pos && pos.array;
    if (!arr || arr.length < 12) return false;
    const itemSize = pos.itemSize || 3;
    const count = Math.min(pos.count || Math.floor(arr.length / itemSize), Math.floor(arr.length / itemSize));
    if (count < 4 || count > 260) return false;
    const step = Math.max(1, Math.floor(count / 64));
    let cx = 0, cy = 0, cz = 0, n = 0;
    for (let i = 0; i < count; i += step) {
      const b = i * itemSize;
      cx += arr[b]; cy += arr[b + 1]; cz += arr[b + 2];
      n += 1;
    }
    if (n < 4) return false;
    cx /= n; cy /= n; cz /= n;
    let minR = Infinity, maxR = 0;
    for (let i = 0; i < count; i += step) {
      const b = i * itemSize;
      const r = Math.hypot(arr[b] - cx, arr[b + 1] - cy, arr[b + 2] - cz);
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
    }
    return maxR > 1e-5 && (maxR - minR) / maxR < 0.08;
  };

  const hasBoxTopology = (vCount, triCount) => (vCount === 8 || vCount === 24) && triCount === 12;
  const classifyPrimitiveFingerprint = (geom, vCount, iCount, triCount, localBox, hasTex) => {
    const rawType = typeof geom.type === "string" ? geom.type : "";
    const aspect = normalizeAspectKey(localBox);
    if (KNOWN_PRIMITIVE_RE.test(rawType)) {
      const canonType = rawType.replace(/BufferGeometry$/i, "Geometry");
      return "prim:" + canonType + ":" + vCount + ":" + iCount + ":" + aspect;
    }
    if (hasBoxTopology(vCount, triCount)) {
      return "prim:BoxGeometry:" + vCount + ":" + iCount + ":" + aspect;
    }
    // Catch renamed BufferGeometry copies of classic low-poly primitives (e.g. 12-vert icosahedron).
    const isExactPolyhedron =
      vCount === 12 ||
      (vCount === 60 && triCount === 20) ||
      ((vCount === 42 || vCount === 240) && triCount === 80) ||
      ((vCount === 162 || vCount === 960) && triCount === 320) ||
      ((vCount === 6 || vCount === 24) && triCount > 0 && triCount <= 8) ||
      ((vCount === 18 || vCount === 96) && triCount === 32) ||
      ((vCount === 4 || vCount === 12) && triCount > 0 && triCount <= 4) ||
      ((vCount === 20 || vCount === 108) && triCount === 36);
    if (isExactPolyhedron) {
      return "buf-poly:" + vCount + ":" + iCount + ":" + triCount + ":" + aspect;
    }
    const pos = geom.attributes && geom.attributes.position;
    if (vCount >= 4 && vCount <= 260 && triCount <= 320 && isSphericalShellGeometry(pos)) {
      return "buf-sphere:" + vCount + ":" + iCount + ":" + triCount + ":" + aspect;
    }
    if (!hasTex && vCount >= 4 && vCount <= 96 && triCount > 0 && triCount <= 128) {
      return "buf-lowpoly:" + vCount + ":" + iCount + ":" + triCount + ":" + aspect;
    }
    return null;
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
  const texturedStructuralPrimitiveCounts = new Map();
  const litMaterials = new Set();

  const visit = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (!isVisible(obj) || isVfx(obj)) return;

    const isShadowLight =
      obj.isDirectionalLight === true ||
      obj.isSpotLight === true ||
      obj.isPointLight === true ||
      /^(Directional|Spot|Point)Light$/i.test(obj.type || "");
    if (isShadowLight && obj.castShadow === true && (obj.intensity === undefined || obj.intensity > 0.01)) {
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

        for (const mat of mats) if (!isNonShadowMaterial(mat)) litMaterials.add(mat);
        const outline = isOutline(obj) || (mats.length > 0 && mats.every((m) => m.name === "PressMakeSmoothOutline"));
        if (!outline && hasCoastalKitAncestry(obj, mats)) {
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

        if (!outline && !isSkyOrCloud && !transparent) {
          if (obj.castShadow === true && !isPureBackSide) {
            visibleShadowCasterCount += 1;
          }
          if (obj.receiveShadow === true && !isPureBackSide && mats.some((m) => !isNonShadowMaterial(m))) {
            visibleShadowReceiverCount += 1;
          }

          const posAttr = geom.attributes && geom.attributes.position;
          const vCount = posAttr && typeof posAttr.count === "number" ? posAttr.count : 0;
          const iCount = geom.index && typeof geom.index.count === "number" ? geom.index.count : 0;
          const baseTris = iCount > 0 ? Math.floor(iCount / 3) : Math.floor(vCount / 3);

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

          const isHeroSubpart = heroNodes.has(obj) || role === "hero";
          if (!isHeroSubpart && !isPureBackSide && vCount > 0) {
            const hasTex = mats.some(hasActiveTexture);
            const fp = classifyPrimitiveFingerprint(geom, vCount, iCount, baseTris, localBox, hasTex);
            if (fp && !(fp.startsWith("buf-lowpoly:") && WORLD_STRUCT_ROLE_SET.has(role))) {
              const boxOrCylinder = /^prim:(?:Box|Cylinder)Geometry:/i.test(fp);
              let counts = primitiveCounts;
              if (boxOrCylinder && localBox) {
                const lengths = [localBox.maxX - localBox.minX, localBox.maxY - localBox.minY, localBox.maxZ - localBox.minZ];
                if (Math.min(...lengths) <= Math.max(...lengths) * 0.67) {
                  // Allow four-corner symmetry and textured beams/posts without exempting chunky blocks.
                  const fullyTexturedAndLit = mats.length > 0 &&
                    mats.every(m => !isNonShadowMaterial(m) && hasActiveTexture(m));
                  counts = fullyTexturedAndLit ? texturedStructuralPrimitiveCounts : structuralPrimitiveCounts;
                }
              }
              counts.set(fp, (counts.get(fp) || 0) + instances);
            }
          }
        }
      }
    }

    if (Array.isArray(obj.children)) {
      for (const child of obj.children) visit(child);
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
        (/^Box(?:Buffer)?Geometry$/i.test(geom.type || "") || ((vCount === 8 || vCount === 24) && tris === 12));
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
  for (const count of primitiveCounts.values()) {
    if (count >= 4) repeatedPrimitiveDressingInstances += count;
  }
  for (const count of structuralPrimitiveCounts.values()) {
    if (count >= 5) repeatedPrimitiveDressingInstances += count;
  }
  for (const count of texturedStructuralPrimitiveCounts.values()) {
    if (count >= 24) repeatedPrimitiveDressingInstances += count;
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
          cameraPitchDeg = Number(((Math.asin(sinPitch) * 180) / Math.PI).toFixed(2));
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
    } else if (cameraPitchDeg !== undefined && cameraPitchDeg >= 38) {
      cameraStyle = "top-down-arena";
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
          if (!node || !isVisible(node) || isVfx(node) || isOutline(node)) return;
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
