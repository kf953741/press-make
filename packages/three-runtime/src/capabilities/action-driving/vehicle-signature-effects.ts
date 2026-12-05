import * as THREE from "three";
import type { SplineRoadTrack } from "../../arcade-car-physics.js";
import type { ContactBus, ContactEvent, Vec3Tuple } from "../../contact-bus.js";
import { clamp, readVec3 } from "../../hero-presentation-utils.js";
import { createSeededRng } from "../../physics.js";
import type { CinemaLookPreset } from "../../render-pipeline.js";
import {
  createDualTireSkidSystem,
  createNitroExhaustSystem,
  type DualSkidMarksHandle,
  type NitroExhaustHandle,
} from "../../street-track.js";
import {
  createMergedCelSmoke,
  createUnboundGraffitiVfx,
  type MergedCelSmokeHandle,
  type UnboundGraffitiVfxHandle,
  type VfxVec3Like,
} from "../../stylized-vfx.js";

export interface SignatureEffectsOptions {
  readonly look?: CinemaLookPreset;
  /** Optional objectId filter (defaults to heroMount.userData.pressmakeObjectId when present) so rival events never trigger player VFX. */
  readonly objectId?: string;
  /** Optional hero body mount for exhaust plumes & graffiti wings (auto-synced mount created if omitted). */
  readonly heroMount?: THREE.Object3D;
  /** Optional SplineRoadTrack to ground dual tire skid marks cleanly onto banked road decks. */
  readonly track?: SplineRoadTrack;
  /** Enable dual tire skid marks even when no track is provided (default true if track provided). */
  readonly enableSkids?: boolean;
  readonly wheelTrackHalf?: number;
  readonly tireWidth?: number;
  readonly exhaustOffsets?: readonly Vec3Tuple[];
  readonly sunDirection?: VfxVec3Like;
  readonly viewportAspect?: number;
  readonly intensity?: number;
  readonly reducedMotion?: boolean;
  readonly maxShards?: number;
  readonly seed?: number;
}

export interface SignatureEffectsHeroState {
  readonly position?: VfxVec3Like;
  readonly heading?: number;
  readonly speed?: number;
  readonly slip?: number;
  readonly drifting?: boolean;
  readonly driftIntensity?: number;
  readonly boosting?: boolean;
  readonly boost?: number;
  readonly bank?: number;
  readonly trackS?: number;
  readonly forward?: VfxVec3Like;
  readonly right?: VfxVec3Like;
  readonly viewportAspect?: number;
}

export interface SignatureEffectsStats {
  readonly activeSmokePuffs: number;
  readonly activeSparks: number;
  readonly activeShards: number;
  readonly skidPoints: number;
  readonly intensity: number;
  readonly reducedMotion: boolean;
}

export interface SignatureEffectsHandle {
  readonly group: THREE.Group;
  readonly look: CinemaLookPreset;
  readonly celSmoke: MergedCelSmokeHandle | null;
  readonly unboundVfx: UnboundGraffitiVfxHandle | null;
  readonly skids: (DualSkidMarksHandle & { breakTrack(): void }) | null;
  readonly exhaust: NitroExhaustHandle;
  readonly exhaustLight: THREE.PointLight;
  readonly impactShards: THREE.InstancedMesh;
  setTuning(intensity: number, reducedMotion?: boolean): void;
  update(dt: number, heroState?: SignatureEffectsHeroState): void;
  reset(seed?: number): void;
  getStats(): SignatureEffectsStats;
  dispose(): void;
}

interface ImpactShardSlot {
  active: boolean;
  age: number;
  life: number;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  vrx: number;
  vry: number;
  vrz: number;
  scale: number;
  groundY: number;
}

/**
 * Composes all vehicle/driving signature action VFX from ONE authoritative ContactBus:
 * - Bold ground-hugging merged-silhouette cel drift smoke (`stylized-cel`) OR Unbound calligraphic
 *   graffiti wings + cel plasma exhaust + parabolic drift sparks (`unbound-neon`)
 * - Bank-conforming dual tire skid marks (`createDualTireSkidSystem` when `track` or `enableSkids` set)
 * - Twin dynamic nitro exhaust plumes with road glow PointLight
 * - Pooled faceted impact burst shards on landings, hazards, and objective hits
 */
export function createSignatureEffects(
  scene: THREE.Scene,
  bus: ContactBus,
  opts: SignatureEffectsOptions = {},
): SignatureEffectsHandle {
  const look: CinemaLookPreset = opts.look ?? "stylized-cel";
  const initialSeed = opts.seed ?? 4242;
  let rng = createSeededRng(initialSeed);
  let intensity = clamp(opts.intensity ?? 1.0, 0, 2.0);
  let reducedMotion = Boolean(opts.reducedMotion);
  let disposed = false;
  let elapsed = 0;
  let smokeAccum = 0;
  let busBoostPulse = 0;
  let wasDrifting = false;

  const group = new THREE.Group();
  group.name = "PressMakeSignatureEffects";
  group.userData.pressmakeRole = "vfx";
  scene.add(group);

  const ownMount = !opts.heroMount;
  const mount = opts.heroMount ?? new THREE.Group();
  const mountObjectId =
    typeof opts.heroMount?.userData?.pressmakeObjectId === "string" &&
    opts.heroMount.userData.pressmakeObjectId.trim()
      ? opts.heroMount.userData.pressmakeObjectId.trim()
      : typeof opts.heroMount?.parent?.userData?.pressmakeObjectId === "string" &&
          opts.heroMount.parent.userData.pressmakeObjectId.trim()
        ? opts.heroMount.parent.userData.pressmakeObjectId.trim()
        : undefined;
  const expectedObjectId =
    typeof opts.objectId === "string" && opts.objectId.trim()
      ? opts.objectId.trim()
      : mountObjectId;
  if (ownMount) {
    mount.name = "PressMakeSignatureHeroMount";
    mount.userData.pressmakeRole = "vfx";
    group.add(mount);
  }

  const celSmoke =
    look === "stylized-cel"
      ? createMergedCelSmoke(scene, null, {
          style: "bold-drift-plume",
          groundHug: true,
          ...(opts.sunDirection ? { sunDirection: opts.sunDirection } : {}),
          ...(opts.viewportAspect !== undefined ? { viewportAspect: opts.viewportAspect } : {}),
          seed: initialSeed ^ 0x11a3,
        })
      : null;

  const unboundVfx =
    look === "unbound-neon"
      ? createUnboundGraffitiVfx(mount, null, {
          exhaustLayout: "dual",
          ...(opts.exhaustOffsets ? { exhaustOffsets: opts.exhaustOffsets } : {}),
          worldParent: scene,
          seed: initialSeed ^ 0x22b5,
        })
      : null;

  const skids =
    opts.track || opts.enableSkids
      ? createDualTireSkidSystem(scene, {
          ...(opts.track ? { track: opts.track } : {}),
          ...(opts.wheelTrackHalf !== undefined ? { wheelTrackHalf: opts.wheelTrackHalf } : {}),
          ...(opts.tireWidth !== undefined ? { tireWidth: opts.tireWidth } : {}),
        })
      : null;

  const leftExhaust: readonly [number, number, number] = opts.exhaustOffsets?.[0] ?? [-0.42, 0.32, 2.24];
  const rightExhaust: readonly [number, number, number] =
    opts.exhaustOffsets?.[1] ?? [-leftExhaust[0], leftExhaust[1], leftExhaust[2]];
  const exhaust = createNitroExhaustSystem(mount, {
    leftOffset: leftExhaust,
    rightOffset: rightExhaust,
  });

  const exhaustLight = new THREE.PointLight(look === "unbound-neon" ? 0x00d8ff : 0xff9f38, 0, 12, 1.8);
  exhaustLight.name = "SignatureNitroRoadGlow";
  exhaustLight.userData.pressmakeRole = "vfx";
  exhaustLight.position.set(0, 0.42, Math.max(leftExhaust[2], rightExhaust[2]) + 0.55);
  mount.add(exhaustLight);

  const maxShards = Math.max(12, Math.floor(opts.maxShards ?? 64));
  const shardGeo = new THREE.TetrahedronGeometry(0.14, 0);
  const shardMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    toneMapped: false,
  });
  const impactShards = new THREE.InstancedMesh(shardGeo, shardMat, maxShards);
  impactShards.name = "SignatureImpactShards";
  impactShards.userData.pressmakeRole = "vfx";
  impactShards.frustumCulled = false;
  impactShards.count = 0;
  group.add(impactShards);

  const shardPalette =
    look === "unbound-neon"
      ? [new THREE.Color(0x00e5ff), new THREE.Color(0xb8ff2c), new THREE.Color(0xff1e84)]
      : [new THREE.Color(0xffd166), new THREE.Color(0xff6b35), new THREE.Color(0xfff4d6)];
  for (let i = 0; i < maxShards; i++) {
    impactShards.setColorAt(i, shardPalette[i % shardPalette.length]!);
  }
  if (impactShards.instanceColor) impactShards.instanceColor.needsUpdate = true;

  const shardSlots: ImpactShardSlot[] = Array.from({ length: maxShards }, () => ({
    active: false,
    age: 0,
    life: 0.5,
    px: 0,
    py: 0,
    pz: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    rx: 0,
    ry: 0,
    rz: 0,
    vrx: 0,
    vry: 0,
    vrz: 0,
    scale: 1,
    groundY: 0,
  }));
  let shardCursor = 0;
  let activeShardCount = 0;
  const dummy = new THREE.Object3D();

  const syncShards = (): void => {
    let idx = 0;
    for (let i = 0; i < maxShards; i++) {
      const s = shardSlots[i]!;
      if (!s.active) continue;
      const t = clamp(s.age / Math.max(s.life, 0.001), 0, 1);
      const sc = Math.max(0.02, s.scale * (1 - t * 0.85));
      dummy.position.set(s.px, s.py, s.pz);
      dummy.rotation.set(s.rx, s.ry, s.rz);
      dummy.scale.set(sc * 1.4, sc * 0.65, sc);
      dummy.updateMatrix();
      impactShards.setMatrixAt(idx, dummy.matrix);
      idx += 1;
    }
    activeShardCount = idx;
    impactShards.count = idx;
    impactShards.instanceMatrix.needsUpdate = true;
  };

  const emitShardBurst = (origin: Vec3Tuple, count: number, power: number): void => {
    if (disposed || intensity <= 0.01) return;
    const scaledCount = Math.max(1, Math.round(count * intensity * (reducedMotion ? 0.35 : 1)));
    for (let i = 0; i < scaledCount; i++) {
      const s = shardSlots[shardCursor]!;
      shardCursor = (shardCursor + 1) % maxShards;
      const angle = (i / scaledCount) * Math.PI * 2 + (rng() - 0.5) * 0.65;
      const spd = (2.8 + rng() * 5.2) * power;
      s.active = true;
      s.age = 0;
      s.life = 0.34 + rng() * 0.36;
      s.groundY = origin[1];
      s.px = origin[0] + (rng() - 0.5) * 0.3;
      s.py = origin[1] + 0.18 + rng() * 0.25;
      s.pz = origin[2] + (rng() - 0.5) * 0.3;
      s.vx = Math.cos(angle) * spd;
      s.vy = (2.4 + rng() * 4.4) * power;
      s.vz = Math.sin(angle) * spd;
      s.rx = rng() * Math.PI * 2;
      s.ry = rng() * Math.PI * 2;
      s.rz = rng() * Math.PI * 2;
      s.vrx = (rng() - 0.5) * 14;
      s.vry = (rng() - 0.5) * 14;
      s.vrz = (rng() - 0.5) * 14;
      s.scale = (0.75 + rng() * 0.7) * Math.min(1.35, 0.7 + intensity * 0.45);
    }
    syncShards();
  };

  const onContactEvent = (ev: ContactEvent): void => {
    if (disposed || intensity <= 0.01) return;
    if (ev.objectId) {
      if (expectedObjectId) {
        if (ev.objectId !== expectedObjectId) return;
      } else if (/^(?:rival|opponent|ai[_-]?)/i.test(ev.objectId)) {
        return;
      }
    }
    if (ev.kind === "boost_ignite" || ev.kind === "boost_tick") {
      busBoostPulse = Math.max(busBoostPulse, clamp(ev.intensity, 0.45, 1.0));
    } else if (ev.kind === "ground_carve" && ev.intensity > 0.12) {
      if (celSmoke) {
        const count = reducedMotion ? 1 : ev.intensity > 0.55 ? 3 : 2;
        const scaledCount = Math.max(1, Math.round(count * Math.min(1.5, intensity)));
        for (let i = 0; i < scaledCount; i++) {
          celSmoke.emit(
            [
              ev.position[0] + (rng() - 0.5) * 0.5,
              ev.position[1] + 0.14,
              ev.position[2] + (rng() - 0.5) * 0.5,
            ],
            [
              ev.velocity[0] * -0.22 + (rng() - 0.5) * 2.6,
              0.38 + rng() * 0.42,
              ev.velocity[2] * -0.22 + (rng() - 0.5) * 2.6,
            ],
            (0.66 + ev.intensity * 0.46 + rng() * 0.2) * Math.min(1.3, 0.65 + intensity * 0.4),
            1.02 + rng() * 0.42,
          );
        }
      }
      if (unboundVfx && ev.intensity > 0.2) {
        const count = reducedMotion ? 1 : Math.max(1, Math.round(3 * Math.min(1.5, intensity)));
        for (let i = 0; i < count; i++) {
          unboundVfx.emitSpark(
            [ev.position[0], ev.position[1] + 0.04, ev.position[2]],
            [
              -ev.velocity[0] * 0.35 + (rng() - 0.5) * 6.0,
              2.4 + rng() * 3.8,
              -ev.velocity[2] * 0.35 + (rng() - 0.5) * 6.0,
            ],
            rng() > 0.72,
          );
        }
      }
    } else if (ev.kind === "hazard_hit") {
      emitShardBurst(ev.position, 14, 0.9 + ev.intensity * 0.6);
      if (unboundVfx) {
        const count = reducedMotion ? 2 : Math.max(2, Math.round(8 * Math.min(1.5, intensity)));
        for (let i = 0; i < count; i++) {
          unboundVfx.emitSpark(
            [ev.position[0], ev.position[1] + 0.06, ev.position[2]],
            [
              -ev.velocity[0] * 0.35 + (rng() - 0.5) * 7.2,
              2.8 + rng() * 4.6,
              -ev.velocity[2] * 0.35 + (rng() - 0.5) * 7.2,
            ],
            rng() > 0.68,
          );
        }
      }
    } else if (ev.kind === "land" && ev.intensity > 0.2) {
      if (celSmoke) {
        const count = reducedMotion ? 2 : 4;
        for (let i = 0; i < count; i++) {
          const angle = (i / count) * Math.PI * 2 + rng() * 0.5;
          celSmoke.emit(
            [ev.position[0] + Math.cos(angle) * 0.42, ev.position[1] + 0.14, ev.position[2] + Math.sin(angle) * 0.42],
            [Math.cos(angle) * 2.4, 0.5 + rng() * 0.4, Math.sin(angle) * 2.4],
            0.62 + ev.intensity * 0.35,
            0.78 + rng() * 0.32,
          );
        }
      }
      if (ev.intensity > 0.25) {
        emitShardBurst(ev.position, 8, 0.65 + ev.intensity * 0.5);
      }
    } else if (ev.kind === "objective_hit" || ev.kind === "rescue_complete") {
      emitShardBurst(ev.position, 12, 0.85 + ev.intensity * 0.4);
    }
  };

  const unsubscribe = bus.subscribe(onContactEvent);
  const tmpPos = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3(0, 0, -1);
  const tmpRight = new THREE.Vector3(1, 0, 0);
  const tmpRearL = new THREE.Vector3();
  const tmpRearR = new THREE.Vector3();

  return {
    group,
    look,
    celSmoke,
    unboundVfx,
    skids,
    exhaust,
    exhaustLight,
    impactShards,
    setTuning(nextIntensity: number, nextReducedMotion?: boolean): void {
      if (disposed) return;
      if (Number.isFinite(nextIntensity)) {
        intensity = clamp(nextIntensity, 0, 2.0);
      }
      if (nextReducedMotion !== undefined) {
        reducedMotion = Boolean(nextReducedMotion);
      }
    },
    update(dt: number, heroState?: SignatureEffectsHeroState): void {
      if (disposed) return;
      const step = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
      if (!reducedMotion) elapsed += step;
      busBoostPulse = Math.max(0, busBoostPulse - step * 1.9);

      if (heroState?.viewportAspect !== undefined && celSmoke) {
        celSmoke.setViewportAspect(heroState.viewportAspect);
      }

      if (ownMount && heroState?.position) {
        readVec3(heroState.position, mount.position);
        if (typeof heroState.heading === "number" && Number.isFinite(heroState.heading)) {
          mount.rotation.set(0, heroState.heading, 0);
        }
      }

      const heading = heroState?.heading ?? mount.rotation.y;
      if (heroState?.forward) {
        readVec3(heroState.forward, tmpFwd).normalize();
      } else {
        tmpFwd.set(-Math.sin(heading), 0, -Math.cos(heading));
      }
      if (heroState?.right) {
        readVec3(heroState.right, tmpRight).normalize();
      } else {
        tmpRight.set(Math.cos(heading), 0, -Math.sin(heading));
      }
      if (heroState?.position) {
        readVec3(heroState.position, tmpPos);
      } else {
        mount.getWorldPosition(tmpPos);
      }

      const slipAbs = Math.abs(heroState?.slip ?? 0);
      const drifting = Boolean(heroState?.drifting) || slipAbs > 0.18;
      const driftStrength = clamp(heroState?.driftIntensity ?? (drifting ? Math.max(0.45, slipAbs) : 0), 0, 1);
      const boostStrength = clamp(
        Math.max(busBoostPulse, heroState?.boost ?? (heroState?.boosting ? 1 : 0)) * intensity,
        0,
        1.5,
      );

      const showExhaust = boostStrength > 0.05 && intensity > 0.01;
      exhaust.update(showExhaust, reducedMotion ? Math.min(0.65, boostStrength) : boostStrength, elapsed);
      const flicker = reducedMotion ? 1.0 : 0.88 + 0.14 * Math.sin(elapsed * 46);
      exhaustLight.intensity = showExhaust ? boostStrength * (look === "unbound-neon" ? 9.5 : 6.2) * flicker : 0;

      if (celSmoke) {
        if (drifting && intensity > 0.01 && step > 0) {
          const rate = (reducedMotion ? 8 : 28) * clamp(intensity, 0.25, 1.8) * (0.55 + driftStrength * 0.65);
          smokeAccum += step * rate;
          const wheelHalf = opts.wheelTrackHalf ?? 0.82;
          while (smokeAccum >= 1) {
            smokeAccum -= 1;
            tmpRearL.copy(tmpPos).addScaledVector(tmpRight, -wheelHalf).addScaledVector(tmpFwd, -1.28);
            tmpRearR.copy(tmpPos).addScaledVector(tmpRight, wheelHalf).addScaledVector(tmpFwd, -1.28);
            const tire = rng() > 0.5 ? tmpRearR : tmpRearL;
            const sideSign = tire === tmpRearR ? 1 : -1;
            celSmoke.emit(
              [tire.x + (rng() - 0.5) * 0.24, tire.y + 0.16, tire.z + (rng() - 0.5) * 0.24],
              [
                -tmpFwd.x * (2.4 + rng() * 1.4) + tmpRight.x * sideSign * (0.9 + rng() * 1.4),
                0.35 + rng() * 0.42,
                -tmpFwd.z * (2.4 + rng() * 1.4) + tmpRight.z * sideSign * (0.9 + rng() * 1.4),
              ],
              (0.68 + driftStrength * 0.42 + rng() * 0.18) * Math.min(1.3, 0.65 + intensity * 0.4),
              0.95 + rng() * 0.42,
            );
          }
        }
        celSmoke.update(step);
      }

      if (unboundVfx) {
        unboundVfx.update(step, {
          nitro: boostStrength,
          drift: drifting ? driftStrength * Math.min(1, intensity) : 0,
          speedNorm: clamp((heroState?.speed ?? 0) / 45, 0, 1),
          reducedMotion,
          forward: tmpFwd,
          right: tmpRight,
        });
      }

      if (skids) {
        if (drifting && heroState?.position && intensity > 0.01) {
          skids.stamp(
            tmpPos.x,
            tmpPos.y,
            tmpPos.z,
            heading,
            driftStrength,
            heroState.bank ?? 0,
            heroState.trackS,
          );
          wasDrifting = true;
        } else if (wasDrifting) {
          skids.breakTrack();
          wasDrifting = false;
        }
      }

      if (step > 0 && activeShardCount > 0) {
        const drag = Math.pow(0.6, step);
        for (let i = 0; i < maxShards; i++) {
          const s = shardSlots[i]!;
          if (!s.active) continue;
          s.age += step;
          if (s.age >= s.life) {
            s.active = false;
            continue;
          }
          s.vy -= 14.5 * step;
          s.vx *= drag;
          s.vz *= drag;
          s.px += s.vx * step;
          s.py += s.vy * step;
          s.pz += s.vz * step;
          if (s.py < s.groundY + 0.04) {
            s.py = s.groundY + 0.04;
            s.vy = Math.abs(s.vy) * 0.38;
          }
          s.rx += s.vrx * step;
          s.ry += s.vry * step;
          s.rz += s.vrz * step;
        }
        syncShards();
      }
    },
    reset(seed?: number): void {
      if (disposed) return;
      rng = createSeededRng(seed ?? initialSeed);
      elapsed = 0;
      smokeAccum = 0;
      busBoostPulse = 0;
      wasDrifting = false;
      celSmoke?.reset(seed !== undefined ? seed ^ 0x11a3 : undefined);
      unboundVfx?.reset(seed !== undefined ? seed ^ 0x22b5 : undefined);
      skids?.reset();
      exhaust.update(false, 0, 0);
      exhaustLight.intensity = 0;
      shardCursor = 0;
      for (const s of shardSlots) {
        s.active = false;
        s.age = 0;
      }
      syncShards();
    },
    getStats(): SignatureEffectsStats {
      return {
        activeSmokePuffs: celSmoke?.activeCount() ?? 0,
        activeSparks: unboundVfx?.activeSparkCount() ?? 0,
        activeShards: activeShardCount,
        skidPoints: skids?.pointCount() ?? 0,
        intensity,
        reducedMotion,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      celSmoke?.dispose();
      unboundVfx?.dispose();
      skids?.dispose();
      exhaust.dispose();
      exhaustLight.removeFromParent();
      impactShards.removeFromParent();
      impactShards.dispose();
      shardGeo.dispose();
      shardMat.dispose();
      group.removeFromParent();
      group.clear();
      activeShardCount = 0;
    },
  };
}
