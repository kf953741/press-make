/**
 * Lazy-loaded Three.js WebGL PBR GLB viewer bundle for Press Make Workbench.
 *
 * Security & CSP invariants:
 * - Workbench CSP sets `connect-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'`,
 *   `img-src 'self' data: blob:`.
 * - NEVER calls `fetch()`, `GLTFLoader.load()`, or `new Worker()`, and NEVER uses Three's default
 *   `ImageBitmapLoader` (which calls `fetch(blobUrl)` and fails under `connect-src 'none'`).
 * - Decodes embedded GLB image bytes (PNG/JPEG/WebP) via `Blob -> URL.createObjectURL -> new Image()`
 *   (`img-src blob:`), revoking the object URL immediately in `onload`/`onerror`.
 * - Decodes `KHR_draco_mesh_compression` & `EXT_meshopt_compression` on the main thread via
 *   bundled inline WASM decoders with ZERO Web Workers and ZERO network requests.
 * - Rejects any external `http:`/`https:`/relative URI in GLB images or buffers.
 */

import * as THREE from "three";
import { InlineDracoLoader } from "@pressmake/three-runtime/draco-decoder";
import { MAX_DRACO_OUTPUT_BYTES } from "@pressmake/three-runtime/draco-wasm";
import {
  GLTFLoader,
  type GLTF,
  type GLTFLoaderPlugin,
  type GLTFParser,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import {
  GLB_WEBGL_GLOBAL_KEY,
  MAX_GLB_VIEWER_BYTES,
  decodeBase64ToBytes,
  decodeGlbDataUrl,
  glbMetadataFromRoot,
  preflightGlbForViewer,
  type GlbAnimationClipInfo,
  type GlbLightingPreset,
  type GlbViewerSceneInfo,
  type GlbViewerMetadata,
  type GlbWebGlBundleApi,
  type GlbWebGlViewer,
  type GlbWebGlViewerCallbacks,
} from "./glb-viewer.js";

const OFFLINE_CSP_TEXTURE_PLUGIN_NAME = "PRESSMAKE_offline_csp_textures";

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/avif",
  "image/gif",
  "image/bmp",
]);

const GLTF_MAG_FILTERS: Record<number, THREE.MagnificationTextureFilter> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
};

const GLTF_MIN_FILTERS: Record<number, THREE.MinificationTextureFilter> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9985: THREE.LinearMipmapNearestFilter,
  9986: THREE.NearestMipmapLinearFilter,
  9987: THREE.LinearMipmapLinearFilter,
};

const GLTF_WRAPPINGS: Record<number, THREE.Wrapping> = {
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
  10497: THREE.RepeatWrapping,
};

const MATERIAL_TEXTURE_SLOTS = [
  "map",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
  "emissiveMap",
  "aoMap",
  "alphaMap",
  "bumpMap",
  "displacementMap",
  "lightMap",
  "envMap",
  "clearcoatMap",
  "clearcoatRoughnessMap",
  "clearcoatNormalMap",
  "sheenColorMap",
  "sheenRoughnessMap",
  "specularIntensityMap",
  "specularColorMap",
  "transmissionMap",
  "thicknessMap",
  "iridescenceMap",
  "iridescenceThicknessMap",
  "anisotropyMap",
  "gradientMap",
  "matcap",
] as const;

interface LightingPresetSpec {
  backgroundHex: number;
  exposure: number;
  environmentIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  keyColor: number;
  keyIntensity: number;
  keyPos: [number, number, number];
  fillColor: number;
  fillIntensity: number;
  fillPos: [number, number, number];
  rimColor: number;
  rimIntensity: number;
  rimPos: [number, number, number];
}

const LIGHTING_PRESETS: Record<GlbLightingPreset, LightingPresetSpec> = {
  studio: {
    backgroundHex: 0x121826,
    exposure: 1.05,
    environmentIntensity: 0.9,
    hemiSky: 0xdce8ff,
    hemiGround: 0x1e2433,
    hemiIntensity: 0.65,
    keyColor: 0xffffff,
    keyIntensity: 1.8,
    keyPos: [4, 7, 5],
    fillColor: 0xa5c8ff,
    fillIntensity: 0.7,
    fillPos: [-5, 3, -2],
    rimColor: 0x7dd3fc,
    rimIntensity: 0.9,
    rimPos: [-2, 4, -6],
  },
  warm: {
    backgroundHex: 0x1c1614,
    exposure: 1.08,
    environmentIntensity: 0.78,
    hemiSky: 0xffe8cc,
    hemiGround: 0x2c1f1a,
    hemiIntensity: 0.6,
    keyColor: 0xffd9a8,
    keyIntensity: 2.1,
    keyPos: [5, 6.5, 4],
    fillColor: 0xf59e0b,
    fillIntensity: 0.45,
    fillPos: [-4, 2.5, -2],
    rimColor: 0xfde68a,
    rimIntensity: 0.8,
    rimPos: [-2, 4, -5.5],
  },
  neutral: {
    backgroundHex: 0x1b1e24,
    exposure: 1.0,
    environmentIntensity: 1.0,
    hemiSky: 0xffffff,
    hemiGround: 0x3b3f47,
    hemiIntensity: 0.75,
    keyColor: 0xf8fafc,
    keyIntensity: 1.45,
    keyPos: [3.5, 6.5, 4.5],
    fillColor: 0xe2e8f0,
    fillIntensity: 0.65,
    fillPos: [-4.5, 3.5, -3],
    rimColor: 0xcbd5e1,
    rimIntensity: 0.55,
    rimPos: [0, 4, -6],
  },
};

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function sniffImageMimeType(bytes: Uint8Array): string {
  if (bytes.byteLength >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return "image/png";
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return "image/gif";
    }
    if (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
    if (
      bytes.byteLength >= 12 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70 &&
      bytes[8] === 0x61 &&
      bytes[9] === 0x76 &&
      bytes[10] === 0x69 &&
      bytes[11] === 0x66
    ) {
      return "image/avif";
    }
  }
  return "image/png";
}

function normalizeImageMimeType(mimeType: string | undefined, bytes: Uint8Array): string {
  const candidate = (mimeType ?? "").trim().toLowerCase();
  if (candidate && ALLOWED_IMAGE_MIME_TYPES.has(candidate)) {
    return candidate === "image/jpg" ? "image/jpeg" : candidate;
  }
  if (candidate) {
    throw new Error(`Unsupported GLB image MIME type: ${candidate}`);
  }
  return sniffImageMimeType(bytes);
}

/**
 * Decodes an inline `data:image/...;base64,...` URI in pure JS and rejects any
 * external (`http:`, `https:`, `file:`, relative) URI to enforce offline CSP.
 */
export function decodeOfflineGlbImageUri(uri: string): { bytes: Uint8Array; mimeType: string } {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith("data:")) {
    throw new Error(`External GLB image URI is blocked by offline CSP policy: ${trimmed}`);
  }
  const match = /^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) {
    throw new Error("Invalid or unsupported GLB inline image data URI");
  }
  const mimeType = match[1]!.toLowerCase();
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported GLB inline image MIME type: ${mimeType}`);
  }
  const bytes = decodeBase64ToBytes(match[2]!, MAX_GLB_VIEWER_BYTES);
  return {
    bytes,
    mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType,
  };
}

function decodeOfflineGlbBufferUri(uri: string): ArrayBuffer {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith("data:")) {
    throw new Error(`External GLB buffer URI is blocked by offline CSP policy: ${trimmed}`);
  }
  const match = /^data:(?:application\/(?:octet-stream|gltf-buffer))?(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    trimmed,
  );
  if (!match) {
    throw new Error("Invalid or unsupported GLB inline buffer data URI");
  }
  const bytes = decodeBase64ToBytes(match[1]!, MAX_GLB_VIEWER_BYTES);
  return toExactArrayBuffer(bytes);
}

/**
 * Decodes embedded GLB image bytes using `Blob -> URL.createObjectURL -> new Image()`
 * (allowed by `img-src blob:`, NEVER using `fetch()`) and immediately revokes the
 * blob URL in both `onload` and `onerror`.
 */
export function decodeGlbImageBufferViaImageElement(
  bytes: Uint8Array,
  mimeType?: string,
): Promise<HTMLImageElement> {
  if (typeof Image === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return Promise.reject(new Error("HTMLImageElement / Blob URL API is unavailable"));
  }
  const resolvedMime = normalizeImageMimeType(mimeType, bytes);
  const blob = new Blob([toExactArrayBuffer(bytes)], { type: resolvedMime });
  const objectUrl = URL.createObjectURL(blob);

  return new Promise<HTMLImageElement>((resolve, reject) => {
    let revoked = false;
    const revokeOnce = () => {
      if (revoked) return;
      revoked = true;
      URL.revokeObjectURL(objectUrl);
    };

    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      img.onload = null;
      img.onerror = null;
      revokeOnce();
      resolve(img);
    };
    img.onerror = () => {
      img.onload = null;
      img.onerror = null;
      revokeOnce();
      reject(new Error(`Failed to decode embedded GLB texture (${resolvedMime})`));
    };

    try {
      img.src = objectUrl;
    } catch (err) {
      img.onload = null;
      img.onerror = null;
      revokeOnce();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function isSrgbTextureIndex(json: Record<string, unknown>, textureIndex: number): boolean {
  const materials = Array.isArray(json.materials) ? json.materials : [];
  for (const rawMat of materials) {
    if (!rawMat || typeof rawMat !== "object") continue;
    const mat = rawMat as Record<string, unknown>;
    const pbr = mat.pbrMetallicRoughness as Record<string, unknown> | undefined;
    const baseColor = pbr?.baseColorTexture as Record<string, unknown> | undefined;
    const emissive = mat.emissiveTexture as Record<string, unknown> | undefined;
    if (baseColor?.index === textureIndex || emissive?.index === textureIndex) {
      return true;
    }
  }
  return false;
}

/**
 * Installs an offline CSP-safe texture & buffer plugin on a `GLTFLoader`:
 * - Overrides `loadTexture` (and locks down `parser.loadImageSource` + `parser.fileLoader`)
 *   so ZERO `fetch()` calls ever happen under `connect-src 'none'`.
 * - Decodes embedded `bufferView` and `data:` images via `decodeGlbImageBufferViaImageElement`.
 * - Rejects any external `http:`/`https:`/relative URI in images or buffers.
 */
export function installOfflineCspTexturePlugin(loader: GLTFLoader): GLTFLoader {
  loader.register((parser: GLTFParser): GLTFLoaderPlugin => {
    const decodedImages = new Map<number, Promise<{ img: HTMLImageElement; mimeType: string }>>();
    const texturePromises = new Map<string, Promise<THREE.Texture>>();

    const resolveOfflineImage = (
      sourceIndex: number,
    ): Promise<{ img: HTMLImageElement; mimeType: string }> => {
      const cached = decodedImages.get(sourceIndex);
      if (cached) return cached;

      const promise = (async () => {
        const json = parser.json as Record<string, unknown>;
        const images = Array.isArray(json.images) ? json.images : [];
        const sourceDef = images[sourceIndex] as Record<string, unknown> | undefined;
        if (!sourceDef || typeof sourceDef !== "object") {
          throw new Error(`GLB image source ${sourceIndex} is missing`);
        }

        let bytes: Uint8Array;
        let mimeType: string;

        if (typeof sourceDef.uri === "string") {
          const decoded = decodeOfflineGlbImageUri(sourceDef.uri);
          bytes = decoded.bytes;
          mimeType = decoded.mimeType;
        } else if (typeof sourceDef.bufferView === "number") {
          const rawBuf = (await parser.getDependency("bufferView", sourceDef.bufferView)) as ArrayBuffer;
          bytes = new Uint8Array(rawBuf);
          mimeType = normalizeImageMimeType(
            typeof sourceDef.mimeType === "string" ? sourceDef.mimeType : undefined,
            bytes,
          );
        } else {
          throw new Error(`GLB image ${sourceIndex} has neither bufferView nor data URI`);
        }

        const img = await decodeGlbImageBufferViaImageElement(bytes, mimeType);
        return { img, mimeType };
      })();

      decodedImages.set(sourceIndex, promise);
      return promise;
    };

    const buildOfflineTexture = (textureIndex: number, sourceIndex: number): Promise<THREE.Texture> => {
      const json = parser.json as Record<string, unknown>;
      const textures = Array.isArray(json.textures) ? json.textures : [];
      const images = Array.isArray(json.images) ? json.images : [];
      const samplers = Array.isArray(json.samplers) ? json.samplers : [];
      const textureDef = textures[textureIndex] as Record<string, unknown> | undefined;
      const sourceDef = images[sourceIndex] as Record<string, unknown> | undefined;
      const samplerKey = typeof textureDef?.sampler === "number" ? textureDef.sampler : "default";
      const cacheKey = `${sourceIndex}:${samplerKey}:${isSrgbTextureIndex(json, textureIndex) ? "srgb" : "lin"}`;

      const cached = texturePromises.get(cacheKey);
      if (cached) return cached;

      const promise = resolveOfflineImage(sourceIndex).then(({ img, mimeType }) => {
        const texture = new THREE.Texture(img);
        texture.flipY = false;
        texture.name =
          (typeof textureDef?.name === "string" && textureDef.name) ||
          (typeof sourceDef?.name === "string" && sourceDef.name) ||
          "";

        const sampler =
          typeof textureDef?.sampler === "number"
            ? (samplers[textureDef.sampler] as Record<string, unknown> | undefined)
            : undefined;
        const magFilter = typeof sampler?.magFilter === "number" ? GLTF_MAG_FILTERS[sampler.magFilter] : undefined;
        const minFilter = typeof sampler?.minFilter === "number" ? GLTF_MIN_FILTERS[sampler.minFilter] : undefined;
        const wrapS = typeof sampler?.wrapS === "number" ? GLTF_WRAPPINGS[sampler.wrapS] : undefined;
        const wrapT = typeof sampler?.wrapT === "number" ? GLTF_WRAPPINGS[sampler.wrapT] : undefined;

        texture.magFilter = magFilter ?? THREE.LinearFilter;
        texture.minFilter = minFilter ?? THREE.LinearMipmapLinearFilter;
        texture.wrapS = wrapS ?? THREE.RepeatWrapping;
        texture.wrapT = wrapT ?? THREE.RepeatWrapping;
        texture.generateMipmaps =
          texture.minFilter !== THREE.NearestFilter && texture.minFilter !== THREE.LinearFilter;

        if (isSrgbTextureIndex(json, textureIndex)) {
          texture.colorSpace = THREE.SRGBColorSpace;
        }
        texture.userData.mimeType = mimeType;
        texture.needsUpdate = true;

        parser.associations.set(texture, { textures: textureIndex });
        return texture;
      });

      texturePromises.set(cacheKey, promise);
      return promise;
    };

    // Defense-in-depth: seal parser.fileLoader so external buffer URIs NEVER touch fetch().
    const sealedFileLoader = parser.fileLoader as unknown as {
      load: (
        url: string,
        onLoad?: (data: ArrayBuffer) => void,
        _onProgress?: unknown,
        onError?: (err: unknown) => void,
      ) => void;
    };
    sealedFileLoader.load = (url, onLoad, _onProgress, onError) => {
      try {
        const buf = decodeOfflineGlbBufferUri(url);
        onLoad?.(buf);
      } catch (err) {
        if (onError) {
          onError(err);
        } else {
          throw err;
        }
      }
    };

    // Defense-in-depth: seal parser.loadImageSource so built-in extensions (WebP/AVIF)
    // also route through HTMLImageElement instead of ImageBitmapLoader/fetch().
    const sealedParser = parser as unknown as {
      loadImageSource: (sourceIndex: number) => Promise<THREE.Texture>;
    };
    sealedParser.loadImageSource = (sourceIndex: number) =>
      resolveOfflineImage(sourceIndex).then(({ img, mimeType }) => {
        const texture = new THREE.Texture(img);
        texture.flipY = false;
        texture.userData.mimeType = mimeType;
        texture.needsUpdate = true;
        return texture;
      });

    return {
      name: OFFLINE_CSP_TEXTURE_PLUGIN_NAME,
      beforeRoot() {
        const json = parser.json as Record<string, unknown>;
        const buffers = Array.isArray(json.buffers) ? json.buffers : [];
        for (const rawBuffer of buffers) {
          if (!rawBuffer || typeof rawBuffer !== "object") continue;
          const uri = (rawBuffer as Record<string, unknown>).uri;
          if (typeof uri === "string" && !uri.trim().toLowerCase().startsWith("data:")) {
            return Promise.reject(
              new Error(`External GLB buffer URI is blocked by offline CSP policy: ${uri}`),
            );
          }
        }
        const images = Array.isArray(json.images) ? json.images : [];
        for (const rawImage of images) {
          if (!rawImage || typeof rawImage !== "object") continue;
          const uri = (rawImage as Record<string, unknown>).uri;
          if (typeof uri === "string" && !uri.trim().toLowerCase().startsWith("data:")) {
            return Promise.reject(
              new Error(`External GLB image URI is blocked by offline CSP policy: ${uri}`),
            );
          }
        }
        return null;
      },
      loadTexture(textureIndex: number) {
        const json = parser.json as Record<string, unknown>;
        const textures = Array.isArray(json.textures) ? json.textures : [];
        const textureDef = textures[textureIndex] as Record<string, unknown> | undefined;
        if (!textureDef || typeof textureDef !== "object") return null;
        const extensions = textureDef.extensions as Record<string, unknown> | undefined;
        const webpExt = extensions?.EXT_texture_webp as Record<string, unknown> | undefined;
        const sourceIndex =
          typeof webpExt?.source === "number"
            ? webpExt.source
            : typeof textureDef.source === "number"
              ? textureDef.source
              : null;
        if (sourceIndex === null) return null;
        return buildOfflineTexture(textureIndex, sourceIndex);
      },
    };
  });

  return loader;
}

/**
 * Checks whether WebGL2 or WebGL1 can be created without touching any existing 2D canvas.
 */
export function isWebGlAvailable(): boolean {
  if (typeof document === "undefined") return false;
  if (typeof WebGL2RenderingContext === "undefined" && typeof WebGLRenderingContext === "undefined") {
    return false;
  }
  try {
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const gl =
      probe.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) ??
      probe.getContext("webgl", { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

function collectMaterialTextures(
  material: THREE.Material,
  out: Set<THREE.Texture>,
  excludedTexture?: THREE.Texture | null,
): void {
  const rec = material as unknown as Record<string, unknown>;
  for (const slot of MATERIAL_TEXTURE_SLOTS) {
    const value = rec[slot];
    if (value && typeof value === "object" && (value as THREE.Texture).isTexture) {
      const tex = value as THREE.Texture;
      if (tex !== excludedTexture) {
        out.add(tex);
      }
    }
  }
}

export function disposeObject3DResources(
  root: THREE.Object3D,
  excludedTexture?: THREE.Texture | null,
): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const skeletons = new Set<THREE.Skeleton>();

  root.traverse((obj) => {
    const instanced = obj as THREE.InstancedMesh;
    if (instanced.isInstancedMesh) instanced.dispose();
    const skinned = obj as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton) skeletons.add(skinned.skeleton);
    const meshLike = obj as THREE.Mesh;
    if (meshLike.geometry && typeof meshLike.geometry.dispose === "function") {
      geometries.add(meshLike.geometry);
    }
    const matOrList = meshLike.material;
    if (Array.isArray(matOrList)) {
      for (const mat of matOrList) {
        if (!mat) continue;
        materials.add(mat);
        collectMaterialTextures(mat, textures, excludedTexture);
      }
    } else if (matOrList) {
      materials.add(matOrList);
      collectMaterialTextures(matOrList, textures, excludedTexture);
    }
  });

  for (const skeleton of skeletons) skeleton.dispose();
  for (const tex of textures) tex.dispose();
  for (const mat of materials) mat.dispose();
  for (const geom of geometries) geom.dispose();
}

function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return new Error(err.message);
  }
  return new Error(String(err));
}

interface WorkbenchMeshoptDecoderLike {
  readonly supported?: boolean;
  readonly ready?: Promise<void>;
  decodeGltfBufferAsync?: (
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => Promise<Uint8Array>;
  decodeGltfBuffer?: (
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => void;
}

let cachedWorkbenchMeshoptPromise: Promise<WorkbenchMeshoptDecoderLike | null> | null = null;

function loadWorkbenchMeshoptDecoder(): Promise<WorkbenchMeshoptDecoderLike | null> {
  if (!cachedWorkbenchMeshoptPromise) {
    cachedWorkbenchMeshoptPromise = (async () => {
      try {
        const mod = (await import("three/examples/jsm/libs/meshopt_decoder.module.js")) as unknown as {
          readonly MeshoptDecoder?: WorkbenchMeshoptDecoderLike;
        };
        const decoder = mod.MeshoptDecoder;
        if (!decoder || decoder.supported === false) return null;
        if (decoder.ready) await decoder.ready;
        return decoder;
      } catch {
        return null;
      }
    })();
  }
  return cachedWorkbenchMeshoptPromise;
}

function createWorkbenchLazyMeshoptAdapter(): WorkbenchMeshoptDecoderLike {
  let remainingBytes = MAX_DRACO_OUTPUT_BYTES;
  return {
    supported: true,
    get ready() {
      return loadWorkbenchMeshoptDecoder().then((decoder) => decoder?.ready);
    },
    async decodeGltfBufferAsync(count, size, source, mode, filter) {
      const bytes = count * size;
      if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(size) || size < 1 || size > 256 || bytes > remainingBytes) {
        throw new Error("Meshopt geometry exceeds the preview byte limit");
      }
      remainingBytes -= bytes;
      const decoder = await loadWorkbenchMeshoptDecoder();
      if (!decoder || decoder.supported === false) {
        throw new Error("MeshoptDecoder unavailable in Workbench runtime");
      }
      if (decoder.decodeGltfBufferAsync) {
        return decoder.decodeGltfBufferAsync(count, size, source, mode, filter);
      }
      if (decoder.decodeGltfBuffer) {
        if (decoder.ready) await decoder.ready;
        const out = new Uint8Array(bytes);
        decoder.decodeGltfBuffer(out, count, size, source, mode, filter);
        return out;
      }
      throw new Error("MeshoptDecoder missing decode implementation");
    },
  };
}

export function createOfflineGlbLoader(): GLTFLoader {
  const loader = installOfflineCspTexturePlugin(new GLTFLoader());
  if (typeof WebAssembly === "object") {
    loader.setDRACOLoader(
      new InlineDracoLoader(undefined, MAX_DRACO_OUTPUT_BYTES) as unknown as Parameters<GLTFLoader["setDRACOLoader"]>[0],
    );
    loader.setMeshoptDecoder(
      createWorkbenchLazyMeshoptAdapter() as Parameters<
        GLTFLoader["setMeshoptDecoder"]
      >[0],
    );
  }
  return loader;
}

export function parseGlbWithOfflineLoader(bytes: Uint8Array): Promise<GLTF> {
  const loader = createOfflineGlbLoader();
  const exactBuffer = toExactArrayBuffer(bytes);
  return new Promise<GLTF>((resolve, reject) => {
    try {
      loader.parse(
        exactBuffer,
        "",
        (gltf) => resolve(gltf),
        (err) => reject(toError(err)),
      );
    } catch (err) {
      reject(toError(err));
    }
  });
}

export const MAX_WEBGL_PREVIEW_PIXEL_RATIO = 1.5;
const MAX_DAMPING_FRAMES = 120;

function disposeOrbitControls(controls: OrbitControls, canvas: HTMLCanvasElement): void {
  // Three r174 disconnects keydown but can leave this listener while Control is held.
  const keyup = (controls as OrbitControls & { _interceptControlUp?: EventListener })._interceptControlUp;
  if (keyup) canvas.getRootNode().removeEventListener("keyup", keyup, true);
  controls.dispose();
}

export function createWebGlGlbViewer(
  canvas: HTMLCanvasElement,
  callbacks: GlbWebGlViewerCallbacks = {},
): GlbWebGlViewer {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: "high-performance",
    preserveDrawingBuffer: false,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = LIGHTING_PRESETS.studio.exposure;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 16 / 10, 0.01, 200);
  camera.position.set(2.2, 1.5, 2.8);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = false;
  controls.autoRotateSpeed = 2.0;
  controls.screenSpacePanning = true;

  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  let envRenderTarget: THREE.WebGLRenderTarget;
  try {
    envRenderTarget = pmremGenerator.fromScene(roomEnv, 0.04);
  } catch (error) {
    disposeOrbitControls(controls, canvas);
    renderer.dispose();
    renderer.forceContextLoss();
    throw error;
  } finally {
    roomEnv.dispose();
    pmremGenerator.dispose();
  }
  scene.environment = envRenderTarget.texture;

  const hemiLight = new THREE.HemisphereLight(0xdce8ff, 0x1e2433, 0.65);
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.8);
  const fillLight = new THREE.DirectionalLight(0xa5c8ff, 0.7);
  const rimLight = new THREE.DirectionalLight(0x7dd3fc, 0.9);
  scene.add(hemiLight, keyLight, fillLight, rimLight);

  const gridHelper = new THREE.GridHelper(4, 12, 0x475569, 0x263248);
  gridHelper.visible = false;
  scene.add(gridHelper);

  let lightingPreset: GlbLightingPreset = "studio";
  let autoSpin = false;
  let wireframe = false;
  let paused = false;
  let currentModel: THREE.Group | null = null;
  let mixer: THREE.AnimationMixer | null = null;
  let clips: THREE.AnimationClip[] = [];
  let activeClipIndex: number | null = null;
  let activeAction: THREE.AnimationAction | null = null;
  let animationPlaying = true;

  let rafId: number | null = null;
  let lastFrameTs = 0;
  let dampingFramesRemaining = 0;
  let isUpdatingControls = false;
  let lastCssW = 0;
  let lastCssH = 0;
  let lastDpr = 0;
  const prevCameraPos = new THREE.Vector3();
  const prevControlsTarget = new THREE.Vector3();
  let loadToken = 0;
  let contextLost = false;
  let disposed = false;

  const isDocumentHidden = (): boolean =>
    typeof document !== "undefined" && Boolean(document.hidden);

  const isCanvasHidden = (): boolean =>
    canvas.classList.contains("hidden") ||
    (Boolean(canvas.isConnected) && canvas.clientWidth === 0 && canvas.clientHeight === 0);

  const canRenderNow = (): boolean =>
    !disposed && !contextLost && !paused && !isDocumentHidden() && !isCanvasHidden();

  const applyLightingPreset = (preset: GlbLightingPreset) => {
    lightingPreset = preset;
    const spec = LIGHTING_PRESETS[preset] ?? LIGHTING_PRESETS.studio;
    scene.background = new THREE.Color(spec.backgroundHex);
    scene.environmentIntensity = spec.environmentIntensity;
    renderer.toneMappingExposure = spec.exposure;
    hemiLight.color.setHex(spec.hemiSky);
    hemiLight.groundColor.setHex(spec.hemiGround);
    hemiLight.intensity = spec.hemiIntensity;
    keyLight.color.setHex(spec.keyColor);
    keyLight.intensity = spec.keyIntensity;
    keyLight.position.set(spec.keyPos[0], spec.keyPos[1], spec.keyPos[2]);
    fillLight.color.setHex(spec.fillColor);
    fillLight.intensity = spec.fillIntensity;
    fillLight.position.set(spec.fillPos[0], spec.fillPos[1], spec.fillPos[2]);
    rimLight.color.setHex(spec.rimColor);
    rimLight.intensity = spec.rimIntensity;
    rimLight.position.set(spec.rimPos[0], spec.rimPos[1], spec.rimPos[2]);
  };

  applyLightingPreset("studio");

  const renderSingleFrame = () => {
    if (!canRenderNow()) return;
    renderer.render(scene, camera);
  };

  const stopLoop = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const needsContinuousLoop = (): boolean =>
    Boolean(
      canRenderNow() &&
        currentModel &&
        (autoSpin ||
          (activeAction !== null && animationPlaying) ||
          dampingFramesRemaining > 0),
    );

  const ensureLoop = () => {
    if (rafId !== null || !needsContinuousLoop()) return;
    lastFrameTs = performance.now();
    const tick = (now: number) => {
      rafId = null;
      if (!needsContinuousLoop()) return;
      const dt = Math.min(0.1, Math.max(0, (now - lastFrameTs) / 1000));
      lastFrameTs = now;

      prevCameraPos.copy(camera.position);
      prevControlsTarget.copy(controls.target);
      isUpdatingControls = true;
      controls.update(dt);
      isUpdatingControls = false;

      const deltaSq =
        prevCameraPos.distanceToSquared(camera.position) +
        prevControlsTarget.distanceToSquared(controls.target);
      if (dampingFramesRemaining > 0) {
        if (deltaSq <= camera.position.distanceToSquared(controls.target) * 1e-8) {
          dampingFramesRemaining = 0;
        } else {
          dampingFramesRemaining--;
        }
      }

      if (mixer && activeAction && animationPlaying) {
        mixer.update(dt);
        const duration = activeClipIndex !== null ? clips[activeClipIndex]?.duration ?? 0 : 0;
        const timeSec = duration > 0 ? activeAction.time % duration : activeAction.time;
        callbacks.onAnimationTick?.(timeSec, duration);
      }

      renderer.render(scene, camera);
      if (needsContinuousLoop()) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
  };

  const onControlsChange = () => {
    if (isUpdatingControls || !canRenderNow() || !currentModel) return;
    dampingFramesRemaining = MAX_DAMPING_FRAMES;
    renderSingleFrame();
    ensureLoop();
  };
  controls.addEventListener("change", onControlsChange);

  const onVisibilityChange = () => {
    if (isDocumentHidden()) {
      stopLoop();
    } else {
      resize();
    }
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const onContextLostEvent = (ev: Event) => {
    ev.preventDefault();
    contextLost = true;
    stopLoop();
    callbacks.onContextLost?.();
  };
  canvas.addEventListener("webglcontextlost", onContextLostEvent);

  const resize = () => {
    if (!canRenderNow()) return;
    const cssW = Math.max(1, canvas.clientWidth || canvas.width || 520);
    const cssH = Math.max(1, canvas.clientHeight || canvas.height || 360);
    const dpr = Math.min(
      MAX_WEBGL_PREVIEW_PIXEL_RATIO,
      typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
    );
    if (cssW !== lastCssW || cssH !== lastCssH || dpr !== lastDpr) {
      lastCssW = cssW;
      lastCssH = cssH;
      lastDpr = dpr;
      renderer.setPixelRatio(dpr);
      renderer.setSize(cssW, cssH, false);
      camera.aspect = cssW / cssH;
      camera.updateProjectionMatrix();
    }
    if (currentModel) {
      renderSingleFrame();
      ensureLoop();
    }
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (canvas.clientWidth > 0 && canvas.clientHeight > 0) {
        resize();
      }
    });
    resizeObserver.observe(canvas);
  }

  resize();
  window.addEventListener("resize", resize);

  const applyWireframeToModel = (root: THREE.Object3D, enabled: boolean) => {
    root.traverse((obj) => {
      const matOrList = (obj as THREE.Mesh).material;
      const list = Array.isArray(matOrList) ? matOrList : matOrList ? [matOrList] : [];
      for (const mat of list) {
        if ("wireframe" in mat) {
          (mat as THREE.MeshStandardMaterial).wireframe = enabled;
        }
      }
    });
  };

  const disposeCurrentModel = () => {
    stopLoop();
    dampingFramesRemaining = 0;
    if (mixer) {
      mixer.stopAllAction();
      if (currentModel) {
        mixer.uncacheRoot(currentModel);
      }
      mixer = null;
    }
    activeAction = null;
    activeClipIndex = null;
    clips = [];

    if (currentModel) {
      flushControlDamping();
      scene.remove(currentModel);
      disposeObject3DResources(currentModel, envRenderTarget.texture);
      currentModel = null;
      renderer.renderLists?.dispose();
    }
    gridHelper.visible = false;
  };

  const flushControlDamping = () => {
    isUpdatingControls = true;
    controls.enableDamping = false;
    controls.autoRotate = false;
    controls.update();
    controls.enableDamping = true;
    controls.autoRotate = autoSpin;
    isUpdatingControls = false;
  };

  const setAnimationClip = (index: number | null) => {
    if (activeAction) {
      activeAction.stop();
      activeAction = null;
    }
    if (index === null || !mixer || index < 0 || index >= clips.length) {
      activeClipIndex = null;
      mixer?.stopAllAction();
      renderSingleFrame();
      return;
    }
    const clip = clips[index]!;
    activeClipIndex = index;
    activeAction = mixer.clipAction(clip);
    activeAction.reset();
    activeAction.setLoop(THREE.LoopRepeat, Infinity);
    activeAction.play();
    activeAction.paused = !animationPlaying;
    mixer.setTime(0);
    callbacks.onAnimationTick?.(0, Number.isFinite(clip.duration) ? clip.duration : 0);
    renderSingleFrame();
    ensureLoop();
  };

  const setAnimationPlaying = (playing: boolean) => {
    animationPlaying = playing;
    if (activeAction) {
      activeAction.paused = !playing;
    }
    if (playing) {
      ensureLoop();
    } else if (!needsContinuousLoop()) {
      stopLoop();
    }
  };

  const seekAnimation = (timeSec: number) => {
    if (!mixer || !activeAction || activeClipIndex === null) return;
    const clip = clips[activeClipIndex];
    const duration = clip && Number.isFinite(clip.duration) ? clip.duration : 0;
    const clamped = duration > 0 ? Math.max(0, Math.min(duration, timeSec)) : 0;
    const wasPaused = activeAction.paused;
    activeAction.enabled = true;
    activeAction.paused = false;
    activeAction.time = clamped;
    mixer.setTime(clamped);
    activeAction.paused = wasPaused;
    callbacks.onAnimationTick?.(clamped, duration);
    renderSingleFrame();
  };

  const clear = () => {
    loadToken++;
    disposeCurrentModel();
    if (!disposed && !contextLost) {
      renderer.clear();
    }
  };

  const loadGlbBytes = async (bytes: Uint8Array): Promise<GlbViewerSceneInfo> => {
    if (disposed) {
      throw new Error("WebGL GLB viewer has been disposed");
    }
    if (contextLost) {
      throw new Error("WebGL context lost");
    }
    const token = ++loadToken;
    let metadata: GlbViewerMetadata;
    let gltf: GLTF;
    try {
      metadata = glbMetadataFromRoot(preflightGlbForViewer(bytes).root);
      gltf = await parseGlbWithOfflineLoader(bytes);
    } catch (err) {
      const error = toError(err);
      if (token === loadToken && !disposed) {
        callbacks.onError?.(error);
      }
      throw error;
    }

    if (disposed || contextLost || token !== loadToken) {
      disposeObject3DResources(gltf.scene, envRenderTarget.texture);
      throw new Error("GLB load superseded or viewer disposed");
    }

    disposeCurrentModel();
    currentModel = gltf.scene;
    scene.add(currentModel);
    currentModel.updateMatrixWorld(true);

    let meshCount = 0;
    let totalTriangles = 0;
    let hasBlendAlpha = metadata.hasBlendAlpha;
    const uniqueMaterials = new Set<THREE.Material>();
    const uniqueTextures = new Set<THREE.Texture>();

    currentModel.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      meshCount++;
      const geom = mesh.geometry;
      if (geom) {
        if (geom.index) {
          totalTriangles += Math.floor(geom.index.count / 3);
        } else {
          const pos = geom.attributes.position;
          if (pos) totalTriangles += Math.floor(pos.count / 3);
        }
      }
      const matOrList = mesh.material;
      const list = Array.isArray(matOrList) ? matOrList : matOrList ? [matOrList] : [];
      for (const mat of list) {
        if (!mat) continue;
        uniqueMaterials.add(mat);
        if (mat.transparent) hasBlendAlpha = true;
        collectMaterialTextures(mat, uniqueTextures, envRenderTarget.texture);
      }
    });

    const box = new THREE.Box3().setFromObject(currentModel);
    if (box.isEmpty()) {
      box.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
    }
    const sizeVec = new THREE.Vector3();
    const centerVec = new THREE.Vector3();
    box.getSize(sizeVec);
    box.getCenter(centerVec);
    const radius = Math.max(0.05, sizeVec.length() * 0.5);

    const fovRad = THREE.MathUtils.degToRad(camera.fov);
    const fitDistance = (radius / Math.sin(fovRad * 0.5)) * 1.15;
    camera.near = Math.max(0.001, radius * 0.01);
    camera.far = Math.max(100, radius * 40);
    camera.position.set(
      centerVec.x + fitDistance * 0.58,
      centerVec.y + fitDistance * 0.42,
      centerVec.z + fitDistance * 0.72,
    );
    camera.updateProjectionMatrix();

    controls.target.copy(centerVec);
    controls.minDistance = radius * 0.4;
    controls.maxDistance = radius * 12;
    controls.autoRotate = autoSpin;
    isUpdatingControls = true;
    controls.update();
    controls.saveState();
    isUpdatingControls = false;
    dampingFramesRemaining = 0;

    const gridScale = Math.max(0.5, (radius * 2.8) / 4);
    gridHelper.scale.set(gridScale, 1, gridScale);
    gridHelper.position.set(centerVec.x, box.min.y - radius * 0.004, centerVec.z);
    gridHelper.visible = true;

    applyWireframeToModel(currentModel, wireframe);

    clips = gltf.animations ?? [];
    const animations: GlbAnimationClipInfo[] = clips.map((clip, index) => ({
      index,
      name: clip.name?.trim() || `Clip ${index + 1}`,
      durationSec: Number.isFinite(clip.duration) ? clip.duration : 0,
    }));

    if (clips.length > 0) {
      mixer = new THREE.AnimationMixer(currentModel);
      setAnimationClip(0);
    }

    const minY = box.min.y;
    const info: GlbViewerSceneInfo = {
      renderer: "webgl",
      meshCount,
      materialCount: uniqueMaterials.size,
      totalTriangles,
      truncated: false,
      textureCount: Math.max(uniqueTextures.size, metadata.textureCount),
      animations,
      bounds: {
        min: [box.min.x, box.min.y, box.min.z],
        max: [box.max.x, box.max.y, box.max.z],
        size: [sizeVec.x, sizeVec.y, sizeVec.z],
        center: [centerVec.x, centerVec.y, centerVec.z],
        radius,
      },
      diagnostics: {
        minY,
        grounded: Math.abs(minY) <= Math.max(0.05, sizeVec.y * 0.03),
        hasDraco: metadata.hasDraco,
        hasBlendAlpha,
      },
    };

    resize();
    callbacks.onSceneLoaded?.(info);
    return info;
  };

  const loadGlbDataUrl = async (dataUrl: string): Promise<GlbViewerSceneInfo> => {
    let bytes: Uint8Array;
    try {
      bytes = decodeGlbDataUrl(dataUrl);
    } catch (err) {
      const error = toError(err);
      callbacks.onError?.(error);
      throw error;
    }
    return loadGlbBytes(bytes);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    loadToken++;
    disposeCurrentModel();
    controls.removeEventListener("change", onControlsChange);
    canvas.removeEventListener("webglcontextlost", onContextLostEvent);
    window.removeEventListener("resize", resize);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    resizeObserver?.disconnect();
    resizeObserver = null;

    scene.remove(gridHelper);
    disposeObject3DResources(gridHelper, envRenderTarget.texture);
    scene.environment = null;
    envRenderTarget.dispose();
    disposeOrbitControls(controls, canvas);
    renderer.renderLists?.dispose();
    renderer.dispose();
    if (!contextLost) renderer.forceContextLoss();
  };

  return {
    loadGlbBytes,
    loadGlbDataUrl,
    setAutoSpin(enabled: boolean) {
      autoSpin = enabled;
      controls.autoRotate = enabled;
      if (enabled) {
        ensureLoop();
      } else if (!needsContinuousLoop()) {
        stopLoop();
      }
    },
    getAutoSpin() {
      return autoSpin;
    },
    setWireframe(enabled: boolean) {
      wireframe = enabled;
      if (currentModel) {
        applyWireframeToModel(currentModel, enabled);
        renderSingleFrame();
      }
    },
    getWireframe() {
      return wireframe;
    },
    setLightingPreset(preset: GlbLightingPreset) {
      applyLightingPreset(preset);
      renderSingleFrame();
    },
    getLightingPreset() {
      return lightingPreset;
    },
    setAnimationClip,
    getAnimationClip() {
      return activeClipIndex;
    },
    setAnimationPlaying,
    isAnimationPlaying() {
      return animationPlaying;
    },
    seekAnimation,
    resetView() {
      flushControlDamping();
      isUpdatingControls = true;
      controls.autoRotate = false;
      controls.reset();
      controls.autoRotate = autoSpin;
      isUpdatingControls = false;
      dampingFramesRemaining = 0;
      renderSingleFrame();
      if (!needsContinuousLoop()) stopLoop();
    },
    resize,
    setPaused(nextPaused: boolean) {
      paused = nextPaused;
      if (paused) {
        stopLoop();
      } else {
        resize();
      }
    },
    isLoopRunning() {
      return rafId !== null;
    },
    clear,
    dispose,
  };
}

export const glbWebGlBundleApi: GlbWebGlBundleApi = {
  version: 1,
  isWebGlAvailable,
  createWebGlGlbViewer,
};

if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>)[GLB_WEBGL_GLOBAL_KEY] = glbWebGlBundleApi;
}
