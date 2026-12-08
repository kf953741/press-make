import * as THREE from "three";
import type { Vec3Like } from "./cel-material.js";
import type { ContactEvent } from "./contact-bus.js";
import { detectRenderCapabilityTier, type RenderCapabilityTier } from "./render-pipeline.js";
import { createBathymetryResource, type ResolvedBathymetry } from "./water/bathymetry.js";
import { resolveCausticsConfig, type ResolvedCausticsConfig } from "./water/caustics.js";
import {
  bumpRendererContextGeneration,
  isUnsupportedOpticsCamera,
  isWaterCaptureActive,
  probeReactiveWaterCapabilities,
  registerWaterGroup,
  WaterBackendError,
  type ReactiveWaterCapabilities,
} from "./water/gl-state.js";
import { BedCapturePass } from "./water/optics.js";
import { SoftwareWaterSurface } from "./water/software-surface.js";
import { GpuWaterSurface } from "./water/surface.js";
import {
  WATER_CONTACT_PLANE_TOLERANCE,
  WATER_DEFAULT_HEIGHT_SCALE,
  clampNumber,
  resolveWaterBounds,
  resolveWaterGrid,
  type ReactiveWaterBackend,
  type ReactiveWaterFrameOptions,
  type ReactiveWaterHandle,
  type ReactiveWaterImpulseOptions,
  type ReactiveWaterOptions,
  type ReactiveWaterStatus,
  type ReactiveWaterWakeOptions,
  type ResolvedBounds,
  type WaterPalette,
} from "./water/types.js";
import { GpuWaveField, WaterSimulationState } from "./water/wave-field.js";

export type {
  ReactiveWaterBackend,
  ReactiveWaterCausticsOptions,
  ReactiveWaterContactsOptions,
  ReactiveWaterFrameOptions,
  ReactiveWaterHandle,
  ReactiveWaterImpulseOptions,
  ReactiveWaterOpticsOptions,
  ReactiveWaterOptions,
  ReactiveWaterReflectionOptions,
  ReactiveWaterStatus,
  ReactiveWaterSurfaceOptions,
  ReactiveWaterWakeOptions,
  ReactiveWaterWaveOptions,
  WaterBounds,
  WaterDepth,
  WaterGrid,
  WaterPalette,
  WaterStyle,
} from "./water/types.js";

const DEFAULT_SUN_DIRECTION = new THREE.Vector3(-9, 18, -8).normalize();

function resolveSunVector(source?: Vec3Like, out = new THREE.Vector3()): THREE.Vector3 {
  if (!source) return out.copy(DEFAULT_SUN_DIRECTION);
  if (source instanceof THREE.Vector3) {
    out.copy(source);
  } else {
    out.set(source[0], source[1], source[2]);
  }
  if (out.lengthSq() > 1e-10) {
    out.normalize();
  } else {
    out.copy(DEFAULT_SUN_DIRECTION);
  }
  return out;
}

function readRendererViewport(renderer: THREE.WebGLRenderer): { width: number; height: number; dpr: number } {
  const size = new THREE.Vector2(1280, 720);
  if (typeof renderer.getSize === "function") {
    renderer.getSize(size);
  }
  const dpr = typeof renderer.getPixelRatio === "function" ? renderer.getPixelRatio() : 1;
  return {
    width: Math.max(1, Number.isFinite(size.x) && size.x > 0 ? size.x : 1280),
    height: Math.max(1, Number.isFinite(size.y) && size.y > 0 ? size.y : 720),
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
  };
}

function mapDefaultContactEvent(
  event: ContactEvent,
  waterY: number,
): { strength: number; radius: number; ring: boolean } | null {
  if (event.surface !== "water") return null;
  if (event.kind !== "land" && event.kind !== "air_takeoff" && event.kind !== "ground_carve") {
    return null;
  }
  const y = event.position[1];
  if (!Number.isFinite(y) || y < waterY - WATER_CONTACT_PLANE_TOLERANCE ||
      y > waterY + WATER_CONTACT_PLANE_TOLERANCE) {
    return null;
  }
  const intensity = clampNumber(Number.isFinite(event.intensity) ? event.intensity : 0.5, 0, 1.5);
  if (event.kind === "land") {
    return {
      strength: 0.18 + intensity * 0.32,
      radius: 0.28 + intensity * 0.26,
      ring: true,
    };
  }
  if (event.kind === "air_takeoff") {
    return {
      strength: 0.14 + intensity * 0.24,
      radius: 0.24 + intensity * 0.2,
      ring: true,
    };
  }
  if (intensity <= 0.05) return null;
  return {
    strength: 0.07 + intensity * 0.18,
    radius: 0.2 + intensity * 0.16,
    ring: false,
  };
}

function resolveDesiredBackend(
  requestedTier: RenderCapabilityTier,
  caps: ReactiveWaterCapabilities,
  needsBed: boolean,
  needsReflection: boolean,
): { backend: ReactiveWaterBackend; effectiveTier: RenderCapabilityTier; reason: string | null } {
  if (caps.contextLost) {
    return { backend: "lost", effectiveTier: "low-capability", reason: "webgl-context-lost" };
  }
  if (caps.isSoftware) {
    return { backend: "software", effectiveTier: "low-capability", reason: "software-webgl-renderer" };
  }
  if (requestedTier === "low-capability") {
    return { backend: "software", effectiveTier: "low-capability", reason: "low-capability-tier" };
  }
  if (!caps.waveTargetSupported) {
    return {
      backend: "software",
      effectiveTier: "low-capability",
      reason: caps.reason ?? "incomplete-wave-fbo",
    };
  }
  if (requestedTier === "high-desktop") {
    if (needsBed && !caps.bedDepthTextureSupported) {
      return {
        backend: "gpu-lite",
        effectiveTier: "balanced-laptop",
        reason: "incomplete-bed-depth-fbo",
      };
    }
    if (needsReflection && !caps.reflectorTargetSupported) {
      return {
        backend: "gpu-lite",
        effectiveTier: "balanced-laptop",
        reason: "incomplete-reflector-fbo",
      };
    }
    return { backend: "gpu-full", effectiveTier: "high-desktop", reason: null };
  }
  return { backend: "gpu-lite", effectiveTier: requestedTier, reason: null };
}

/**
 * Bounded, tiered reactive water system with fixed-dt 60 Hz wave simulation,
 * signed bathymetry, optional refracted bed capture, planar reflection,
 * authored GLSL style plug-ins, and opt-in Option A analytical shallow-water caustics.
 */
export function createReactiveWater(
  scene: THREE.Scene,
  options: ReactiveWaterOptions,
): ReactiveWaterHandle {
  const { renderer } = options;
  const fieldBounds: ResolvedBounds = resolveWaterBounds(options.bounds, "bounds");
  const surfaceBounds: ResolvedBounds = options.surface?.bounds
    ? resolveWaterBounds(options.surface.bounds, "surface.bounds")
    : fieldBounds;
  const waterY = Number.isFinite(options.y) ? options.y! : 0;
  const clipDry = options.surface?.clipDry ?? true;
  const heightScale =
    typeof options.wave?.heightScale === "number" &&
    Number.isFinite(options.wave.heightScale) &&
    options.wave.heightScale >= 0
      ? options.wave.heightScale
      : WATER_DEFAULT_HEIGHT_SCALE;
  const speedMps =
    typeof options.wave?.speedMps === "number" &&
    Number.isFinite(options.wave.speedMps) &&
    options.wave.speedMps > 0
      ? options.wave.speedMps
      : undefined;

  const caustics: ResolvedCausticsConfig = resolveCausticsConfig(options.caustics);
  const needsBed = Boolean(options.optics?.bedScene);
  const reflectionConfig = options.optics?.reflection ?? {};
  const needsReflection = reflectionConfig !== false;

  const initialViewport = readRendererViewport(renderer);
  let viewportWidth = initialViewport.width;
  let viewportHeight = initialViewport.height;
  let viewportDpr = initialViewport.dpr;
  let explicitTier = options.tier;
  const preferredTier = () =>
    explicitTier ?? detectRenderCapabilityTier(undefined, { width: viewportWidth, height: viewportHeight });
  let requestedTier = preferredTier();

  const probeCapabilities = () => probeReactiveWaterCapabilities(renderer, requestedTier === "low-capability");
  let caps = probeCapabilities();
  const bathymetrySupport = () => ({
    supportsHalfFloatLinear: caps.halfFloatLinearSupported,
    supportsFloatLinear: caps.floatLinearSupported,
    isWebGL2: caps.isWebGL2,
    maxTextureSize: caps.maxTextureSize,
  });
  const bakeRes: readonly [number, number] = caps.isSoftware || requestedTier === "low-capability"
    ? [Math.min(128, caps.maxTextureSize), Math.min(128, caps.maxTextureSize)]
    : [Math.min(256, caps.maxTextureSize), Math.min(256, caps.maxTextureSize)];

  const bathymetry: ResolvedBathymetry = createBathymetryResource({
    bounds: fieldBounds,
    depth: options.depth,
    bakeResolution: bakeRes,
    ...bathymetrySupport(),
  });

  const isWetCheck = options.isWet
    ? (x: number, z: number) => Boolean(options.isWet!(x, z))
    : bathymetry.isWetCpu;

  const sim = new WaterSimulationState(fieldBounds, isWetCheck);

  const sunDirection = options.lighting
    ? options.lighting.uniforms.uSunDirWorld.value.clone().normalize()
    : resolveSunVector(options.sunDirection);

  const currentPalette: WaterPalette = { ...options.palette };

  const group = new THREE.Group();
  group.name = "PressMakeReactiveWater";
  group.userData.pressmakeRole = "water";

  let activeBackend: ReactiveWaterBackend = "software";
  let effectiveTier: RenderCapabilityTier = requestedTier;
  let fallbackReason: string | null = null;
  let waveField: GpuWaveField | null = null;
  let bedCapture: BedCapturePass | null = null;
  let gpuSurface: GpuWaterSurface | null = null;
  let softwareSurface: SoftwareWaterSurface | null = null;
  let lastFrameRefraction = false;
  let lastFramePlanar = false;
  let lastPreparedTime = 0;
  let causticsClock = 0;
  let waveFadeStart: number | null = null;
  let hasBuiltBackend = false;
  let contextLost = caps.contextLost;
  let disposed = false;

  const invViewProjMatrix = new THREE.Matrix4();
  const viewProjMatrix = new THREE.Matrix4();

  const physicalSize = (): readonly [number, number] => [
    Math.max(1, Math.round(viewportWidth * viewportDpr)),
    Math.max(1, Math.round(viewportHeight * viewportDpr)),
  ];

  const disposeActiveBackend = (): void => {
    gpuSurface?.dispose();
    gpuSurface = null;
    softwareSurface?.dispose();
    softwareSurface = null;
    bedCapture?.dispose();
    bedCapture = null;
    waveField?.dispose();
    waveField = null;
    lastFrameRefraction = false;
    lastFramePlanar = false;
  };

  const resolveWaveResolution = (backend: "gpu-full" | "gpu-lite"): readonly [number, number] => {
    const defaultSize = backend === "gpu-full" ? 256 : 160;
    const requested = options.wave?.resolution ?? ([defaultSize, defaultSize] as const);
    return resolveWaterGrid(requested, caps.maxTextureSize, "wave.resolution");
  };

  const resolveSurfaceSegments = (
    backend: "gpu-full" | "gpu-lite" | "software",
  ): readonly [number, number] => {
    if (backend === "software") {
      return [1, 1];
    }
    const defaultSeg = backend === "gpu-full" ? 64 : 24;
    return resolveWaterGrid(options.surface?.segments ?? ([defaultSeg, defaultSeg] as const), 512, "surface.segments");
  };

  const buildBackend = (
    desired: { backend: ReactiveWaterBackend; effectiveTier: RenderCapabilityTier; reason: string | null },
  ): void => {
    if (desired.backend === "lost") {
      disposeActiveBackend();
      activeBackend = "lost";
      effectiveTier = "low-capability";
      fallbackReason = desired.reason ?? "webgl-context-lost";
      return;
    }

    const prevWave = waveField;
    const prevBed = bedCapture;
    const prevGpuSurface = gpuSurface;
    const prevSoftwareSurface = softwareSurface;

    let targetBackend = desired.backend;
    let targetTier = desired.effectiveTier;
    let targetReason = desired.reason;

    if (targetBackend === "gpu-full" || targetBackend === "gpu-lite") {
      let nextWave: GpuWaveField | null = null;
      let reuseWave = false;
      let nextBed: BedCapturePass | null = null;
      let nextGpuSurface: GpuWaterSurface | null = null;

      const tryBuildGpu = (mode: "gpu-full" | "gpu-lite"): void => {
        const waveRes = resolveWaveResolution(mode);
        const segs = resolveSurfaceSegments(mode);
        const size = physicalSize();

        // Retain a compatible existing wave field across gpu-full <-> gpu-lite swaps.
        if (
          prevWave &&
          prevWave.resolution[0] === waveRes[0] &&
          prevWave.resolution[1] === waveRes[1]
        ) {
          nextWave = prevWave;
          reuseWave = true;
        } else {
          nextWave = new GpuWaveField(renderer, fieldBounds, waveRes, bathymetry, speedMps);
          reuseWave = false;
        }

        if (mode === "gpu-full" && options.optics?.bedScene) {
          nextBed = new BedCapturePass({
            renderer,
            bedScene: options.optics.bedScene,
            physicalSize: size,
            scale: options.optics.bedScale ?? 0.75,
            maxTextureSize: caps.maxTextureSize,
          });
        }

        nextGpuSurface = new GpuWaterSurface({
          mode,
          renderer,
          fieldBounds,
          surfaceBounds,
          y: waterY,
          segments: segs,
          borrowedGeometry: options.surface?.geometry,
          clipDry,
          bathymetry,
          waveTexture: nextWave.texture,
          waveTexel: nextWave.texel,
          fieldCell: [nextWave.coeffs.dx, nextWave.coeffs.dz],
          heightScale,
          bedTextures: nextBed
            ? { color: nextBed.colorTexture, depth: nextBed.depthTexture }
            : null,
          reflection: mode === "gpu-full" ? reflectionConfig : false,
          physicalSize: size,
          maxTextureSize: caps.maxTextureSize,
          palette: currentPalette,
          sunDirection,
          style: options.style,
          caustics,
        });

        nextBed?.resize(...size);
        nextGpuSurface.resize(renderer, ...size);
      };

      const cleanupStagedGpu = (): void => {
        nextGpuSurface?.dispose();
        nextGpuSurface = null;
        nextBed?.dispose();
        nextBed = null;
        if (nextWave && !reuseWave) {
          nextWave.dispose();
        }
        nextWave = null;
        reuseWave = false;
      };

      if (targetBackend === "gpu-full") {
        try {
          tryBuildGpu("gpu-full");
        } catch (err) {
          cleanupStagedGpu();
          if (!(err instanceof WaterBackendError)) throw err;
          targetBackend = "gpu-lite";
          targetTier = "balanced-laptop";
          targetReason = err.message;
        }
      }

      if (targetBackend === "gpu-lite") {
        try {
          tryBuildGpu("gpu-lite");
        } catch (err) {
          cleanupStagedGpu();
          if (!(err instanceof WaterBackendError)) throw err;
          targetBackend = "software";
          targetTier = "low-capability";
          targetReason = err.message;
        }
      }

      if (nextWave && nextGpuSurface) {
        const committedWave: GpuWaveField = nextWave;
        const committedSurface: GpuWaterSurface = nextGpuSurface;
        const committedBed: BedCapturePass | null = nextBed;
        // Commit staged GPU resources before disposing old backend resources.
        group.add(committedSurface.mesh);
        waveField = committedWave;
        bedCapture = committedBed;
        gpuSurface = committedSurface;
        softwareSurface = null;
        activeBackend = targetBackend;
        effectiveTier = targetTier;
        fallbackReason = targetReason;
        lastFrameRefraction = lastFramePlanar = false;
        if (hasBuiltBackend && !reuseWave) waveFadeStart = lastPreparedTime;
        hasBuiltBackend = true;

        prevGpuSurface?.dispose();
        prevSoftwareSurface?.dispose();
        prevBed?.dispose();
        if (prevWave && !reuseWave) {
          prevWave.dispose();
        }
        return;
      }
    }

    // Software fallback: ZERO persistent water FBOs, single mesh in host scene pass.
    const swSegs = resolveSurfaceSegments("software");
    const softwareOptions = {
      renderer,
      fieldBounds,
      surfaceBounds,
      y: waterY,
      segments: swSegs,
      borrowedGeometry: options.surface?.geometry,
      clipDry,
      bathymetry,
      ripples: sim.softwareRipples,
      palette: currentPalette,
      sunDirection,
      style: options.style,
      caustics,
    };
    let nextSoftware: SoftwareWaterSurface;
    try {
      nextSoftware = new SoftwareWaterSurface(softwareOptions);
    } catch (err) {
      if (!(err instanceof WaterBackendError) || !options.style) throw err;
      targetReason = err.message;
      nextSoftware = new SoftwareWaterSurface({ ...softwareOptions, style: undefined });
    }

    group.add(nextSoftware.mesh);
    softwareSurface = nextSoftware;
    gpuSurface = null;
    bedCapture = null;
    waveField = null;
    activeBackend = "software";
    effectiveTier = "low-capability";
    fallbackReason = targetReason;
    lastFrameRefraction = false;
    lastFramePlanar = false;
    hasBuiltBackend = true;

    prevGpuSurface?.dispose();
    prevSoftwareSurface?.dispose();
    prevBed?.dispose();
    prevWave?.dispose();
  };

  const desiredBackend = () => resolveDesiredBackend(requestedTier, caps, needsBed, needsReflection);
  const changeRequestedTier = (tier: RenderCapabilityTier): void => {
    if (tier === requestedTier) return;
    const previousTier = requestedTier;
    const previousCaps = caps;
    requestedTier = tier;
    if (contextLost) return;
    try {
      caps = probeCapabilities();
      buildBackend(desiredBackend());
    } catch (error) {
      requestedTier = previousTier;
      caps = previousCaps;
      throw error;
    }
  };

  try {
    buildBackend(desiredBackend());
  } catch (err) {
    disposeActiveBackend();
    bathymetry.dispose();
    throw err;
  }
  scene.add(group);
  const unregisterGroup = registerWaterGroup(renderer, group);

  // Subscribe to optional ContactBus (unsubscribed cleanly in dispose()).
  const unsubscribeContacts = options.contacts?.bus
    ? options.contacts.bus.subscribe((event) => {
        if (disposed) return;
        if (options.contacts?.map) {
          const mapped = options.contacts.map(event);
          if (!mapped) return;
          sim.addImpulse(event.position[0], event.position[2], mapped.strength, mapped.radius, {
            ring: event.kind === "land" || event.kind === "air_takeoff",
            tick: event.tick,
          });
          return;
        }
        const mapped = mapDefaultContactEvent(event, waterY);
        if (!mapped) return;
        sim.addImpulse(event.position[0], event.position[2], mapped.strength, mapped.radius, {
          ring: mapped.ring,
          tick: event.tick,
        });
      })
    : null;

  // WebGL context loss / restoration handling.
  const canvas = renderer.domElement;
  const pauseForLostContext = (): void => {
    if (disposed || contextLost) return;
    contextLost = true;
    bumpRendererContextGeneration(renderer);
    disposeActiveBackend();
    activeBackend = "lost";
    effectiveTier = "low-capability";
    fallbackReason = "webgl-context-lost";
  };
  const onContextLost = (event: Event): void => {
    event.preventDefault();
    pauseForLostContext();
  };

  const onContextRestored = (): void => {
    if (disposed) return;
    caps = probeCapabilities();
    contextLost = caps.contextLost;
    bathymetry.configure(bathymetrySupport());
    buildBackend(desiredBackend());
  };

  canvas?.addEventListener?.("webglcontextlost", onContextLost);
  canvas?.addEventListener?.("webglcontextrestored", onContextRestored);

  return {
    group,

    addImpulse(
      x: number,
      z: number,
      strength: number,
      radius: number,
      impulseOpts?: ReactiveWaterImpulseOptions,
    ): void {
      if (disposed) return;
      sim.addImpulse(x, z, strength, radius, impulseOpts);
    },

    recordWakePoint(
      x: number,
      z: number,
      speed: number,
      wakeOpts?: ReactiveWaterWakeOptions,
    ): void {
      if (disposed) return;
      sim.recordWakePoint(x, z, speed, wakeOpts);
    },

    stepFixed(tick: number): void {
      if (disposed) return;
      sim.stepFixed(tick);
    },

    prepare(camera: THREE.Camera, frame?: ReactiveWaterFrameOptions): void {
      if (disposed || isWaterCaptureActive(renderer)) return;

      if (contextLost || renderer.getContext().isContextLost()) {
        pauseForLostContext();
        sim.drainAllStepsWithoutGpu();
        return;
      }

      const seconds =
        typeof frame?.time === "number" && Number.isFinite(frame.time)
          ? frame.time
          : sim.simulationTime;
      const advancing = sim.queuedStepCount > 0 || seconds !== lastPreparedTime;

      const waves =
        typeof frame?.waves === "number" && Number.isFinite(frame.waves)
          ? Math.max(0, frame.waves)
          : 1;
      const reducedMotion = Boolean(frame?.reducedMotion);
      if (caustics.enabled && !reducedMotion) {
        causticsClock = seconds;
      }

      if (options.lighting) {
        sunDirection.copy(options.lighting.uniforms.uSunDirWorld.value);
        if (sunDirection.lengthSq() > 1e-10) sunDirection.normalize();
        else sunDirection.copy(DEFAULT_SUN_DIRECTION);
      }
      const exposure = Math.max(
        Number.isFinite(renderer.toneMappingExposure) ? renderer.toneMappingExposure : 1,
        0.0001,
      );

      if (activeBackend === "software" && softwareSurface) {
        sim.drainAllStepsWithoutGpu();
        softwareSurface.uniforms.uTime!.value = seconds;
        softwareSurface.uniforms.uWaves!.value = waves;
        if (caustics.enabled) {
          (softwareSurface.uniforms.uLight!.value as THREE.Vector3).copy(sunDirection);
          softwareSurface.uniforms.uCausticsTime!.value = causticsClock;
          softwareSurface.uniforms.uExposure!.value = exposure;
        }
        lastPreparedTime = seconds;
        return;
      }

      if (!waveField || !gpuSurface) return;

      // Advance fixed-dt wave field in strict order (max 3 ticks per presentation).
      const batches = sim.prepareBatchesForPresentation();
      for (const batch of batches) {
        waveField.stepOnce(batch.impulses);
        if (renderer.getContext().isContextLost()) {
          pauseForLostContext();
          sim.drainAllStepsWithoutGpu();
          return;
        }
        sim.commitOneStep();
      }

      const trailCount = sim.packGpuTrail(
        seconds,
        gpuSurface.trail,
        gpuSurface.uniforms.uWakeBound!.value as THREE.Vector4,
      );
      const ringCount = sim.packGpuRings(
        seconds,
        gpuSurface.rings,
        gpuSurface.uniforms.uRingBound!.value as THREE.Vector4,
      );

      gpuSurface.uniforms.uHeight!.value = waveField.texture;
      gpuSurface.uniforms.uTime!.value = seconds;
      const fieldFade = waveFadeStart === null ? 1 : clampNumber((seconds - waveFadeStart) / 0.15, 0, 1);
      if (fieldFade === 1) waveFadeStart = null;
      gpuSurface.uniforms.uWaves!.value = waves * fieldFade;
      gpuSurface.uniforms.uTrailCount!.value = trailCount;
      gpuSurface.uniforms.uRingCount!.value = ringCount;
      (gpuSurface.uniforms.uLight!.value as THREE.Vector3).copy(sunDirection);

      if (camera instanceof THREE.PerspectiveCamera) {
        gpuSurface.uniforms.uAspect!.value = Number.isFinite(camera.aspect) && camera.aspect > 0 ? camera.aspect : 1;
        (gpuSurface.uniforms.uNearFar!.value as THREE.Vector2).set(camera.near, camera.far);
      }

      if (caustics.enabled) {
        gpuSurface.uniforms.uCausticsTime!.value = causticsClock;
        gpuSurface.uniforms.uExposure!.value = exposure;
        if (bedCapture) {
          viewProjMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
          invViewProjMatrix.copy(viewProjMatrix).invert();
          (gpuSurface.uniforms.uInvViewProj!.value as THREE.Matrix4).copy(invViewProjMatrix);
        }
      }

      if (activeBackend === "gpu-full") {
        const unsupported = isUnsupportedOpticsCamera(renderer, camera);
        gpuSurface.uniforms.uUseBedRefraction!.value = 0;
        lastFrameRefraction = false;
        if (unsupported) {
          gpuSurface.uniforms.uUsePlanarReflection!.value = 0;
          lastFramePlanar = false;
        } else {
          if (bedCapture) {
            bedCapture.capture(camera);
            gpuSurface.uniforms.uUseBedRefraction!.value = 1;
            lastFrameRefraction = true;
          }

          if (gpuSurface.hasPlanarReflection) {
            gpuSurface.armReflectionIfDue(advancing);
            gpuSurface.uniforms.uUsePlanarReflection!.value = 1;
            lastFramePlanar = true;
          } else {
            gpuSurface.uniforms.uUsePlanarReflection!.value = 0;
            lastFramePlanar = false;
          }
        }
      } else {
        gpuSurface.uniforms.uUseBedRefraction!.value = 0;
        gpuSurface.uniforms.uUsePlanarReflection!.value = 0;
        lastFrameRefraction = false;
        lastFramePlanar = false;
      }

      lastPreparedTime = seconds;
    },

    resize(width: number, height: number, dpr?: number): void {
      if (disposed) return;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
      const previousSize = physicalSize();
      viewportWidth = Math.max(1, width);
      viewportHeight = Math.max(1, height);
      if (typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0) {
        viewportDpr = dpr;
      } else if (typeof renderer.getPixelRatio === "function") {
        const currentDpr = renderer.getPixelRatio();
        if (Number.isFinite(currentDpr) && currentDpr > 0) viewportDpr = currentDpr;
      }
      const tier = preferredTier();
      if (tier !== requestedTier) {
        changeRequestedTier(tier);
        return;
      }
      if (contextLost) return;
      const size = physicalSize();
      const desired = desiredBackend();
      if (activeBackend === "gpu-lite" && desired.backend === "gpu-full" &&
          (fallbackReason === "incomplete-bed-depth-fbo" || fallbackReason === "incomplete-reflector-fbo") &&
          (size[0] !== previousSize[0] || size[1] !== previousSize[1])) {
        buildBackend(desired);
        return;
      }
      try {
        bedCapture?.resize(...size);
        gpuSurface?.resize(renderer, ...size);
      } catch (err) {
        if (!(err instanceof WaterBackendError)) throw err;
        buildBackend({ backend: "gpu-lite", effectiveTier: "balanced-laptop", reason: err.message });
      }
    },

    setTier(tier: RenderCapabilityTier): void {
      if (disposed) return;
      changeRequestedTier(tier);
      explicitTier = tier;
    },

    setPalette(palette: WaterPalette): void {
      if (disposed) return;
      Object.assign(currentPalette, palette);
      gpuSurface?.setPalette(palette);
      softwareSurface?.setPalette(palette);
    },

    getStatus(): Readonly<ReactiveWaterStatus> {
      return {
        backend: activeBackend,
        tier: effectiveTier,
        reason: fallbackReason,
        refraction: activeBackend === "gpu-full" && lastFrameRefraction,
        planarReflection: activeBackend === "gpu-full" && lastFramePlanar,
        droppedSteps: sim.droppedSteps,
      };
    },

    reset(): void {
      if (disposed) return;
      if (!contextLost) waveField?.reset();
      sim.reset();
      lastPreparedTime = 0;
      causticsClock = 0;
      waveFadeStart = null;
      gpuSurface?.reset();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      canvas?.removeEventListener?.("webglcontextlost", onContextLost);
      canvas?.removeEventListener?.("webglcontextrestored", onContextRestored);
      unsubscribeContacts?.();
      unregisterGroup();
      disposeActiveBackend();
      bathymetry.dispose();
      group.removeFromParent();
      sim.reset();
    },
  };
}
