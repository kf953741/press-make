import * as THREE from "three";
import {
  resolveActorSockets,
  type ActorContractWithSocketMap,
} from "../socket-resolver.js";

export type PortraitCaptureSize = 128 | 256;

export type PortraitCaptureSource =
  | "override"
  | "head-socket"
  | "aabb-upper-body"
  | "silhouette-fallback";

export interface PortraitCaptureOptions {
  readonly renderer?: THREE.WebGLRenderer | null;
  readonly actor?: THREE.Object3D | null;
  readonly contract?: ActorContractWithSocketMap | null;
  readonly size?: PortraitCaptureSize;
  readonly assetHash?: string;
  readonly poseKey?: string;
  readonly poseClip?: THREE.AnimationClip;
  readonly poseTimeSeconds?: number;
  readonly lightKey?: string;
  readonly version?: string;
  /** Optional local/same-origin PNG or WebP portrait override URL (cross-origin rejected). */
  readonly overrideUrl?: string;
  /** Trusted page origin used to validate non-relative `overrideUrl`. */
  readonly allowedOrigin?: string;
  /** Optional AbortSignal to cancel stale captures during rapid actor/scene swaps. */
  readonly signal?: AbortSignal;
  /** Marks orientation as ambiguous so framing falls back to deterministic silhouette rather than back-of-head. */
  readonly ambiguousFacing?: boolean;
  /** Optional accent RGB for silhouette fallback rendering. */
  readonly silhouetteAccentRgb?: readonly [number, number, number];
}

export interface PortraitCaptureResult {
  readonly ok: boolean;
  readonly source: PortraitCaptureSource;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly cacheKey: string;
  readonly overrideUrl?: string;
  readonly durationMs: number;
  readonly fallbackReason?: string;
}

export interface PortraitCaptureCache {
  capture(options: PortraitCaptureOptions): PortraitCaptureResult;
  get(cacheKey: string): PortraitCaptureResult | undefined;
  evict(cacheKey: string): boolean;
  clear(): void;
  readonly size: number;
  readonly maxEntries: number;
  dispose(): void;
}

const DEFAULT_PORTRAIT_VERSION = "portrait-v1";
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_RELATIVE_IMAGE_RE = /^(?:\.{1,2}\/|\/)(?!\/)[^?#\s]+\.(?:png|webp)(?:\?[^#\s]*)?$/i;

/**
 * Validates an optional portrait override URL, allowing only local relative PNG/WebP paths,
 * inline PNG/WebP data URLs, or strict same-origin HTTP(S) PNG/WebP URLs.
 */
export function validatePortraitOverrideUrl(
  rawUrl: string | undefined,
  allowedOrigin?: string,
): { readonly valid: boolean; readonly url?: string; readonly reason?: string } {
  if (!rawUrl || !rawUrl.trim()) return { valid: false, reason: "empty" };
  const trimmed = rawUrl.trim();
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return { valid: true, url: trimmed };
  }
  if (SAFE_RELATIVE_IMAGE_RE.test(trimmed) && !/[\\\u0000-\u001f\u007f]/.test(trimmed)) {
    return { valid: true, url: trimmed };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { valid: false, reason: `Unsupported override URL scheme: ${parsed.protocol}` };
    }
    if (!allowedOrigin) {
      return { valid: false, reason: "Cross-origin portrait override rejected (no allowedOrigin)" };
    }
    const allowed = new URL(allowedOrigin);
    if (parsed.origin !== allowed.origin) {
      return { valid: false, reason: `Cross-origin portrait override rejected (${parsed.origin} !== ${allowed.origin})` };
    }
    if (!/\.(?:png|webp)$/i.test(parsed.pathname)) {
      return { valid: false, reason: "Portrait override must be PNG or WebP" };
    }
    return { valid: true, url: parsed.toString() };
  } catch {
    return { valid: false, reason: "Malformed portrait override URL" };
  }
}

export function buildPortraitCacheKey(opts: PortraitCaptureOptions): string {
  const size: PortraitCaptureSize = opts.size === 256 ? 256 : 128;
  return JSON.stringify([
    opts.assetHash?.trim() || opts.actor?.uuid || null,
    opts.poseKey?.trim() || "idle",
    opts.poseClip?.uuid ?? null,
    opts.poseTimeSeconds ?? 0,
    opts.lightKey?.trim() || "three-point",
    size,
    opts.version?.trim() || DEFAULT_PORTRAIT_VERSION,
    opts.overrideUrl?.trim() ?? null,
    opts.allowedOrigin ?? null,
    opts.ambiguousFacing === true,
    opts.contract?.facingYawDeg ?? null,
    opts.contract?.socketMap ?? null,
    opts.silhouetteAccentRgb ?? null,
    opts.renderer?.outputColorSpace ?? null,
  ]);
}

/**
 * Generates an original geometric bust silhouette RGBA bitmap as a deterministic zero-network fallback
 * when WebGL context is lost, geometry is missing, or facing is ambiguous.
 */
export function renderSilhouetteFallbackRgba(
  size: PortraitCaptureSize,
  accentRgb: readonly [number, number, number] = [200, 169, 110],
): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const cx = size * 0.5;
  const headCy = size * 0.36;
  const headRx = size * 0.17;
  const headRy = size * 0.2;
  const shCy = size * 0.92;
  const shRx = size * 0.38;
  const shRy = size * 0.34;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const hx = (x - cx) / headRx;
      const hy = (y - headCy) / headRy;
      const inHead = hx * hx + hy * hy <= 1;

      const sx = (x - cx) / shRx;
      const sy = (y - shCy) / shRy;
      const inShoulders = sx * sx + sy * sy <= 1 && y >= size * 0.54;

      const neckW = size * 0.08;
      const inNeck = Math.abs(x - cx) <= neckW && y >= size * 0.5 && y <= size * 0.65;

      if (inHead || inShoulders || inNeck) {
        const rim = x > cx ? Math.min(1, (x - cx) / (size * 0.32)) * 0.35 : 0;
        rgba[idx] = Math.min(255, Math.round(34 + accentRgb[0] * (0.28 + rim)));
        rgba[idx + 1] = Math.min(255, Math.round(38 + accentRgb[1] * (0.28 + rim)));
        rgba[idx + 2] = Math.min(255, Math.round(46 + accentRgb[2] * (0.28 + rim)));
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      }
    }
  }
  return rgba;
}

/**
 * Clones an actor hierarchy with independent SkinnedMesh bone bindings without cloning or ever
 * taking ownership of shared geometries, materials, or textures.
 */
function cloneActorWithIndependentSkeleton(source: THREE.Object3D, ownedSkeletons: Set<THREE.Skeleton>): THREE.Object3D {
  const sourceBones = new Map<THREE.Object3D, THREE.Object3D>();
  const clone = source.clone(true);

  const srcList: THREE.Object3D[] = [];
  const dstList: THREE.Object3D[] = [];
  source.traverse((obj) => srcList.push(obj));
  clone.traverse((obj) => dstList.push(obj));
  const len = Math.min(srcList.length, dstList.length);
  for (let i = 0; i < len; i++) {
    sourceBones.set(srcList[i]!, dstList[i]!);
  }

  for (let i = 0; i < len; i++) {
    const srcObj = srcList[i]!;
    const dstObj = dstList[i]!;
    if ((srcObj as THREE.SkinnedMesh).isSkinnedMesh && (dstObj as THREE.SkinnedMesh).isSkinnedMesh) {
      const srcSkinned = srcObj as THREE.SkinnedMesh;
      const dstSkinned = dstObj as THREE.SkinnedMesh;
      const srcSkeleton = srcSkinned.skeleton;
      if (srcSkeleton) {
        const mappedBones = srcSkeleton.bones.map((bone) => {
          const cloned = sourceBones.get(bone) as THREE.Bone | undefined;
          if (!cloned?.isBone) throw new Error("Portrait skeleton contains bones outside the actor hierarchy");
          return cloned;
        });
        const clonedInverses = srcSkeleton.boneInverses.map((m) => m.clone());
        const skeleton = new THREE.Skeleton(mappedBones, clonedInverses);
        ownedSkeletons.add(skeleton);
        dstSkinned.bind(skeleton, srcSkinned.bindMatrix.clone());
      }
    }
  }
  return clone;
}

function readStraightRgba(src: Uint8Array, width: number, height: number, outputColorSpace: string): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const color = new THREE.Color();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = ((height - 1 - y) * width + x) * 4;
      const j = (y * width + x) * 4;
      const alpha = src[i + 3]!;
      if (alpha === 0) continue;
      color.setRGB(src[i]! / alpha, src[i + 1]! / alpha, src[i + 2]! / alpha);
      THREE.ColorManagement.fromWorkingColorSpace(color, outputColorSpace);
      out[j] = Math.round(255 * THREE.MathUtils.clamp(color.r, 0, 1));
      out[j + 1] = Math.round(255 * THREE.MathUtils.clamp(color.g, 0, 1));
      out[j + 2] = Math.round(255 * THREE.MathUtils.clamp(color.b, 0, 1));
      out[j + 3] = alpha;
    }
  }
  return out;
}

function hasAnyRenderableMesh(root: THREE.Object3D): boolean {
  let found = false;
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) found = true;
  });
  return found;
}

function checkMaterialMissingTexture(root: THREE.Object3D): boolean {
  let missingTexture = false;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      const map = (mat as THREE.MeshStandardMaterial).map;
      if (map && (map.image === undefined || map.image === null)) {
        missingTexture = true;
      }
    }
  });
  return missingTexture;
}

/**
 * Isolated offscreen Three.js bust portrait capture targeting `portraitAim` or `head` socket
 * (with AABB upper-body fallback and deterministic RGBA silhouette fallback).
 * Strictly restores ALL WebGLRenderer state inside `finally` and never disposes shared fighter textures.
 */
export function captureActorPortrait(
  options: PortraitCaptureOptions,
): PortraitCaptureResult {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const size: PortraitCaptureSize = options.size === 256 ? 256 : 128;
  const cacheKey = buildPortraitCacheKey(options);
  const elapsedMs = () =>
    Number(((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt).toFixed(2));
  const fallback = (fallbackReason: string, ok = true): PortraitCaptureResult => ({
    ok, source: "silhouette-fallback", width: size, height: size,
    rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
    cacheKey, durationMs: elapsedMs(), fallbackReason,
  });

  if (options.signal?.aborted) {
    return {
      ok: false,
      source: "silhouette-fallback",
      width: size,
      height: size,
      rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
      cacheKey,
      durationMs: elapsedMs(),
      fallbackReason: "CAPTURE_ABORTED",
    };
  }

  if (options.overrideUrl !== undefined) {
    const validated = validatePortraitOverrideUrl(options.overrideUrl, options.allowedOrigin);
    if (!validated.valid) {
      return {
        ok: false,
        source: "silhouette-fallback",
        width: size,
        height: size,
        rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
        cacheKey,
        durationMs: elapsedMs(),
        fallbackReason: validated.reason ?? "INVALID_OVERRIDE_URL",
      };
    }
    return {
      ok: true,
      source: "override",
      width: size,
      height: size,
      rgba: new Uint8Array(0),
      cacheKey,
      overrideUrl: validated.url!,
      durationMs: elapsedMs(),
    };
  }

  const renderer = options.renderer ?? null;
  const actor = options.actor ?? null;

  if (!actor || !hasAnyRenderableMesh(actor)) {
    return {
      ok: true,
      source: "silhouette-fallback",
      width: size,
      height: size,
      rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
      cacheKey,
      durationMs: elapsedMs(),
      fallbackReason: "NO_RENDERABLE_MESH",
    };
  }

  if (options.ambiguousFacing) {
    return {
      ok: true,
      source: "silhouette-fallback",
      width: size,
      height: size,
      rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
      cacheKey,
      durationMs: elapsedMs(),
      fallbackReason: "AMBIGUOUS_FACING",
    };
  }

  if (!renderer) {
    return {
      ok: true,
      source: "silhouette-fallback",
      width: size,
      height: size,
      rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
      cacheKey,
      durationMs: elapsedMs(),
      fallbackReason: "NO_RENDERER",
    };
  }

  const gl = typeof renderer.getContext === "function" ? renderer.getContext() : null;
  if (gl && typeof gl.isContextLost === "function" && gl.isContextLost()) {
    return {
      ok: true,
      source: "silhouette-fallback",
      width: size,
      height: size,
      rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
      cacheKey,
      durationMs: elapsedMs(),
      fallbackReason: "WEBGL_CONTEXT_LOST",
    };
  }

  const ownedSkeletons = new Set<THREE.Skeleton>();
  let clonedActor: THREE.Object3D;
  try {
    clonedActor = cloneActorWithIndependentSkeleton(actor, ownedSkeletons);
  } catch (error) {
    for (const skeleton of ownedSkeletons) skeleton.dispose();
    return fallback(`CLONE_ERROR:${String(error)}`);
  }
  if (options.poseClip) {
    const mixer = new THREE.AnimationMixer(clonedActor);
    mixer.clipAction(options.poseClip).setLoop(THREE.LoopOnce, 1).play();
    mixer.setTime(THREE.MathUtils.clamp(options.poseTimeSeconds ?? 0, 0, Math.max(0, options.poseClip.duration - 1e-6)));
  }
  clonedActor.position.set(0, 0, 0);
  clonedActor.rotation.set(0, 0, 0);
  clonedActor.updateMatrixWorld(true);

  const missingTexWarning = checkMaterialMissingTexture(clonedActor);
  let authorAim: THREE.Object3D | undefined;
  clonedActor.traverse((node) => {
    if (/^(?:(?:Socket|Mount|Anchor)[_.-]+)?portrait[_.-]?aim$/i.test(node.name)) authorAim ??= node;
  });
  const resolver = resolveActorSockets(clonedActor, {
    ...(options.contract ? { contract: options.contract } : {}),
    applyContractFacingYaw: true,
    ...(!options.contract?.socketMap?.portraitAim && authorAim ? { explicitSockets: { portraitAim: authorAim } } : {}),
  });

  const portraitAimInfo = resolver.getSocketInfo("portraitAim");
  const headInfo = resolver.getSocketInfo("head");
  const chestPos = resolver.getSocketWorldPosition("chest");
  const headPos = resolver.getSocketWorldPosition("head");
  const aim = portraitAimInfo && portraitAimInfo.source !== "aabb-anchor" ? resolver.getSocketWorldTransform("portraitAim") : null;
  const hasRealHeadSocket = headInfo && headInfo.source !== "aabb-anchor";

  const bounds = new THREE.Box3().setFromObject(clonedActor);
  const boxSize = new THREE.Vector3();
  const boxCenter = new THREE.Vector3();
  bounds.getSize(boxSize);
  bounds.getCenter(boxCenter);

  if (!Number.isFinite(boxSize.y) || boxSize.y <= 1e-4) {
    resolver.dispose();
    for (const skeleton of ownedSkeletons) skeleton.dispose();
    return fallback("DEGENERATE_BOUNDS");
  }

  const source: PortraitCaptureSource = aim || hasRealHeadSocket ? "head-socket" : "aabb-upper-body";
  const focusTarget = new THREE.Vector3();
  let bustHeight = boxSize.y * 0.34;

  if (hasRealHeadSocket && headPos) {
    focusTarget.copy(headPos);
    if (chestPos) {
      focusTarget.y = headPos.y * 0.78 + chestPos.y * 0.22;
      bustHeight = Math.max(boxSize.y * 0.24, Math.abs(headPos.y - chestPos.y) * 1.65);
    }
  } else {
    focusTarget.set(boxCenter.x, bounds.min.y + boxSize.y * 0.8, boxCenter.z);
    bustHeight = Math.max(0.25, boxSize.y * 0.34);
  }
  if (aim) focusTarget.copy(aim.position);

  const portraitScene = new THREE.Scene();
  portraitScene.add(clonedActor);

  const ambient = new THREE.AmbientLight(0xffffff, 0.72);
  const keyLight = new THREE.DirectionalLight(0xfff4e0, 1.35);
  keyLight.position.set(1.6, 2.2, 2.6);
  const rimLight = new THREE.DirectionalLight(0x9bd4ff, 0.85);
  rimLight.position.set(-1.8, 1.6, -2.0);
  portraitScene.add(ambient, keyLight, rimLight);

  const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 50);
  const halfFovRad = THREE.MathUtils.degToRad(camera.fov * 0.5);
  const dist = Math.max(0.45, (bustHeight * 0.72) / Math.tan(halfFovRad));
  const viewOffset = new THREE.Vector3(dist * 0.24, bustHeight * 0.06, dist * 0.97);
  if (aim) viewOffset.applyQuaternion(aim.quaternion);
  else if (options.contract?.facingYawDeg) viewOffset.applyAxisAngle(new THREE.Vector3(0, 1, 0), -THREE.MathUtils.degToRad(options.contract.facingYawDeg));
  camera.position.copy(focusTarget).add(viewOffset);
  camera.lookAt(focusTarget);
  camera.updateMatrixWorld(true);

  const rt = new THREE.WebGLRenderTarget(size, size, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: true,
    stencilBuffer: false,
  });

  const prevTarget = renderer.getRenderTarget();
  const prevFace = renderer.getActiveCubeFace?.() ?? 0;
  const prevMip = renderer.getActiveMipmapLevel?.() ?? 0;
  const prevViewport = renderer.getCurrentViewport?.(new THREE.Vector4());
  const actualScissor = gl?.getParameter?.(gl.SCISSOR_BOX) as Int32Array | undefined;
  const prevScissorTest = gl?.isEnabled?.(gl.SCISSOR_TEST);
  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();
  const prevAutoClear = renderer.autoClear;
  const prevXrEnabled = renderer.xr?.enabled;
  const prevToneMapping = renderer.toneMapping;
  const prevToneMappingExposure = renderer.toneMappingExposure;
  const prevOutputColorSpace = renderer.outputColorSpace;

  try {
    if (options.signal?.aborted) {
      return {
        ok: false,
        source: "silhouette-fallback",
        width: size,
        height: size,
        rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
        cacheKey,
        durationMs: elapsedMs(),
        fallbackReason: "CAPTURE_ABORTED",
      };
    }

    if (renderer.xr) renderer.xr.enabled = false;
    renderer.setRenderTarget(rt);
    renderer.autoClear = true;
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    renderer.render(portraitScene, camera);

    const rawPixels = new Uint8Array(size * size * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, size, size, rawPixels);

    if (options.signal?.aborted) {
      return {
        ok: false,
        source: "silhouette-fallback",
        width: size,
        height: size,
        rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
        cacheKey,
        durationMs: elapsedMs(),
        fallbackReason: "CAPTURE_ABORTED_AFTER_READBACK",
      };
    }

    if (!rawPixels.some((alpha, index) => index % 4 === 3 && alpha > 8)) return fallback("EMPTY_RENDER_READBACK");
    const rgba = readStraightRgba(rawPixels, size, size, prevOutputColorSpace);
    return {
      ok: true,
      source,
      width: size,
      height: size,
      rgba,
      cacheKey,
      durationMs: elapsedMs(),
      ...(missingTexWarning ? { fallbackReason: "MISSING_SOURCE_TEXTURE_WARNING" } : {}),
    };
  } catch (err) {
    return {
      ok: true,
      source: "silhouette-fallback",
      width: size,
      height: size,
      rgba: renderSilhouetteFallbackRgba(size, options.silhouetteAccentRgb),
      cacheKey,
      durationMs: elapsedMs(),
      fallbackReason: `RENDER_READBACK_ERROR:${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      // setRenderTarget restores the backing target's viewport and scissor without scaling them by the display DPR.
      // Preserve caller overrides applied after binding that target, too.
      const targetViewport = prevTarget?.viewport.clone();
      const targetScissor = prevTarget?.scissor.clone();
      const targetScissorTest = prevTarget?.scissorTest;
      try {
        if (prevTarget && prevViewport) prevTarget.viewport.copy(prevViewport);
        if (prevTarget && actualScissor?.length === 4) prevTarget.scissor.fromArray(Array.from(actualScissor));
        if (prevTarget && prevScissorTest !== undefined) prevTarget.scissorTest = prevScissorTest;
        renderer.setRenderTarget(prevTarget, prevFace, prevMip);
      } finally {
        if (prevTarget && targetViewport && targetScissor) {
          prevTarget.viewport.copy(targetViewport);
          prevTarget.scissor.copy(targetScissor);
          prevTarget.scissorTest = targetScissorTest!;
        }
      }
    } finally {
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.autoClear = prevAutoClear;
      if (renderer.xr && prevXrEnabled !== undefined) renderer.xr.enabled = prevXrEnabled;
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevToneMappingExposure;
      if (renderer.outputColorSpace !== prevOutputColorSpace) renderer.outputColorSpace = prevOutputColorSpace;
      rt.dispose();
      resolver.dispose();
      portraitScene.clear();
      for (const skeleton of ownedSkeletons) skeleton.dispose();
    }
  }
}

/**
 * Bounded LRU portrait capture cache keyed by `(assetHash, poseKey, lightKey, size, version)`.
 */
export function createPortraitCaptureCache(opts: { readonly maxEntries?: number } = {}): PortraitCaptureCache {
  const maxEntries = Math.max(1, Math.min(64, Number.isFinite(opts.maxEntries) ? Math.round(opts.maxEntries!) : 16));
  const entries = new Map<string, PortraitCaptureResult>();

  return {
    capture(captureOpts: PortraitCaptureOptions): PortraitCaptureResult {
      const key = buildPortraitCacheKey(captureOpts);
      const cached = entries.get(key);
      if (cached && !captureOpts.signal?.aborted) {
        entries.delete(key);
        entries.set(key, cached);
        return cached;
      }
      const result = captureActorPortrait(captureOpts);
      if (result.ok && result.source !== "silhouette-fallback" && !captureOpts.signal?.aborted) {
        if (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entries.set(key, result);
      }
      return result;
    },
    get(cacheKey: string) {
      const hit = entries.get(cacheKey);
      if (hit) {
        entries.delete(cacheKey);
        entries.set(cacheKey, hit);
      }
      return hit;
    },
    evict(cacheKey: string) {
      return entries.delete(cacheKey);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
    maxEntries,
    dispose() {
      entries.clear();
    },
  };
}
