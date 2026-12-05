import * as THREE from "three";
import { ContactBus, type ContactEvent, type SurfaceMaterial } from "./contact-bus.js";

export interface ContactVfxPalette {
  readonly surfacePrimary: number;
  readonly boostCore: number;
  readonly boostHalo: number;
  readonly celebration: number;
}

export interface ContactVfxHandle {
  update(dt: number): void;
  setIntensity(scale: number): void;
  activeParticles(): number;
  totalSpawned(): number;
  reset(seed?: number): void;
  dispose(): void;
}

interface ParticleSlot {
  active: boolean;
  age: number;
  life: number;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  color: THREE.Color;
}

/**
 * Contact-event-driven instanced 3D particle system.
 * Emits crisp powder/sand roost spray from carving contacts, inked contrast plumes on boost,
 * and radial rings on landings/rescues without heavy screen-blocking fog ribbons.
 */
export function createContactVfxSystem(
  scene: THREE.Scene,
  bus: ContactBus,
  palette?: Partial<ContactVfxPalette>,
  maxParticles = 240,
): ContactVfxHandle {
  const colors = {
    surfacePrimary: new THREE.Color(palette?.surfacePrimary ?? 0xf3d4a4),
    boostCore: new THREE.Color(palette?.boostCore ?? 0xffb703),
    boostHalo: new THREE.Color(palette?.boostHalo ?? 0xffcb69),
    celebration: new THREE.Color(palette?.celebration ?? 0x38bdf8),
  };

  const geo = new THREE.SphereGeometry(0.18, 10, 6);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.65,
    depthWrite: false,
  });
  const alphas = new THREE.InstancedBufferAttribute(new Float32Array(maxParticles), 1);
  geo.setAttribute("particleAlpha", alphas);
  mat.onBeforeCompile = shader => {
    shader.vertexShader = "attribute float particleAlpha; varying float vAlpha;\n" +
      shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nvAlpha = particleAlpha;");
    shader.fragmentShader = "varying float vAlpha;\n" +
      shader.fragmentShader.replace("#include <color_fragment>", "#include <color_fragment>\ndiffuseColor.a *= vAlpha;");
  };
  const mesh = new THREE.InstancedMesh(geo, mat, maxParticles);
  mesh.userData.pressmakeRole = "vfx";
  mesh.count = 0;
  mesh.frustumCulled = false;
  scene.add(mesh);

  const slots: ParticleSlot[] = Array.from({ length: maxParticles }, () => ({
    active: false,
    age: 0,
    life: 0.5,
    px: 0,
    py: 0,
    pz: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    size: 0.5,
    color: new THREE.Color(0xffffff),
  }));

  let cursor = 0;
  let spawned = 0;
  let intensityScale = 1;
  let rngState = 0x51a7c3d1;
  let emissionRemainder = 0;
  function emissionCount(base: number): number {
    emissionRemainder += base * intensityScale;
    const count = Math.floor(emissionRemainder);
    emissionRemainder -= count;
    return count;
  }
  const rand = () => {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
    return rngState / 4294967296;
  };

  function emitOne(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    size: number,
    color: THREE.Color,
  ): void {
    const slot = slots[cursor]!;
    cursor = (cursor + 1) % maxParticles;
    slot.active = true;
    slot.age = 0;
    slot.life = life;
    slot.px = x;
    slot.py = y;
    slot.pz = z;
    slot.vx = vx;
    slot.vy = vy;
    slot.vz = vz;
    slot.size = size * (0.65 + 0.35 * intensityScale);
    slot.color.copy(color);
    spawned += 1;
  }

  function handleEvent(ev: ContactEvent): void {
    if (intensityScale <= 0.01) return;
    if (ev.kind === "ground_carve") {
      const count = emissionCount(Math.max(2, ev.intensity * 3));
      for (let i = 0; i < count; i++) {
        const spread = (rand() - 0.5) * 3.8;
        emitOne(
          ev.position[0] + (rand() - 0.5) * 0.6,
          ev.position[1] + 0.14,
          ev.position[2] + (rand() - 0.5) * 0.6,
          -ev.velocity[0] * 0.18 + spread,
          1.4 + rand() * 2.8 * ev.intensity,
          -ev.velocity[2] * 0.18 + (rand() - 0.5) * 3.8,
          0.35 + rand() * 0.35,
          0.55 + rand() * 0.6,
          colors.surfacePrimary,
        );
      }
    } else if (ev.kind === "boost_ignite" || ev.kind === "boost_tick") {
      const count = emissionCount(ev.kind === "boost_ignite" ? 10 : 4);
      for (let i = 0; i < count; i++) {
        const isHalo = i % 3 === 0;
        emitOne(
          ev.position[0] + (rand() - 0.5) * 0.5,
          ev.position[1] + 0.9 + (rand() - 0.5) * 0.4,
          ev.position[2] + (rand() - 0.5) * 0.5,
          -ev.velocity[0] * 0.25 + (rand() - 0.5) * 2.8,
          (rand() - 0.2) * 2.6,
          -ev.velocity[2] * 0.25 + (rand() - 0.5) * 2.8,
          0.28 + rand() * 0.3,
          isHalo ? 1.15 : 0.72,
          isHalo ? colors.boostHalo : colors.boostCore,
        );
      }
    } else if (ev.kind === "land" || ev.kind === "objective_hit" || ev.kind === "rescue_complete") {
      const ringColor = ev.kind === "land" ? colors.surfacePrimary : colors.celebration;
      const count = emissionCount(ev.kind === "land" ? 12 : 18);
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2;
        const spd = ev.kind === "land" ? 3.5 + ev.intensity * 4.5 : 5.5 + rand() * 4;
        emitOne(
          ev.position[0],
          ev.position[1] + (ev.kind === "land" ? 0.18 : 1.0),
          ev.position[2],
          Math.cos(a) * spd,
          ev.kind === "land" ? 1.2 + rand() * 1.8 : 2.8 + rand() * 3.5,
          Math.sin(a) * spd,
          0.45 + rand() * 0.35,
          ev.kind === "land" ? 0.85 : 1.1,
          ringColor,
        );
      }
    }
  }

  const unsubscribe = bus.subscribe(handleEvent);
  const dummy = new THREE.Object3D();

  function update(dt: number): void {
    let visible = 0;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      if (!s.active) continue;
      s.age += dt;
      if (s.age >= s.life) {
        s.active = false;
        continue;
      }
      s.vy -= 7.5 * dt;
      s.px += s.vx * dt;
      s.py += s.vy * dt;
      s.pz += s.vz * dt;
      const t = 1 - s.age / s.life;
      dummy.position.set(s.px, s.py, s.pz);
      dummy.rotation.set(s.age * 5, s.age * 3.5, 0);
      const sc = Math.max(0.01, s.size * t);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      mesh.setMatrixAt(visible, dummy.matrix);
      mesh.setColorAt(visible, s.color);
      alphas.setX(visible, t * Math.min(1, 0.35 + 0.4 * intensityScale));
      visible += 1;
    }
    alphas.needsUpdate = true;
    mesh.count = visible;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  return {
    update,
    setIntensity(scale: number) {
      intensityScale = Math.max(0, Math.min(2.5, scale));
    },
    activeParticles: () => mesh.count,
    totalSpawned: () => spawned,
    reset(seed = 0) {
      rngState = seed ^ 0x51a7c3d1;
      cursor = emissionRemainder = 0;
      for (const s of slots) s.active = false;
      spawned = 0;
      mesh.count = 0;
      mesh.instanceMatrix.needsUpdate = true;
    },
    dispose() {
      unsubscribe();
      mesh.dispose();
      geo.dispose();
      mat.dispose();
      scene.remove(mesh);
    },
  };
}

export interface AudioMixerTelemetry {
  readonly audioUnlocked: boolean;
  readonly audioMuted: boolean;
  readonly audioContextState: AudioContextState | "unavailable";
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly windLevel: number;
  readonly surfaceLevel: number;
  readonly transientCount: number;
}

export interface LayeredAudioEngine {
  unlock(): void;
  setMuted(muted: boolean): void;
  updateContinuous(params: {
    speed: number;
    carveIntensity: number;
    grounded: boolean;
    boosting: boolean;
    surface: SurfaceMaterial;
  }): void;
  playSpatialChime(pan?: number, pitchScale?: number): void;
  getTelemetry(): AudioMixerTelemetry;
  suspend(): void;
  reset(): void;
  dispose(): void;
}

const SURFACE_FILTER_HZ: Readonly<Record<SurfaceMaterial, number>> = {
  snow: 1350,
  sand: 920,
  water: 680,
  stone: 1850,
  ice: 2400,
  wood: 1100,
  grass: 780,
  asphalt: 1550,
};

export interface LayeredAudioEngineOptions {
  /** Optional player objectId filter so opponent ContactBus boosts/laps never trigger player audio cues. */
  readonly objectId?: string;
}

/**
 * Pure offline procedural WebAudio layered mixer (velocity wind + material-filtered carve noise +
 * boost hum + impact/objective/rescue transients) with dynamics clipping guard and live telemetry.
 */
export function createLayeredAudioEngine(
  bus: ContactBus,
  opts: LayeredAudioEngineOptions = {},
): LayeredAudioEngine {
  const targetObjectId = opts.objectId?.trim() || undefined;
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let windGain: GainNode | null = null;
  let windFilter: BiquadFilterNode | null = null;
  let surfGain: GainNode | null = null;
  let surfFilter: BiquadFilterNode | null = null;
  let boostGain: GainNode | null = null;
  let muted = false;
  let analyser: AnalyserNode | null = null;
  const samples = new Float32Array(256);
  const scheduled = new Set<OscillatorNode>();
  let peakDelta = 0;
  let previousPeak = 0;
  let resetQuietUntilAudioTime = 0;
  let lastWind = 0;
  let lastSurf = 0;
  let transientCount = 0;

  function ensureContext(): AudioContext | null {
    if (ctx) return ctx;
    if (typeof window === "undefined") return null;
    const AudioCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return null;
    try {
      ctx = new AudioCtor();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 6;
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.45;
      master.connect(comp);
      analyser = ctx.createAnalyser();
      analyser.fftSize = samples.length;
      comp.connect(analyser);
      analyser.connect(ctx.destination);

      // Shared white-noise buffer for continuous wind & surface carve friction
      const noiseLen = ctx.sampleRate * 2;
      const noiseBuf = ctx.createBuffer(1, noiseLen, ctx.sampleRate);
      const ch = noiseBuf.getChannelData(0);
      let seed = 0x12345678;
      for (let i = 0; i < noiseLen; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        ch[i] = (seed / 2147483648) - 1;
      }

      const windSrc = ctx.createBufferSource();
      windSrc.buffer = noiseBuf;
      windSrc.loop = true;
      windFilter = ctx.createBiquadFilter();
      windFilter.type = "bandpass";
      windFilter.frequency.value = 320;
      windFilter.Q.value = 1.4;
      windGain = ctx.createGain();
      windGain.gain.value = 0;
      windSrc.connect(windFilter);
      windFilter.connect(windGain);
      windGain.connect(master);
      windSrc.start();

      const surfSrc = ctx.createBufferSource();
      surfSrc.buffer = noiseBuf;
      surfSrc.loop = true;
      surfFilter = ctx.createBiquadFilter();
      surfFilter.type = "bandpass";
      surfFilter.frequency.value = 1100;
      surfFilter.Q.value = 2.0;
      surfGain = ctx.createGain();
      surfGain.gain.value = 0;
      surfSrc.connect(surfFilter);
      surfFilter.connect(surfGain);
      surfGain.connect(master);
      surfSrc.start();

      const boostOsc = ctx.createOscillator();
      boostOsc.type = "sawtooth";
      boostOsc.frequency.value = 118;
      const boostLp = ctx.createBiquadFilter();
      boostLp.type = "lowpass";
      boostLp.frequency.value = 440;
      boostGain = ctx.createGain();
      boostGain.gain.value = 0;
      boostOsc.connect(boostLp);
      boostLp.connect(boostGain);
      boostGain.connect(master);
      boostOsc.start();
      return ctx;
    } catch {
      if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
      ctx = null;
      master = windGain = surfGain = boostGain = null;
      analyser = null;
      return null;
    }
  }

  function playTransient(freqStart: number, freqEnd: number, durationSec: number, gainPeak: number, pan = 0): void {
    if (muted || ctx?.state !== "running" || !master) return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freqStart, now);
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + durationSec);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(gainPeak, now + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
      osc.connect(g);
      let panner: StereoPannerNode | null = null;
      if (Math.abs(pan) > 0.02 && typeof ctx.createStereoPanner === "function") {
        panner = ctx.createStereoPanner();
        panner.pan.setValueAtTime(Math.max(-1, Math.min(1, pan)), now);
        g.connect(panner);
        panner.connect(master);
      } else {
        g.connect(master);
      }
      osc.onended = () => {
        scheduled.delete(osc);
        osc.disconnect();
        g.disconnect();
        panner?.disconnect();
      };
      osc.start(now);
      osc.stop(now + durationSec + 0.02);
      scheduled.add(osc);
      transientCount += 1;
      resetQuietUntilAudioTime = 0;
    } catch {
      // ignore audio node errors in headless environments
    }
  }

  const unsubscribe = bus.subscribe((ev) => {
    if (targetObjectId) {
      if (ev.objectId && ev.objectId !== targetObjectId) return;
    } else if (typeof ev.objectId === "string" && /^(?:rival|opponent)/i.test(ev.objectId.trim())) {
      return;
    }
    if (ev.kind === "land") {
      playTransient(150 + ev.intensity * 60, 58, 0.16, Math.min(0.4, 0.16 + ev.intensity * 0.2));
    } else if (ev.kind === "air_takeoff") {
      playTransient(220, 460, 0.14, 0.18);
    } else if (ev.kind === "boost_ignite") {
      playTransient(140, 320, 0.22, 0.24);
    } else if (ev.kind === "objective_hit") {
      playTransient(523.25, 783.99, 0.22, 0.26);
    } else if (ev.kind === "rescue_complete") {
      playTransient(587.33, 1174.66, 0.34, 0.3);
    }
  });

  return {
    unlock() {
      const c = ensureContext();
      if (c && c.state !== "closed") {
        void c.resume().catch(() => {});
      }
    },
    setMuted(nextMuted: boolean) {
      muted = nextMuted;
      if (master && ctx) {
        master.gain.setTargetAtTime(muted ? 0 : 0.45, ctx.currentTime, 0.04);
      }
    },
    updateContinuous({ speed, carveIntensity, grounded, boosting, surface }) {
      if (ctx?.state !== "running" || muted) { lastWind = lastSurf = 0; return; }
      const spdNorm = Math.max(0, Math.min(1, speed / 32));
      lastWind = Number((spdNorm * (boosting ? 0.38 : 0.24)).toFixed(4));
      lastSurf = Number((grounded ? spdNorm * Math.max(0.12, carveIntensity) * 0.28 : 0).toFixed(4));
      if (!ctx || !windGain || !windFilter || !surfGain || !surfFilter || !boostGain) return;
      if (lastWind > 0 || lastSurf > 0 || boosting) resetQuietUntilAudioTime = 0;
      const now = ctx.currentTime;
      windGain.gain.setTargetAtTime(muted ? 0 : lastWind, now, 0.08);
      windFilter.frequency.setTargetAtTime(240 + spdNorm * 820, now, 0.08);
      surfGain.gain.setTargetAtTime(muted ? 0 : lastSurf, now, 0.06);
      surfFilter.frequency.setTargetAtTime(SURFACE_FILTER_HZ[surface] + carveIntensity * 420, now, 0.06);
      boostGain.gain.setTargetAtTime(muted ? 0 : (boosting ? 0.16 : 0), now, 0.05);
    },
    playSpatialChime(pan = 0, pitchScale = 1) {
      const base = 523.25 * Math.max(0.5, Math.min(2, pitchScale));
      playTransient(base, base * 1.5, 0.28, 0.24, pan);
    },
    getTelemetry() {
      const unlocked = ctx?.state === "running" && !!analyser;
      if (unlocked && !muted && analyser && ctx && ctx.currentTime >= resetQuietUntilAudioTime) {
        analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
        peakDelta = Math.max(peakDelta, Math.abs(peak - previousPeak));
        previousPeak = peak;
      }
      return {
        audioUnlocked: unlocked, audioMuted: muted, audioContextState: ctx?.state ?? "unavailable",
        audioCueCount: transientCount, audioPeakDelta: peakDelta, audioOutputPeak: unlocked && !muted ? previousPeak : 0,
        unlocked,
        muted,
        windLevel: lastWind,
        surfaceLevel: lastSurf,
        transientCount,
      };
    },
    reset() {
      transientCount = peakDelta = previousPeak = lastWind = lastSurf = 0;
      resetQuietUntilAudioTime = ctx ? ctx.currentTime + 0.12 : 0;
      for (const oscillator of scheduled) {
        try {
          oscillator.stop();
        } catch {
          // Oscillator may have already ended or its AudioContext closed.
        }
      }
      scheduled.clear();
      if (ctx) for (const layer of [windGain, surfGain, boostGain]) {
        layer?.gain.cancelScheduledValues(ctx.currentTime);
        layer?.gain.setValueAtTime(0, ctx.currentTime);
      }
    },
    suspend() {
      if (ctx && ctx.state !== "closed") {
        void ctx.suspend().catch(() => {});
      }
    },
    dispose() {
      unsubscribe();
      for (const oscillator of scheduled) {
        try {
          oscillator.stop();
        } catch {
          // ignore
        }
      }
      scheduled.clear();
      master = null;
      windGain = null;
      windFilter = null;
      surfGain = null;
      surfFilter = null;
      boostGain = null;
      analyser = null;
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
    },
  };
}
