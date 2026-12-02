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
    ...(typeof record.heroClipped === "boolean" ? { heroClipped: record.heroClipped } : {}),
    ...(typeof record.worldLuminanceSpreadP95P10 === "number" && Number.isFinite(record.worldLuminanceSpreadP95P10)
      ? { worldLuminanceSpreadP95P10: Math.max(0, Math.min(1, record.worldLuminanceSpreadP95P10)) }
      : {}),
    ...(typeof record.heroLuminanceSpreadP95P10 === "number" && Number.isFinite(record.heroLuminanceSpreadP95P10)
      ? { heroLuminanceSpreadP95P10: Math.max(0, Math.min(1, record.heroLuminanceSpreadP95P10)) }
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

  const getRoleTag = (obj) => {
    let cur = obj;
    while (cur) {
      let tag = undefined;
      try {
        if (roleTags && typeof roleTags.get === "function") tag = roleTags.get(cur);
      } catch {}
      if (!tag && cur.userData) tag = cur.userData.pressmakeRole || cur.userData.role;
      if (typeof tag === "string" && tag.trim()) return tag.trim().toLowerCase();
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
  const VFX_ROLE_SET = new Set(["hud", "ui", "overlay", "vfx", "effect", "contact-shadow", "particle", "smoke", "flame", "spark", "trail", "decal", "beam", "sprite"]);
  const isVfx = (obj) =>
    VFX_ROLE_SET.has(getRoleTag(obj)) ||
    /\b(?:hud|ui|vfx|particle|smoke|spark|flame|beam|haze|glow|aura|trail|skid|plume|graffiti)\b/i.test(obj.name || "");
  const isOutline = (obj) =>
    Boolean(obj.userData && (obj.userData.pressmakeOutline === true || obj.userData.__pressmakeOutline === true || obj.userData.isOutline === true)) ||
    getRoleTag(obj) === "outline" ||
    /outline|ink[_-]?shell|silhouette[_-]?hull/i.test(obj.name || "");
  const LAMP_ROLE_SET = new Set(["lamp", "emissive", "headlight", "taillight", "beacon", "sign-bulb", "emissive-lamp"]);
  const WORLD_STRUCT_ROLE_SET = new Set(["hero", "road", "terrain", "ocean", "water"]);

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

  const classifyPrimitiveFingerprint = (geom, vCount, iCount, triCount, localBox, hasTex) => {
    const rawType = typeof geom.type === "string" ? geom.type : "";
    const aspect = normalizeAspectKey(localBox);
    if (KNOWN_PRIMITIVE_RE.test(rawType)) {
      const canonType = rawType.replace(/BufferGeometry$/i, "Geometry");
      return "prim:" + canonType + ":" + vCount + ":" + iCount + ":" + aspect;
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
      ((vCount === 20 || vCount === 108) && triCount === 36) ||
      ((vCount === 8 || vCount === 24) && (triCount === 12 || iCount === 36));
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
  const primitiveCounts = new Map();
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
          const isKnownPrimitive = KNOWN_PRIMITIVE_RE.test(typeof geom.type === "string" ? geom.type : "");
          const skipStructRole = !isKnownPrimitive && WORLD_STRUCT_ROLE_SET.has(role);
          if (!isHeroSubpart && !skipStructRole && !isPureBackSide && vCount > 0) {
            const hasTex = mats.some(hasActiveTexture);
            const fp = classifyPrimitiveFingerprint(geom, vCount, iCount, baseTris, localBox, hasTex);
            if (fp) {
              primitiveCounts.set(fp, (primitiveCounts.get(fp) || 0) + instances);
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

  let repeatedPrimitiveDressingInstances = 0;
  for (const count of primitiveCounts.values()) {
    if (count >= 4) repeatedPrimitiveDressingInstances += count;
  }

  const shadowMapEnabled = Boolean(renderer && renderer.shadowMap && renderer.shadowMap.enabled === true);

  // Measure hero projected width & clipping in camera frustum.
  let heroViewportWidthRatio = undefined;
  let heroClipped = undefined;
  let heroRegion;
  if (heroObject && isAncestryVisible(heroObject) && camera) {
    try {
      if (typeof heroObject.updateWorldMatrix === "function") heroObject.updateWorldMatrix(true, true);
      if (typeof camera.updateMatrixWorld === "function") camera.updateMatrixWorld(true);
      const proj = camera.projectionMatrix && camera.projectionMatrix.elements;
      const inv = camera.matrixWorldInverse && camera.matrixWorldInverse.elements;
      if (proj && proj.length === 16 && inv && inv.length === 16) {
        // Compute world AABB across visible meshes in heroObject.
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        const expandPoint = (x, y, z) => {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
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
          // Multiply column-major 4x4: vp = proj * inv
          const vp = new Float64Array(16);
          for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
              vp[c * 4 + r] =
                proj[0 * 4 + r] * inv[c * 4 + 0] +
                proj[1 * 4 + r] * inv[c * 4 + 1] +
                proj[2 * 4 + r] * inv[c * 4 + 2] +
                proj[3 * 4 + r] * inv[c * 4 + 3];
            }
          }
          let minNdcX = Infinity, maxNdcX = -Infinity;
          let minNdcY = Infinity, maxNdcY = -Infinity;
          let clipped = false;
          let inFrontCount = 0;
          const xs = [minX, maxX], ys = [minY, maxY], zs = [minZ, maxZ];
          for (let xi = 0; xi < 2; xi++) {
            for (let yi = 0; yi < 2; yi++) {
              for (let zi = 0; zi < 2; zi++) {
                const wx = xs[xi], wy = ys[yi], wz = zs[zi];
                const cx = vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12];
                const cy = vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13];
                const cz = vp[2] * wx + vp[6] * wy + vp[10] * wz + vp[14];
                const cw = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
                if (cw <= 1e-4) {
                  clipped = true;
                  continue;
                }
                inFrontCount += 1;
                const nx = cx / cw;
                const ny = cy / cw;
                const nz = cz / cw;
                if (nx < -1 || nx > 1 || ny < -1 || ny > 1 || nz < -1 || nz > 1) clipped = true;
                if (nx < minNdcX) minNdcX = nx;
                if (nx > maxNdcX) maxNdcX = nx;
                if (ny < minNdcY) minNdcY = ny;
                if (ny > maxNdcY) maxNdcY = ny;
              }
            }
          }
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
    ...(heroClipped !== undefined ? { heroClipped } : {}),
    ...(worldLuminanceSpreadP95P10 !== undefined ? { worldLuminanceSpreadP95P10 } : {}),
    ...(heroLuminanceSpreadP95P10 !== undefined ? { heroLuminanceSpreadP95P10 } : {}),
    defects: [],
  };
})()`;
