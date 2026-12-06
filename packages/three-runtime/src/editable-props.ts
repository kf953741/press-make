import * as THREE from "three";

export type RuntimeEditablePropGroup = "prop" | "camera" | "material" | "transform";
export type RuntimeEditablePropType = "number" | "boolean" | "string" | "color";
export type RuntimeEditApplyPolicy = "live" | "next_restart";
export type RuntimeEditablePropValue = string | number | boolean | null;

export interface RuntimeEditablePropSpec {
  readonly key: string;
  readonly label?: string;
  readonly group?: RuntimeEditablePropGroup;
  readonly type: RuntimeEditablePropType;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly options?: readonly string[];
  readonly defaultValue?: RuntimeEditablePropValue;
  readonly applyPolicy?: RuntimeEditApplyPolicy;
  readonly aliases?: readonly string[];
}

export interface RuntimeObjectPatchMeta {
  readonly documentRevision?: number;
  readonly operationId?: string;
  readonly applyPolicy?: RuntimeEditApplyPolicy;
}

export interface RuntimeObjectPatchAck {
  readonly ok: boolean;
  readonly operationId?: string;
  readonly appliedRevision: number;
  readonly entityId: string;
  readonly appliedProps: Record<string, RuntimeEditablePropValue>;
  readonly props: Record<string, RuntimeEditablePropValue>;
  readonly applyPolicy: RuntimeEditApplyPolicy;
  readonly error?: string;
}

export interface RuntimeEditableDocumentLike {
  readonly schemaVersion?: number;
  readonly cameraEntityId?: string;
  readonly artRecipeId?: string;
  readonly assetSlots?: readonly { readonly slotId: string; readonly adoptedPath: string; readonly adoptedHash: string }[];
  readonly entities?: readonly {
    readonly entityId?: string;
    readonly props?: Readonly<Record<string, unknown>>;
  }[];
  readonly entityPatchOverlay?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function roundNumber(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function snapToStep(value: number, min?: number, max?: number, step?: number): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

interface ColorMaterialLike {
  color?: THREE.Color;
  emissive?: THREE.Color;
  roughness?: number;
  metalness?: number;
  opacity?: number;
  transparent?: boolean;
  needsUpdate?: boolean;
}

export function collectObjectMaterials(root: THREE.Object3D): ColorMaterialLike[] {
  for (let node: THREE.Object3D | null = root; node; node = node.parent) {
    if (node.visible === false) return [];
  }
  const materials: ColorMaterialLike[] = [];
  const seen = new Set<unknown>();
  const visit = (node: THREE.Object3D): void => {
    // Skip hidden child subtrees (e.g. hidden victory crowns, aura meshes, or inactive VFX)
    // so they never hijack the primary body color/material of a character or prop.
    if (node.visible === false) return;
    const mesh = node as THREE.Mesh;
    if (mesh.isMesh && mesh.material) {
      const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of list) {
        if (!mat || seen.has(mat) || (mat as { visible?: boolean }).visible === false) continue;
        seen.add(mat);
        materials.push(mat as unknown as ColorMaterialLike);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  visit(root);
  return materials;
}

function colorToHex(color: THREE.Color | undefined): string | undefined {
  if (!color || typeof color.getHexString !== "function") return undefined;
  return `#${color.getHexString()}`;
}

export function extractObject3dEditableState(obj: THREE.Object3D): {
  editableProps: RuntimeEditablePropSpec[];
  props: Record<string, RuntimeEditablePropValue>;
} {
  const editableProps: RuntimeEditablePropSpec[] = [
    { key: "posX", label: "位置 X", group: "transform", type: "number", min: -200, max: 200, step: 0.1, unit: "m", applyPolicy: "live" },
    { key: "posY", label: "位置 Y", group: "transform", type: "number", min: -200, max: 200, step: 0.1, unit: "m", applyPolicy: "live" },
    { key: "posZ", label: "位置 Z", group: "transform", type: "number", min: -200, max: 200, step: 0.1, unit: "m", applyPolicy: "live" },
    { key: "rotY", label: "朝向角度", group: "transform", type: "number", min: -3.1416, max: 3.1416, step: 0.05, unit: "rad", applyPolicy: "live" },
    { key: "scale", label: "整体缩放", group: "transform", type: "number", min: 0.1, max: 10, step: 0.05, unit: "x", applyPolicy: "live" },
    { key: "visible", label: "可见性", group: "transform", type: "boolean", applyPolicy: "live" },
  ];

  const avgScale = (obj.scale.x + obj.scale.y + obj.scale.z) / 3;
  const props: Record<string, RuntimeEditablePropValue> = {
    posX: roundNumber(obj.position.x),
    posY: roundNumber(obj.position.y),
    posZ: roundNumber(obj.position.z),
    rotY: roundNumber(obj.rotation.y),
    scale: roundNumber(avgScale),
    visible: obj.visible,
  };

  const primaryMat = collectObjectMaterials(obj)[0];
  if (primaryMat) {
    const hex = colorToHex(primaryMat.color);
    if (hex) {
      editableProps.push({
        key: "color",
        label: "主材质颜色",
        group: "material",
        type: "color",
        applyPolicy: "live",
      });
      props.color = hex;
    }
    if (typeof primaryMat.roughness === "number" && Number.isFinite(primaryMat.roughness)) {
      editableProps.push({
        key: "roughness",
        label: "粗糙度",
        group: "material",
        type: "number",
        min: 0,
        max: 1,
        step: 0.05,
        applyPolicy: "live",
      });
      props.roughness = roundNumber(primaryMat.roughness);
    }
    if (typeof primaryMat.metalness === "number" && Number.isFinite(primaryMat.metalness)) {
      editableProps.push({
        key: "metalness",
        label: "金属度",
        group: "material",
        type: "number",
        min: 0,
        max: 1,
        step: 0.05,
        applyPolicy: "live",
      });
      props.metalness = roundNumber(primaryMat.metalness);
    }
    if (typeof primaryMat.opacity === "number" && Number.isFinite(primaryMat.opacity)) {
      editableProps.push({
        key: "opacity",
        label: "不透明度",
        group: "material",
        type: "number",
        min: 0.05,
        max: 1,
        step: 0.05,
        applyPolicy: "live",
      });
      props.opacity = roundNumber(primaryMat.opacity);
    }
    const emissiveHex = colorToHex(primaryMat.emissive);
    if (emissiveHex) {
      editableProps.push({
        key: "emissive",
        label: "自发光颜色",
        group: "material",
        type: "color",
        applyPolicy: "live",
      });
      props.emissive = emissiveHex;
    }
  }

  return { editableProps, props };
}

export function extractCameraEditableState(
  camera: THREE.PerspectiveCamera,
  extraSpecs: readonly RuntimeEditablePropSpec[] = [],
  extraProps: Readonly<Record<string, RuntimeEditablePropValue>> = {},
): {
  editableProps: RuntimeEditablePropSpec[];
  props: Record<string, RuntimeEditablePropValue>;
} {
  const defaults: RuntimeEditablePropSpec[] = [
    { key: "fov", label: "镜头视野角", group: "camera", type: "number", min: 20, max: 110, step: 1, unit: "deg", applyPolicy: "live" },
    { key: "posX", label: "镜头位置 X", group: "camera", type: "number", min: -200, max: 200, step: 0.2, unit: "m", applyPolicy: "live" },
    { key: "posY", label: "镜头高度", group: "camera", type: "number", min: 0.2, max: 120, step: 0.2, unit: "m", applyPolicy: "live" },
    { key: "posZ", label: "镜头距离", group: "camera", type: "number", min: -200, max: 200, step: 0.2, unit: "m", applyPolicy: "live" },
  ];
  const baseProps: Record<string, RuntimeEditablePropValue> = {
    fov: roundNumber(camera.fov, 2),
    posX: roundNumber(camera.position.x),
    posY: roundNumber(camera.position.y),
    posZ: roundNumber(camera.position.z),
  };
  return {
    editableProps: mergeEditablePropSpecs(extraSpecs, defaults),
    props: { ...baseProps, ...extraProps },
  };
}

export function mergeEditablePropSpecs(
  explicit: readonly RuntimeEditablePropSpec[] | undefined,
  defaults: readonly RuntimeEditablePropSpec[],
): RuntimeEditablePropSpec[] {
  const merged = new Map<string, RuntimeEditablePropSpec>();
  for (const spec of defaults) {
    merged.set(spec.key, {
      ...spec,
      ...(spec.options ? { options: [...spec.options] } : {}),
      ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
    });
  }
  for (const spec of explicit ?? []) {
    merged.set(spec.key, {
      ...spec,
      ...(spec.options ? { options: [...spec.options] } : {}),
      ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
    });
  }
  return [...merged.values()];
}

export function sanitizeRuntimePropPatch(
  rawPatch: Readonly<Record<string, unknown>>,
  specs: readonly RuntimeEditablePropSpec[],
): {
  clean: Record<string, RuntimeEditablePropValue>;
  rejectedKeys: string[];
  effectivePolicy: RuntimeEditApplyPolicy;
} {
  const specByKey = new Map(specs.map((spec) => [spec.key, spec]));
  const clean: Record<string, RuntimeEditablePropValue> = {};
  const rejectedKeys: string[] = [];
  let effectivePolicy: RuntimeEditApplyPolicy = "live";

  for (const [key, raw] of Object.entries(rawPatch)) {
    if (!key.trim() || FORBIDDEN_KEYS.has(key)) {
      rejectedKeys.push(key);
      continue;
    }
    const spec = specByKey.get(key);
    if (!spec) {
      rejectedKeys.push(key);
      continue;
    }
    if (spec.type === "boolean") {
      if (typeof raw !== "boolean") {
        rejectedKeys.push(key);
        continue;
      }
      clean[key] = raw;
    } else if (spec.type === "number") {
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        rejectedKeys.push(key);
        continue;
      }
      clean[key] = snapToStep(raw, spec.min, spec.max, spec.step);
    } else if (spec.type === "color") {
      if (typeof raw !== "string" || !HEX_COLOR_RE.test(raw.trim())) {
        rejectedKeys.push(key);
        continue;
      }
      clean[key] = raw.trim().toLowerCase();
    } else if (spec.type === "string") {
      if (typeof raw !== "string") {
        rejectedKeys.push(key);
        continue;
      }
      if (spec.options && spec.options.length > 0 && !spec.options.includes(raw)) {
        rejectedKeys.push(key);
        continue;
      }
      clean[key] = raw;
    } else {
      rejectedKeys.push(key);
      continue;
    }
    if (spec.applyPolicy === "next_restart") {
      effectivePolicy = "next_restart";
    }
  }

  return { clean, rejectedKeys, effectivePolicy };
}

export function applyObject3dEditablePatch(
  obj: THREE.Object3D,
  patch: Readonly<Record<string, RuntimeEditablePropValue>>,
): string[] {
  const applied: string[] = [];
  // A patch can reveal an object and edit its newly visible materials together.
  if (patch.visible === true) obj.visible = true;
  const materials = collectObjectMaterials(obj);

  if (typeof patch.posX === "number") {
    obj.position.x = patch.posX;
    applied.push("posX");
  }
  if (typeof patch.posY === "number") {
    obj.position.y = patch.posY;
    applied.push("posY");
  }
  if (typeof patch.posZ === "number") {
    obj.position.z = patch.posZ;
    applied.push("posZ");
  }
  if (typeof patch.rotY === "number") {
    obj.rotation.y = patch.rotY;
    applied.push("rotY");
  }
  if (typeof patch.scale === "number") {
    obj.scale.setScalar(patch.scale);
    applied.push("scale");
  }
  if (typeof patch.visible === "boolean") {
    obj.visible = patch.visible;
    applied.push("visible");
  }

  if (materials.length > 0) {
    if (typeof patch.color === "string") {
      for (const mat of materials) {
        if (mat.color && typeof mat.color.set === "function") {
          mat.color.set(patch.color);
          mat.needsUpdate = true;
        }
      }
      applied.push("color");
    }
    if (typeof patch.roughness === "number") {
      for (const mat of materials) {
        if (typeof mat.roughness === "number") {
          mat.roughness = patch.roughness;
          mat.needsUpdate = true;
        }
      }
      applied.push("roughness");
    }
    if (typeof patch.metalness === "number") {
      for (const mat of materials) {
        if (typeof mat.metalness === "number") {
          mat.metalness = patch.metalness;
          mat.needsUpdate = true;
        }
      }
      applied.push("metalness");
    }
    if (typeof patch.opacity === "number") {
      for (const mat of materials) {
        if (typeof mat.opacity === "number") {
          mat.opacity = patch.opacity;
          mat.transparent = patch.opacity < 0.999;
          mat.needsUpdate = true;
        }
      }
      applied.push("opacity");
    }
    if (typeof patch.emissive === "string") {
      for (const mat of materials) {
        if (mat.emissive && typeof mat.emissive.set === "function") {
          mat.emissive.set(patch.emissive);
          mat.needsUpdate = true;
        }
      }
      applied.push("emissive");
    }
  }

  if (applied.length > 0) {
    obj.updateMatrixWorld(true);
  }
  return applied;
}

export function applyCameraEditablePatch(
  camera: THREE.PerspectiveCamera,
  patch: Readonly<Record<string, RuntimeEditablePropValue>>,
): string[] {
  const applied: string[] = [];
  if (typeof patch.fov === "number") {
    camera.fov = patch.fov;
    camera.updateProjectionMatrix();
    applied.push("fov");
  }
  if (typeof patch.posX === "number") {
    camera.position.x = patch.posX;
    applied.push("posX");
  }
  if (typeof patch.posY === "number") {
    camera.position.y = patch.posY;
    applied.push("posY");
  }
  if (typeof patch.posZ === "number") {
    camera.position.z = patch.posZ;
    applied.push("posZ");
  }
  if (applied.length > 0) {
    camera.updateMatrixWorld(true);
  }
  return applied;
}

function isRuntimeEditablePrimitive(v: unknown): v is RuntimeEditablePropValue {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/**
 * Reads an embedded `<script id="pm-editable-document" type="application/json">` payload
 * injected by the Three.js engine builder when `src/editable-document.json` exists.
 */
export function readInitialEditableDocument(
  doc?: { getElementById(id: string): { textContent?: string | null } | null } | null,
): RuntimeEditableDocumentLike | null {
  const targetDoc =
    doc !== undefined
      ? doc
      : typeof globalThis !== "undefined" && "document" in globalThis
        ? ((globalThis as unknown as { document?: { getElementById?(id: string): { textContent?: string | null } | null } }).document ?? null)
        : null;
  if (!targetDoc || typeof targetDoc.getElementById !== "function") return null;
  const el = targetDoc.getElementById("pm-editable-document");
  const rawText = el?.textContent?.trim();
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { schemaVersion?: unknown }).schemaVersion !== 1) return null;
    return parsed as RuntimeEditableDocumentLike;
  } catch {
    return null;
  }
}

/**
 * Extracts merged per-entity prop overrides from a persisted `src/editable-document.json`
 * (`entityPatchOverlay` takes precedence over `entities[i].props`).
 */
export function extractInitialEntityOverrides(
  doc: RuntimeEditableDocumentLike | null | undefined,
): Map<string, Record<string, RuntimeEditablePropValue>> {
  const overrides = new Map<string, Record<string, RuntimeEditablePropValue>>();
  if (!doc || typeof doc !== "object" || doc.schemaVersion !== 1) return overrides;

  const merge = (entityId: string, rawProps: unknown) => {
    const id = entityId.trim();
    if (!id || FORBIDDEN_KEYS.has(id) || !rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return;
    const bag = overrides.get(id) ?? {};
    for (const key of Object.getOwnPropertyNames(rawProps)) {
      if (!key || FORBIDDEN_KEYS.has(key)) continue;
      const val = (rawProps as Record<string, unknown>)[key];
      if (isRuntimeEditablePrimitive(val)) bag[key] = val;
    }
    if (Object.keys(bag).length > 0) overrides.set(id, bag);
  };

  if (Array.isArray(doc.entities)) {
    for (const ent of doc.entities) {
      if (ent && typeof ent.entityId === "string" && ent.props) {
        merge(ent.entityId, ent.props);
      }
    }
  }
  if (doc.entityPatchOverlay && typeof doc.entityPatchOverlay === "object" && !Array.isArray(doc.entityPatchOverlay)) {
    for (const entityId of Object.getOwnPropertyNames(doc.entityPatchOverlay)) {
      if (FORBIDDEN_KEYS.has(entityId)) continue;
      merge(entityId, doc.entityPatchOverlay[entityId]);
    }
  }
  return overrides;
}
