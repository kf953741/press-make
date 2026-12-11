import { GameSnapshotSchema, type ExperienceProbe, type GameSnapshot, type PlaytestProfile, type UiCraftFrame, type ViewportId } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { replayControlDuration } from "./experience-replay.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  IN_PAGE_COLLECT_UI_CRAFT_FN,
  hasNonTrivialHintFocusOverlap,
  measurePrimaryControlPaint,
  type UiCraftActorRigDiagnostic,
  type UiCraftFighterBodySample,
  type UiCraftFighterProjection,
  type UiCraftHintPaintShape,
  type UiCraftHpFrameSample,
  type UiCraftOverlaySurface,
  type UiCraftRoundTimerElementSample,
  type UiCraftViewportInput,
} from "./ui-craft-audit.js";
import type { CssRectTuple } from "./ui-layout-audit.js";

export interface CapturedUiCraftFrame extends Omit<UiCraftFrame, "path"> {
  readonly png: Buffer;
}

interface ActorSample {
  readonly actorId: string;
  readonly height: number;
  readonly jointCount: number;
  readonly meshId?: string;
  readonly pose: readonly number[];
}

interface HudSample {
  readonly currentWidthRatio: number;
  readonly trailWidthRatio: number;
  readonly fillFromRight: boolean;
  readonly rect: CssRectTuple;
  readonly opposingBars: boolean;
  readonly opposingPortraits: boolean;
}

interface CraftDom {
  readonly probeDetected: boolean;
  readonly textSamples: NonNullable<UiCraftViewportInput["textSamples"]>;
  readonly primaryControls: NonNullable<UiCraftViewportInput["primaryControls"]>;
  readonly cardSurfaces?: NonNullable<UiCraftViewportInput["cardSurfaces"]>;
  readonly opaqueOverlays: readonly UiCraftOverlaySurface[];
  readonly cssSize: readonly [number, number];
}

interface PreHitCraftDom {
  readonly contentRectCss: CssRectTuple;
  readonly roundTimerElements: readonly UiCraftRoundTimerElementSample[];
  readonly firstActionHint: {
    readonly hintFound: boolean;
    readonly hintVisible: boolean;
    readonly possiblyOccluded: boolean;
    readonly hintShapes: readonly UiCraftHintPaintShape[];
  };
}

const readFighters = String.raw`((ids, measurePaint) => {
  const sceneProbe = window.__PRESSMAKE_SCENE_PROBE__;
  const entry = typeof sceneProbe === "function" ? sceneProbe() : sceneProbe?.scene ? sceneProbe : sceneProbe?.active;
  if (!entry || !window.__pmGetGameplayAuditContext?.(entry)) return null;
  const { scene, camera, renderer } = entry;
  const list = renderer.renderLists?.get(scene, 0);
  if (!list) return null;
  const drawn = new Set([...list.opaque, ...list.transparent, ...list.transmissive].map(item => item.object));
  const canvas = renderer.domElement.getBoundingClientRect();
  if (canvas.width < 1 || canvas.height < 1) return null;
  const vw = document.documentElement.clientWidth || innerWidth;
  const vh = document.documentElement.clientHeight || innerHeight;
  const contentLeft = Math.max(0, canvas.left), contentTop = Math.max(0, canvas.top);
  const contentRight = Math.min(vw, canvas.right), contentBottom = Math.min(vh, canvas.bottom);
  const contentRectCss = [contentLeft, contentTop, Math.max(0, contentRight - contentLeft), Math.max(0, contentBottom - contentTop)];
  const EXCLUDED_BODY_RE = /(?:^|[^a-z])(weapon|sword|blade|axe|spear|staff|shield|gun|rifle|pistol|bow|arrow|hammer|club|dagger|knife|katana|wand|mace|lance|vfx|fx|effect|aura|trail|slash|hit|spark|glow|beam|flame|fire|smoke|particle|shadow|blobshadow|collider|hitbox|hurtbox|bounds|debug|helper|socket|attachment|prop|pickup)(?:$|[^a-z])/i;
  const isExcludedBodyMesh = (mesh, root) => {
    for (let node = mesh; node && node !== root; node = node.parent) {
      const name = node.name?.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
      if (EXCLUDED_BODY_RE.test(name ?? "") || EXCLUDED_BODY_RE.test(entry.roleTags?.get(node) ?? "")) return true;
    }
    return false;
  };
  const projections = [], bodyProjections = [], rig = [];
  const bodies = new Map();
  for (const actorId of ids) {
    const root = scene.getObjectByName(actorId);
    if (!root || !root.visible) {
      bodyProjections.push({ actorId, clippedBodyRectCss: null, source: "missing", visible: false, excludedMeshCount: 0 });
      continue;
    }
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    const bodyBounds = [Infinity, Infinity, -Infinity, -Infinity];
    let skin = null;
    const bodyMeshes = [];
    let excludedMeshCount = 0;
    let height = 0;
    root.traverse((mesh) => {
      if (!drawn.has(mesh) || !mesh.geometry || !mesh.visible) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (!materials.some(m => m && m.visible && m.opacity >= 0.1)) return;
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      const { min, max } = mesh.geometry.boundingBox;
      height = Math.max(height, max.y - min.y);
      const point = min.clone();
      for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
        point.set(x, y, z).applyMatrix4(mesh.matrixWorld).project(camera);
        if (point.z < -1 || point.z > 1 || !Number.isFinite(point.x + point.y)) continue;
        const sx = canvas.left + (point.x + 1) * canvas.width / 2;
        const sy = canvas.top + (1 - point.y) * canvas.height / 2;
        bounds[0] = Math.min(bounds[0], sx); bounds[1] = Math.min(bounds[1], sy);
        bounds[2] = Math.max(bounds[2], sx); bounds[3] = Math.max(bounds[3], sy);
      }
      const attrs = mesh.geometry.attributes;
      const isSkinnedBodyCandidate = Boolean(
        mesh.isSkinnedMesh &&
        mesh.skeleton?.bones?.length >= 12 &&
        attrs.position?.count &&
        attrs.skinWeight &&
        attrs.skinIndex &&
        typeof mesh.getVertexPosition === "function"
      );
      if (mesh.isSkinnedMesh && mesh.skeleton?.bones?.length && attrs.position?.count && attrs.skinWeight && attrs.skinIndex &&
          (!skin || attrs.position.count > skin.geometry.attributes.position.count)) skin = mesh;
      if (measurePaint && isSkinnedBodyCandidate) {
        const opaqueBodyMaterial = materials.some(m => m && m.visible && m.colorWrite !== false &&
          m.opacity >= 0.5 && m.blending !== 2 && m.depthWrite !== false);
        if (!opaqueBodyMaterial || isExcludedBodyMesh(mesh, root)) {
          excludedMeshCount++;
        } else {
          bodyMeshes.push(mesh);
          const n = attrs.position.count;
          const samples = Math.min(256, n);
          const v = mesh.position.clone();
          for (let s = 0; s < samples; s++) {
            const idx = Math.floor(s * n / samples);
            const weight = attrs.skinWeight.getX(idx) + attrs.skinWeight.getY(idx) + attrs.skinWeight.getZ(idx) + attrs.skinWeight.getW(idx);
            if (!Number.isFinite(weight) || weight < 0.8) continue;
            mesh.getVertexPosition(idx, v);
            v.applyMatrix4(mesh.matrixWorld).project(camera);
            if (v.z < -1 || v.z > 1 || !Number.isFinite(v.x + v.y)) continue;
            const sx = canvas.left + (v.x + 1) * canvas.width / 2;
            const sy = canvas.top + (1 - v.y) * canvas.height / 2;
            bodyBounds[0] = Math.min(bodyBounds[0], sx); bodyBounds[1] = Math.min(bodyBounds[1], sy);
            bodyBounds[2] = Math.max(bodyBounds[2], sx); bodyBounds[3] = Math.max(bodyBounds[3], sy);
          }
        }
      } else if (measurePaint) {
        excludedMeshCount++;
      }
    });
    const bLeft = Math.max(contentLeft, bodyBounds[0]), bTop = Math.max(contentTop, bodyBounds[1]);
    const bRight = Math.min(contentRight, bodyBounds[2]), bBottom = Math.min(contentBottom, bodyBounds[3]);
    const hasBodyBounds = bodyMeshes.length > 0 && bRight - bLeft >= 2 && bBottom - bTop >= 2;
    if (hasBodyBounds) bodies.set(actorId, bodyMeshes);
    bodyProjections.push({
      actorId,
      clippedBodyRectCss: hasBodyBounds ? [bLeft, bTop, bRight - bLeft, bBottom - bTop] : null,
      source: bodyMeshes.length > 0 ? "skinned-body" : "missing",
      visible: false,
      excludedMeshCount,
    });
    const left = Math.max(contentLeft, bounds[0]), top = Math.max(contentTop, bounds[1]);
    const right = Math.min(contentRight, bounds[2]), bottom = Math.min(contentBottom, bounds[3]);
    if (right - left < 4 || bottom - top < 4) continue;
    projections.push({ actorId, rectCss: [left, top, right - left, bottom - top] });
    const pose = [];
    if (skin) {
      const attrs = skin.geometry.attributes;
      const n = attrs.position.count;
      const point = skin.position.clone();
      // A deformation sample is in mesh space. Root translation/rotation cannot move these vertices.
      for (let sample = 0; sample < Math.min(96, n); sample++) {
        const vertex = Math.floor(sample * n / Math.min(96, n));
        const weight = attrs.skinWeight.getX(vertex) + attrs.skinWeight.getY(vertex) + attrs.skinWeight.getZ(vertex) + attrs.skinWeight.getW(vertex);
        if (!Number.isFinite(weight) || weight < 0.8) continue;
        skin.getVertexPosition(vertex, point);
        pose.push(point.x, point.y, point.z);
      }
    }
    const meshId = skin ? skin.name + ":" + skin.geometry.attributes.position.count + ":" + skin.skeleton.bones.map(bone => bone.name).join("/") : undefined;
    rig.push({ actorId, height, jointCount: skin?.skeleton.bones.length ?? 0, meshId, pose });
  }
  // Compare real depth-tested scene paint at this unchanged tick. Hiding only body mesh
  // layers leaves attached weapons, particles, other actors and foreground geometry in place.
  if (bodies.size && renderer.isWebGLRenderer && typeof entry.createAuditRenderTarget === "function") {
    const scale = Math.min(1, 320 / Math.max(canvas.width, canvas.height));
    const target = entry.createAuditRenderTarget(Math.ceil(canvas.width * scale), Math.ceil(canvas.height * scale));
    if (target) {
      const previousTarget = renderer.getRenderTarget();
      const previousFace = renderer.getActiveCubeFace();
      const previousMip = renderer.getActiveMipmapLevel();
      const shadowMap = renderer.shadowMap;
      const { autoUpdate, needsUpdate } = shadowMap;
      const renderPixels = () => {
        renderer.setRenderTarget(target);
        renderer.clear();
        renderer.render(scene, camera);
        const pixels = new Uint8Array(4 * target.width * target.height);
        renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, pixels);
        return pixels;
      };
      try {
        shadowMap.autoUpdate = false;
        shadowMap.needsUpdate = false;
        const composed = renderPixels();
        const sx = canvas.width / target.width;
        const sy = canvas.height / target.height;
        for (const body of bodyProjections) {
          const meshes = bodies.get(body.actorId);
          if (!meshes || !body.clippedBodyRectCss) continue;
          const layers = meshes.map(mesh => mesh.layers.mask);
          let withoutBody;
          try {
            for (const mesh of meshes) mesh.layers.mask = 0;
            withoutBody = renderPixels();
          } finally {
            meshes.forEach((mesh, i) => { mesh.layers.mask = layers[i]; });
          }
          const [left, top, width, height] = body.clippedBodyRectCss;
          const x0 = Math.max(0, Math.floor((left - canvas.left) / sx));
          const x1 = Math.min(target.width, Math.ceil((left + width - canvas.left) / sx));
          const y0 = Math.max(0, Math.floor((top - canvas.top) / sy));
          const y1 = Math.min(target.height, Math.ceil((top + height - canvas.top) / sy));
          const paintedRows = [];
          let paintLeft = Infinity, paintRight = -Infinity;
          for (let y = y0; y < y1; y++) {
            let first = -1, last = -1, count = 0;
            for (let x = x0; x < x1; x++) {
              const i = 4 * ((target.height - 1 - y) * target.width + x);
              if (Math.max(
                Math.abs(composed[i] - withoutBody[i]),
                Math.abs(composed[i + 1] - withoutBody[i + 1]),
                Math.abs(composed[i + 2] - withoutBody[i + 2]),
                Math.abs(composed[i + 3] - withoutBody[i + 3]),
              ) < 12) continue;
              if (count++ === 0) first = x;
              last = x;
            }
            if (count < 2) continue;
            const rowLeft = Math.max(left, canvas.left + first * sx);
            const rowRight = Math.min(left + width, canvas.left + (last + 1) * sx);
            const rowTop = Math.max(top, canvas.top + y * sy);
            const rowBottom = Math.min(top + height, canvas.top + (y + 1) * sy);
            if (rowLeft >= rowRight || rowTop >= rowBottom) continue;
            paintedRows.push([rowLeft, rowTop, rowRight - rowLeft, rowBottom - rowTop]);
            paintLeft = Math.min(paintLeft, rowLeft);
            paintRight = Math.max(paintRight, rowRight);
          }
          body.paintedRowsCss = paintedRows;
          if (paintedRows.length > 0) {
            const first = paintedRows[0];
            const last = paintedRows[paintedRows.length - 1];
            body.clippedBodyRectCss = [paintLeft, first[1], paintRight - paintLeft, last[1] + last[3] - first[1]];
            body.visible = true;
          }
        }
      } finally {
        shadowMap.autoUpdate = autoUpdate;
        shadowMap.needsUpdate = needsUpdate;
        renderer.setRenderTarget(previousTarget, previousFace, previousMip);
        target.dispose();
      }
    }
  }
  return { projections, bodyProjections, rig, contentRectCss };
})`;

const readPreHitCraftDom = String.raw`(() => {
  const vw = document.documentElement.clientWidth || innerWidth;
  const vh = document.documentElement.clientHeight || innerHeight;
  const getStyle = (element, pseudo) => getComputedStyle(element, pseudo);
  const opacityOf = (element) => {
    let opacity = 1;
    for (let node = element; node; node = node.parentElement) {
      const st = getStyle(node);
      if (node.hidden || st.display === "none" || st.visibility !== "visible" || st.contentVisibility === "hidden") return 0;
      if (st.clipPath === "inset(50%)" || st.clip === "rect(0px, 0px, 0px, 0px)") return 0;
      opacity *= Number(st.opacity);
    }
    return opacity;
  };
  const clippedRect = (element, r = element.getBoundingClientRect()) => {
    let left = Math.max(0, r.left), top = Math.max(0, r.top);
    let right = Math.min(vw, r.right), bottom = Math.min(vh, r.bottom);
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const st = getStyle(parent);
      if (st.overflowX === "visible" && st.overflowY === "visible") continue;
      const p = parent.getBoundingClientRect();
      if (st.overflowX !== "visible") { left = Math.max(left, p.left); right = Math.min(right, p.right); }
      if (st.overflowY !== "visible") { top = Math.max(top, p.top); bottom = Math.min(bottom, p.bottom); }
    }
    return [left, top, Math.max(0, right - left), Math.max(0, bottom - top)];
  };
  const alpha = (color) => {
    if (!color || color === "transparent") return 0;
    const component = color.match(/\/\s*([\d.]+%?)\s*\)$/)?.[1] ?? color.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+%?)\)$/)?.[1];
    if (component === undefined) return 1;
    return parseFloat(component) / (component.endsWith("%") ? 100 : 1);
  };
  const checkVis = (el) =>
    opacityOf(el) > 0.05 &&
    (typeof el.checkVisibility !== "function" || el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }));

  // Resolve real gameplay content rect (scene probe canvas -> largest visible canvas -> viewport)
  let contentRectCss = [0, 0, vw, vh];
  const sceneProbe = window.__PRESSMAKE_SCENE_PROBE__;
  const probeEntry = typeof sceneProbe === "function" ? sceneProbe() : sceneProbe?.scene ? sceneProbe : sceneProbe?.active;
  const probeCanvas = probeEntry?.renderer?.domElement;
  const candidateCanvases = [
    ...(probeCanvas ? [probeCanvas] : []),
    ...Array.from(document.querySelectorAll("canvas")).slice(0, 8),
  ];
  let bestArea = 0;
  for (const canvas of candidateCanvases) {
    if (!checkVis(canvas)) continue;
    const cRect = clippedRect(canvas);
    const area = cRect[2] * cRect[3];
    if (cRect[2] >= 64 && cRect[3] >= 64 && area > bestArea) {
      bestArea = area;
      contentRectCss = cRect;
      if (canvas === probeCanvas) break;
    }
  }

  const hasPaintedGraphics = (root) => {
    for (const icon of [
      ...(root.localName === "img" ? [root] : []),
      ...Array.from(root.querySelectorAll("path, polygon, circle, rect, img")).slice(0, 24),
    ]) {
      if (!checkVis(icon)) continue;
      const r = clippedRect(icon);
      if (r[2] < 2 || r[3] < 2) continue;
      if (icon.localName === "img") {
        if (icon.complete && icon.naturalWidth > 0) return true;
        continue;
      }
      const st = getStyle(icon);
      if ((st.fill !== "none" && Number(st.fillOpacity) > 0.05 && alpha(st.fill) > 0.05) ||
          (st.stroke !== "none" && Number(st.strokeOpacity) > 0.05 && alpha(st.stroke) > 0.05)) return true;
    }
    return false;
  };
  const hasVisibleText = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    let count = 0;
    while ((node = walker.nextNode()) && count++ < 32) {
      const text = node.textContent?.trim();
      const parent = node.parentElement;
      if (!text || !parent || opacityOf(parent) <= 0.05 || alpha(getStyle(parent).color) <= 0.05) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const b = clippedRect(parent, range.getBoundingClientRect());
      if (b[2] >= 1 && b[3] >= 1) return true;
    }
    return false;
  };

  const roundTimerElements = Array.from(document.querySelectorAll('[data-pm-hud="round-timer"]')).slice(0, 12).map((el) => {
    const op = opacityOf(el);
    const visible = checkVis(el);
    const raw = el.getBoundingClientRect();
    const clipped = clippedRect(el, raw);
    const isClipped =
      raw.width < 4 || raw.height < 4 ||
      clipped[2] < raw.width - 1 || clipped[3] < raw.height - 1 ||
      el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 ||
      raw.left < contentRectCss[0] - 1 || raw.top < contentRectCss[1] - 1 ||
      raw.right > contentRectCss[0] + contentRectCss[2] + 1 || raw.bottom > contentRectCss[1] + contentRectCss[3] + 1;
    return {
      rectCss: [raw.left, raw.top, raw.width, raw.height],
      clippedRectCss: clipped,
      visible,
      clipped: isClipped,
      hasVisibleContent: visible && (hasVisibleText(el) || hasPaintedGraphics(el)),
      text: (el.textContent || "").trim().slice(0, 64),
      opacity: op,
    };
  });

  const hintRoots = Array.from(document.querySelectorAll("[data-pm-first-action-hint]")).slice(0, 6);
  const visibleHints = hintRoots.filter((el) => {
    if (!checkVis(el)) return false;
    const r = clippedRect(el);
    return r[2] >= 2 && r[3] >= 2;
  });
  const hintShapes = [];
  for (const root of visibleHints) {
    const rootTarget = (root.getAttribute("data-cue-id") || root.id || "first-action-hint").slice(0, 80);
    for (const el of [root, ...Array.from(root.querySelectorAll("*")).slice(0, 64)]) {
      if (hintShapes.length >= 64 || !checkVis(el)) continue;
      const r = clippedRect(el);
      if (r[2] < 2 || r[3] < 2) continue;
      const op = opacityOf(el);
      const st = getStyle(el);
      const tag = el.localName;
      if (tag === "svg" || tag === "img") {
        if (tag === "img" && (!el.complete || el.naturalWidth <= 0)) continue;
        if (tag === "svg") {
          const svgHasPaint = Array.from(el.querySelectorAll("path, polygon, circle, rect, line, polyline, ellipse")).slice(0, 24).some((shape) => {
            if (!checkVis(shape)) return false;
            const sr = clippedRect(shape);
            if (sr[2] < 1 || sr[3] < 1) return false;
            const sst = getStyle(shape);
            return (sst.fill !== "none" && Number(sst.fillOpacity) > 0.05 && alpha(sst.fill) > 0.05) ||
              (sst.stroke !== "none" && Number(sst.strokeOpacity) > 0.05 && alpha(sst.stroke) > 0.05);
          });
          if (!svgHasPaint) continue;
        }
        hintShapes.push({ kind: "icon", target: rootTarget, rectCss: r, opacity: op });
        continue;
      }
      const hasBg = alpha(st.backgroundColor) > 0.05 || (st.backgroundImage && st.backgroundImage !== "none");
      const hasBorder = (parseFloat(st.borderTopWidth) >= 1 && alpha(st.borderTopColor) > 0.05) ||
        (parseFloat(st.borderLeftWidth) >= 1 && alpha(st.borderLeftColor) > 0.05);
      if (hasBg || hasBorder) {
        hintShapes.push({ kind: "background", target: rootTarget, rectCss: r, opacity: op });
      }
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    let count = 0;
    while ((node = walker.nextNode()) && count++ < 32 && hintShapes.length < 64) {
      const text = node.textContent?.trim();
      const parent = node.parentElement;
      if (!text || !parent || opacityOf(parent) <= 0.05 || alpha(getStyle(parent).color) <= 0.05) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const b = clippedRect(parent, range.getBoundingClientRect());
      if (b[2] >= 2 && b[3] >= 2) {
        hintShapes.push({ kind: "text", target: rootTarget, rectCss: b, opacity: opacityOf(parent) });
      }
    }
  }
  let possiblyOccluded = false;
  if (visibleHints.length) {
    // Include non-interactive overlays in the hit stack without changing their paint.
    const hitProbe = document.createElement("style");
    hitProbe.textContent = "body * { pointer-events: auto !important; }";
    document.head.append(hitProbe);
    try {
      possiblyOccluded = visibleHints.some(root => {
        const [x, y, w, h] = clippedRect(root);
        for (const layer of document.elementsFromPoint(x + w / 2, y + h / 2)) {
          if (root.contains(layer)) return false;
          if (layer.contains(root) || !checkVis(layer)) continue;
          const st = getStyle(layer);
          if (alpha(st.backgroundColor) > 0.05 || st.backgroundImage !== "none" ||
              ["img", "canvas", "video", "svg"].includes(layer.localName)) return true;
        }
        return true;
      });
    } finally {
      hitProbe.remove();
    }
  }
  return {
    contentRectCss,
    roundTimerElements,
    firstActionHint: {
      hintFound: hintRoots.length > 0,
      hintVisible: visibleHints.length > 0,
      possiblyOccluded,
      hintShapes,
    },
  };
})()`;

const hideFirstActionHintOnly = `[data-pm-first-action-hint] {
  transition: none !important;
  visibility: hidden !important;
  opacity: 0 !important;
}`;
const timerSelector = '[data-pm-hud="round-timer"]';
const hideRoundTimerContent = `${timerSelector}, ${timerSelector} *, ${timerSelector}::before, ${timerSelector}::after,
${timerSelector} *::before, ${timerSelector} *::after {
  transition: none !important;
  -webkit-text-fill-color: transparent !important;
  -webkit-text-stroke-color: transparent !important;
  text-shadow: none !important;
}
svg${timerSelector}, img${timerSelector}, ${timerSelector} svg, ${timerSelector} img {
  transition: none !important;
  opacity: 0 !important;
}`;

const readFighterHud = String.raw`(defender => {
  const visible = el => {
    if (!el || typeof el.checkVisibility !== "function" || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
      r.right <= document.documentElement.clientWidth && r.bottom <= document.documentElement.clientHeight;
  };
  const label = (el) => el.getAttribute("data-pm-hp-bar");
  const bars = [...document.querySelectorAll("[data-pm-hp-bar]")].slice(0, 12).filter(visible);
  const oppositeSides = (elements) => {
    const side = el => { const r = el.getBoundingClientRect(); return r.left + r.width / 2 < innerWidth / 2; };
    return elements.some(side) && elements.some(el => !side(el));
  };
  const bar = bars.find(el => label(el) === defender);
  if (!bar) return null;
  const fill = [...bar.querySelectorAll("[data-pm-hp-fill]")].find(el => el.getAttribute("data-pm-hp-fill") === defender);
  const trail = [...bar.querySelectorAll("[data-pm-hp-trail]")].find(el => el.getAttribute("data-pm-hp-trail") === defender);
  const foreground = el => el?.checkVisibility?.({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  if (!foreground(fill) || !foreground(trail)) return null;
  const r = bar.getBoundingClientRect(), f = fill.getBoundingClientRect(), t = trail.getBoundingClientRect();
  const left = r.left + bar.clientLeft, top = r.top + bar.clientTop;
  const width = bar.clientWidth, height = bar.clientHeight;
  if (width < 12 || height < 3 || f.width > width + 1 || t.width > width + 1 || f.height < height * 0.5 || t.height < height * 0.5) return null;
  const fillFromRight = Math.abs(f.right - left - width) < 2 && Math.abs(f.left - left) >= 2;
  if (!(fillFromRight ? Math.abs(t.right - left - width) < 2 : Math.abs(f.left - left) < 2 && Math.abs(t.left - left) < 2)) return null;
  const portraits = [...document.querySelectorAll("[data-pm-fighter-portrait]")].slice(0, 12).filter(el =>
    visible(el) && [...el.querySelectorAll("img")].some(img => visible(img) && img.complete && img.naturalWidth > 0));
  return {
    currentWidthRatio: Math.min(1, f.width / width), trailWidthRatio: Math.min(1, t.width / width), fillFromRight,
    rect: [left, top, width, height],
    opposingBars: oppositeSides(bars) && new Set(bars.map(label)).size >= 2,
    opposingPortraits: oppositeSides(portraits) && new Set(portraits.map(el => el.getAttribute("data-pm-fighter-portrait"))).size >= 2,
  };
})`;

const titleWorldOnly = `(() => {
  const style = document.createElement('style');
  style.setAttribute('data-pm-title-capture', '');
  style.textContent = 'body * { visibility: hidden !important } body canvas { visibility: visible !important }';
  document.head.append(style);
})()`;
const finishTitleWorld = `document.head.querySelector('style[data-pm-title-capture]')?.remove()`;

/** Uses composition-only screenshots for UI craft. Pure-canvas credibility is scored independently. */
export async function collectUiCraftFrames(options: {
  readonly viewport: ViewportId;
  readonly profile: PlaytestProfile;
  readonly seed: number;
  readonly evaluate: (script: string) => Promise<unknown>;
  readonly capture: () => Promise<Buffer | undefined>;
  readonly startGameplay?: (() => Promise<void>) | undefined;
  readonly replayRepresentativeAction?: ((probe: ExperienceProbe) => Promise<void>) | undefined;
  readonly verifiedCombatInput?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ viewports: UiCraftViewportInput[]; frames: CapturedUiCraftFrame[] }> {
  const { evaluate, capture, viewport, profile } = options;
  const inputs: UiCraftViewportInput[] = [];
  const frames: CapturedUiCraftFrame[] = [];
  const result = { viewports: inputs, frames };
  const hook = "window.__PRESSMAKE__";
  const read = async () => GameSnapshotSchema.safeParse(await evaluate(hook + "?.getSnapshot?.()")).data;
  const sameFrame = (a: GameSnapshot, b: GameSnapshot | undefined) => b && a.seed === b.seed && a.sceneId === b.sceneId && a.tick === b.tick && a.phase === b.phase;
  const frame = async (role: UiCraftFrame["role"], state: GameSnapshot) => {
    const png = await capture();
    if (!png || !sameFrame(state, await read())) return undefined;
    const captured = { role, png, sha256Hex: sha256Hex(png), tick: state.tick, seed: state.seed, sceneId: state.sceneId };
    frames.push(captured);
    return captured;
  };
  const frameWithStyle = async (role: UiCraftFrame["role"], state: GameSnapshot, css: string) => {
    try {
      await evaluate(`(() => {
        const style = document.createElement("style");
        style.setAttribute("data-pm-craft-capture", "");
        style.textContent = ${JSON.stringify(css)};
        document.head.append(style);
      })()`);
      return await frame(role, state);
    } finally {
      await evaluate(`document.head.querySelector('style[data-pm-craft-capture]')?.remove()`).catch(() => {});
    }
  };
  const readDom = async () => await evaluate(IN_PAGE_COLLECT_UI_CRAFT_FN) as CraftDom | undefined;
  const domInput = (dom: CraftDom | undefined, shot: CapturedUiCraftFrame, phase: string): UiCraftViewportInput => ({
    viewportId: viewport, phase, tick: shot.tick, screenshotSha256Hex: shot.sha256Hex,
    ...(dom?.probeDetected
      ? {
          textSamples: dom.textSamples,
          primaryControls: measurePrimaryControlPaint(dom.primaryControls, shot.png, dom.cssSize),
          ...(dom.cardSurfaces?.length ? { cardSurfaces: dom.cardSurfaces } : {}),
        }
      : {}),
  });
  const config = profile.fighterUiEvidence;
  const rigRequired = profile.engineId === "three-3d";
  const readActors = (measurePaint = false) => evaluate(`${readFighters}(${JSON.stringify(config?.fighterIds ?? [])}, ${measurePaint})`) as
    Promise<{
      projections: UiCraftFighterProjection[];
      bodyProjections: UiCraftFighterBodySample[];
      rig: ActorSample[];
      contentRectCss: CssRectTuple;
    } | null>;
  const readPreHit = () => evaluate(readPreHitCraftDom) as Promise<PreHitCraftDom | undefined>;
  const automaticSupported = await evaluate(`typeof ${hook}?.setAutomaticStep === "function"`) === true;
  try {
    if (automaticSupported) await evaluate(`${hook}.setAutomaticStep(false)`);
    if (profile.uiCraftProfile !== "fighting-ui-v1") {
      const state = await read();
      if (state) {
        const dom = await readDom();
        const shot = await frame(state.phase === "menu" ? "title" : "before-hit", state);
        if (shot) inputs.push(domInput(dom, shot, state.phase));
      }
      return result;
    }
    await evaluate(`${hook}?.restart?.(${JSON.stringify(options.seed)}, false)`);
    const menu = await read();
    if (menu?.phase !== "menu" || menu.seed !== options.seed) return result;
    const titleDom = await readDom();
    const title = await frame("title", menu);
    if (!title) return result;
    const titleInput = domInput(titleDom, title, "menu");
    inputs.push(titleInput);
    if (config && titleDom?.probeDetected) {
      const projected = rigRequired ? (await readActors())?.projections : menu.objects.flatMap((obj) => {
        if (!config.fighterIds.includes(obj.objectId) || !obj.screenBounds) return [];
        const r = obj.screenBounds;
        return [{ actorId: obj.objectId, rectCss: [r.x * titleDom.cssSize[0], r.y * titleDom.cssSize[1], r.w * titleDom.cssSize[0], r.h * titleDom.cssSize[1]] as CssRectTuple }];
      });
      if (projected?.length === 2) {
        let world: CapturedUiCraftFrame | undefined;
        try {
          await evaluate(titleWorldOnly);
          world = await frame("title-world", menu);
        } finally {
          await evaluate(finishTitleWorld).catch(() => {});
        }
        if (world) inputs[0] = { ...titleInput, titleOcclusion: {
          viewportId: viewport, tick: menu.tick, screenshotSha256Hex: title.sha256Hex,
          fighters: projected, opaqueOverlays: titleDom.opaqueOverlays, cssSize: titleDom.cssSize,
          compositedPng: title.png, worldOnlyPng: world.png,
        } };
      }
    }
    if (!config || !options.startGameplay || !automaticSupported) return result;
    await options.startGameplay();
    const initial = await read();
    // Sample immediately at the paused round start, before any simulation tick or fade-out.
    if (initial?.phase !== "playing" || initial.tick !== menu.tick ||
        initial.seed !== menu.seed || initial.sceneId !== menu.sceneId) return result;
    const initialDom = await readDom();
    const preHitDom = await readPreHit();
    const beforeShot = await frame("before-hit", initial);
    if (!beforeShot) return result;
    const preHitActors = rigRequired && viewport !== "desktop" ? await readActors(true) : null;
    if (!sameFrame(initial, await read())) return result;
    const contentRectCss = preHitDom?.contentRectCss ?? preHitActors?.contentRectCss ?? (
      initialDom?.cssSize ? [0, 0, initialDom.cssSize[0], initialDom.cssSize[1]] as CssRectTuple : undefined
    );
    const timer = preHitDom?.roundTimerElements[0];
    const timerHiddenShot = viewport === "desktop" && preHitDom?.roundTimerElements.length === 1 &&
      timer?.visible && timer.hasVisibleContent && !timer.clipped
      ? await frameWithStyle("before-hit-no-timer", initial, hideRoundTimerContent)
      : undefined;
    const roundTimer = viewport === "desktop" && preHitDom && contentRectCss && initialDom?.cssSize
      ? {
          viewportId: viewport,
          contentRectCss,
          elements: preHitDom.roundTimerElements,
          tick: beforeShot.tick,
          screenshotSha256Hex: beforeShot.sha256Hex,
          pngBytes: beforeShot.png,
          ...(timerHiddenShot ? { timerContentHiddenPng: timerHiddenShot.png } : {}),
          cssSize: initialDom.cssSize,
        }
      : undefined;
    const portraitFighterHeight = viewport === "mobile" && contentRectCss && initialDom?.cssSize
      ? {
          viewportId: viewport,
          contentRectCss,
          fighters: preHitActors?.bodyProjections ?? [],
          opaqueOverlays: initialDom.opaqueOverlays,
          tick: beforeShot.tick,
          screenshotSha256Hex: beforeShot.sha256Hex,
          pngBytes: beforeShot.png,
          cssSize: initialDom.cssSize,
        }
      : undefined;
    let firstActionHint: UiCraftViewportInput["firstActionHint"];
    if ((viewport === "mobile" || viewport === "mobile-landscape") && preHitDom && contentRectCss && initialDom?.cssSize) {
      const paintedFocus: UiCraftFighterProjection[] = (preHitActors?.bodyProjections ?? []).flatMap((body) =>
        body.visible && body.clippedBodyRectCss ? [{ actorId: body.actorId, rectCss: body.clippedBodyRectCss }] : [],
      );
      const focusRects = paintedFocus.length === config.fighterIds.length ? paintedFocus : [];
      const compareHintPaint =
        preHitDom.firstActionHint.hintVisible &&
        focusRects.length > 0 &&
        (preHitDom.firstActionHint.possiblyOccluded ||
          hasNonTrivialHintFocusOverlap(preHitDom.firstActionHint.hintShapes, focusRects, contentRectCss));
      const noHintShot = compareHintPaint
        ? await frameWithStyle("before-hit-no-hint", initial, hideFirstActionHintOnly)
        : undefined;
      firstActionHint = {
        viewportId: viewport,
        contentRectCss,
        hintFound: preHitDom.firstActionHint.hintFound,
        hintVisible: preHitDom.firstActionHint.hintVisible,
        hintShapes: preHitDom.firstActionHint.hintShapes,
        focusRects,
        tick: beforeShot.tick,
        screenshotSha256Hex: beforeShot.sha256Hex,
        ...(compareHintPaint ? { compositedPng: beforeShot.png, cssSize: initialDom.cssSize } : {}),
        ...(noHintShot ? { hintHiddenPng: noHintShot.png } : {}),
      };
    }
    const playingInput: UiCraftViewportInput = {
      ...domInput(initialDom, beforeShot, "playing"),
      rigRequired,
      ...(roundTimer ? { roundTimer } : {}),
      ...(portraitFighterHeight ? { portraitFighterHeight } : {}),
      ...(firstActionHint ? { firstActionHint } : {}),
    };
    inputs.push(playingInput);
    const probe = profile.experienceProbe;
    const preset = profile.viewports.find((view) => view.id === viewport);
    const initialHp = initial.metrics[config.defenderHpMetric];
    if (!options.verifiedCombatInput || !options.replayRepresentativeAction || !probe || !preset || typeof initialHp !== "number") return result;
    const getHud = () => evaluate(`${readFighterHud}(${JSON.stringify(config.defenderHudId)})`) as Promise<HudSample | null>;
    const beforeHud = await getHud();
    const activePoses = new Map<number, ActorSample[]>();
    let hold: { state: GameSnapshot; shot: CapturedUiCraftFrame; hud: HudSample | null } | undefined;
    let settled: { state: GameSnapshot; shot: CapturedUiCraftFrame; hud: HudSample | null } | undefined;
    let replayActive = true;
    const replay = options.replayRepresentativeAction(probe).then(() => true, () => false).finally(() => { replayActive = false; });
    let lastState: GameSnapshot | undefined;
    try {
      const budget = Math.min(360, Math.ceil((replayControlDuration(probe, preset) + 700) / 16));
      for (let count = 0; count < budget; count++) {
        options.signal?.throwIfAborted();
        await evaluate(`${hook}.step(1)`);
        const active = await read();
        if (active?.phase !== "playing" || active.seed !== initial.seed || active.sceneId !== initial.sceneId || active.tick <= (lastState ?? initial).tick) break;
        lastState = active;
        const hp = active.metrics[config.defenderHpMetric];
        if (!hold && typeof hp === "number" && hp < initialHp) {
          const hud = await getHud();
          const shot = await frame("hold", active);
          if (shot) hold = { state: active, shot, hud };
        }
        if (hold && rigRequired && active.tick - hold.state.tick < 18 && (active.tick - hold.state.tick) % 3 === 0) {
          const actors = await readActors();
          if (actors?.rig.length === 2) activePoses.set(active.tick, actors.rig);
        }
        if (hold && !settled && active.tick - hold.state.tick >= 27) {
          const hud = await getHud();
          const shot = await frame("settled", active);
          if (shot) settled = { state: active, shot, hud };
        }
        if (settled && !replayActive) break;
        if (!hold && !replayActive) break;
        await evaluate("new Promise(resolve => setTimeout(resolve, 16))");
      }
    } finally {
      if (replayActive) await evaluate(`${hook}.setAutomaticStep(true)`).catch(() => {});
    }
    if (!(await replay) || !hold || !settled) return result;

    await evaluate(`${hook}.setAutomaticStep(false); ${hook}.restart(${JSON.stringify(options.seed)}, true); ${hook}.step(${hold.state.tick});`);
    const idle = await read();
    if (!idle || idle.tick !== hold.state.tick || idle.seed !== hold.state.seed || idle.sceneId !== hold.state.sceneId ||
        idle.metrics[config.defenderHpMetric] !== initialHp) return result;
    const sampleRig = new Map<string, UiCraftActorRigDiagnostic>();
    let idleTick = idle.tick;
    for (const [tick, activeActors] of activePoses) {
      if (tick > idleTick) await evaluate(`${hook}.step(${tick - idleTick})`);
      const comparison = await read();
      if (!comparison || comparison.tick !== tick || comparison.seed !== idle.seed || comparison.sceneId !== idle.sceneId) break;
      idleTick = tick;
      const idleActors = (await readActors())?.rig;
      for (const actor of activeActors) {
        const baseline = idleActors?.find((item) => item.actorId === actor.actorId);
        if (!baseline || baseline.meshId !== actor.meshId || baseline.pose.length !== actor.pose.length) continue;
        let deformation = 0;
        for (let i = 0; i + 2 < actor.pose.length; i += 3) {
          deformation = Math.max(deformation, Math.hypot(
            actor.pose[i]! - baseline.pose[i]!, actor.pose[i + 1]! - baseline.pose[i + 1]!, actor.pose[i + 2]! - baseline.pose[i + 2]!,
          ));
        }
        sampleRig.set(actor.actorId, {
          actorId: actor.actorId, role: "fighter", required: true, hasSkinBinding: Boolean(actor.meshId && actor.pose.length),
          jointCount: actor.jointCount, activeSource: actor.meshId ? "vertex-sampled" : "procedural-root",
          maxSkinnedVertexDisplacementRatio: Math.max(sampleRig.get(actor.actorId)?.maxSkinnedVertexDisplacementRatio ?? 0, deformation / Math.max(actor.height, 0.01)),
          tick: hold.shot.tick,
          screenshotSha256Hex: hold.shot.sha256Hex,
        });
      }
    }
    const toHpSample = (shot: CapturedUiCraftFrame, hud: HudSample | null): UiCraftHpFrameSample => {
      const css = initialDom?.cssSize;
      const decoded = decodeStandardPngRgba(shot.png);
      const hpBarRectPx = css && hud?.rect.map((value, i) => value * (i % 2 ? decoded.height / css[1] : decoded.width / css[0])) as CssRectTuple | undefined;
      return {
        tick: shot.tick, pngBytes: shot.png, screenshotSha256Hex: shot.sha256Hex,
        currentWidthRatio: hud?.currentWidthRatio ?? 0, trailWidthRatio: hud?.trailWidthRatio ?? 0,
        ...(hud ? { fillFromRight: hud.fillFromRight } : {}), ...(hpBarRectPx ? { hpBarRectPx } : {}),
      };
    };
    // Preserve pre-hit DOM tick & SHA on playingInput; bind hold/settled/rig individually by their own frame SHA.
    inputs[inputs.length - 1] = {
      ...playingInput,
      fighterHudTrace: {
        viewportId: viewport,
        hasOpposingHpBars: Boolean(beforeHud?.opposingBars && hold.hud?.opposingBars && settled.hud?.opposingBars),
        hasOpposingPortraits: Boolean(beforeHud?.opposingPortraits && hold.hud?.opposingPortraits && settled.hud?.opposingPortraits),
        beforeHit: toHpSample(beforeShot, beforeHud), holdFrame: toHpSample(hold.shot, hold.hud), settledFrame: toHpSample(settled.shot, settled.hud),
      },
      ...(sampleRig.size === 2 ? { actorRigDiagnostics: [...sampleRig.values()] } : {}),
    };
  } catch (error) {
    if (options.signal?.aborted || (error as Error).name === "AbortError") throw error;
    // Incomplete measurements keep the strict report unverified.
  } finally {
    if (automaticSupported) await evaluate(`${hook}.setAutomaticStep(true)`).catch(() => {});
  }
  return result;
}
