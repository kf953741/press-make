import { WebGLRenderTarget } from "three";
import type * as THREE from "three";

export interface PressMakeSceneProbeEntry {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly sunLight?: THREE.DirectionalLight | null;
  readonly look?: string;
  readonly getHeroObject?: () => THREE.Object3D | null | undefined;
  readonly roleTags?: WeakMap<THREE.Object3D, string>;
  readonly auditOriginalGeometry?: boolean;
  readonly createAuditRenderTarget?: (width: number, height: number) => THREE.WebGLRenderTarget;
}

interface PressMakeSceneProbeGlobal {
  __PRESSMAKE_SCENE_PROBE__?: PressMakeSceneProbeEntry;
}

const probeStack: PressMakeSceneProbeEntry[] = [];

function syncGlobalProbe(): void {
  const host = globalThis as unknown as PressMakeSceneProbeGlobal;
  const top = probeStack.length > 0 ? probeStack[probeStack.length - 1] : undefined;
  if (top) {
    host.__PRESSMAKE_SCENE_PROBE__ = top;
  } else {
    delete host.__PRESSMAKE_SCENE_PROBE__;
  }
}

/**
 * Registers an active Three.js scene probe on `globalThis.__PRESSMAKE_SCENE_PROBE__`
 * so the host playtest runner can audit cast shadows, lit world materials, instanced
 * dressing craft, and hero viewport framing directly against the live scene graph.
 */
export function registerSceneProbe(entry: PressMakeSceneProbeEntry): PressMakeSceneProbeEntry {
  const roleTags = entry.roleTags ?? new WeakMap<THREE.Object3D, string>();
  const normalized: PressMakeSceneProbeEntry = {
    renderer: entry.renderer,
    scene: entry.scene,
    camera: entry.camera,
    ...(entry.sunLight !== undefined ? { sunLight: entry.sunLight } : {}),
    ...(entry.look !== undefined ? { look: entry.look } : {}),
    ...(entry.getHeroObject !== undefined ? { getHeroObject: entry.getHeroObject } : {}),
    ...(entry.auditOriginalGeometry ? { auditOriginalGeometry: true } : {}),
    roleTags,
    createAuditRenderTarget: (width, height) => new WebGLRenderTarget(width, height),
  };

  // Avoid duplicate stack entries for the exact same normalized object.
  const existingIdx = probeStack.indexOf(normalized);
  if (existingIdx >= 0) {
    probeStack.splice(existingIdx, 1);
  }
  probeStack.push(normalized);
  syncGlobalProbe();
  return normalized;
}

/**
 * Unregisters a previously registered scene probe (or the active probe when omitted)
 * and restores any prior active probe, deleting `globalThis.__PRESSMAKE_SCENE_PROBE__`
 * when none remain.
 */
export function unregisterSceneProbe(entry?: PressMakeSceneProbeEntry | null): void {
  if (entry) {
    const idx = probeStack.lastIndexOf(entry);
    if (idx >= 0) {
      probeStack.splice(idx, 1);
    } else {
      // Also match by (renderer, scene, camera) identity if caller passed original input.
      const matchIdx = probeStack.findIndex(
        (item) =>
          item.renderer === entry.renderer &&
          item.scene === entry.scene &&
          item.camera === entry.camera,
      );
      if (matchIdx >= 0) {
        probeStack.splice(matchIdx, 1);
      }
    }
  } else if (probeStack.length > 0) {
    probeStack.pop();
  } else {
    const host = globalThis as unknown as PressMakeSceneProbeGlobal;
    delete host.__PRESSMAKE_SCENE_PROBE__;
    return;
  }
  syncGlobalProbe();
}

/**
 * Returns the currently active Three.js scene probe entry, if any.
 */
export function getActiveSceneProbe(): PressMakeSceneProbeEntry | null {
  const host = globalThis as unknown as PressMakeSceneProbeGlobal;
  return host.__PRESSMAKE_SCENE_PROBE__ ?? (probeStack.length > 0 ? probeStack[probeStack.length - 1]! : null);
}

/**
 * Convenience RAII wrapper that registers a scene probe and returns an idempotent
 * detach function suitable for `dispose()` hooks.
 */
export function attachPressMakeSceneProbe(entry: PressMakeSceneProbeEntry): () => void {
  const registered = registerSceneProbe(entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    unregisterSceneProbe(registered);
  };
}
