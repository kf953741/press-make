/**
 * Reusable 2D Combat Feel & Feedback Capability Pack (`@pressmake/engine-phaser-2d/combat-feel`):
 * - Sharp perceptual contrast between positive kills (`first_kill` / `enemy_kill`) and player damage (`player_hit`)
 * - Zero per-frame heap allocations during `step(dtSec)`
 * - Presentation-safe soft hit-stop, screen-edge danger vignette flash, and directional knockback recoil micro-shake
 * - Zero-asset procedural audio buffer synthesis for `AudioDirector` (`first_kill`, `enemy_kill`, `player_hit`)
 * - Strictly respects `reducedMotion` and never mutates deterministic simulation state
 */

export type CombatFeel2DKind = "first_kill" | "enemy_kill" | "player_hit";

export interface CombatFeel2DProfile {
  readonly kind: CombatFeel2DKind;
  readonly hitStopMs: number;
  readonly trauma: number;
  readonly ringRadius: number;
  readonly ringColor: number;
  readonly ringDurationSec: number;
  readonly secondaryRingRadius: number;
  readonly secondaryRingColor: number;
  readonly shardCount: number;
  readonly shardSpeedMin: number;
  readonly shardSpeedMax: number;
  readonly shardColors: readonly string[];
  readonly edgeFlashAlpha: number;
  readonly edgeFlashColor: number;
  readonly edgeFlashDurationSec: number;
  readonly recoilPx: number;
}

export const COMBAT_FEEL_2D_PROFILES: Readonly<Record<CombatFeel2DKind, CombatFeel2DProfile>> = Object.freeze({
  first_kill: Object.freeze({
    kind: "first_kill",
    hitStopMs: 46,
    trauma: 0.14,
    ringRadius: 56,
    ringColor: 0x38f2ff,
    ringDurationSec: 0.3,
    secondaryRingRadius: 34,
    secondaryRingColor: 0xffd43b,
    shardCount: 12,
    shardSpeedMin: 135,
    shardSpeedMax: 295,
    shardColors: Object.freeze(["#38f2ff", "#ffd43b", "#ffffff"]),
    edgeFlashAlpha: 0,
    edgeFlashColor: 0x38f2ff,
    edgeFlashDurationSec: 0,
    recoilPx: 0,
  }),
  enemy_kill: Object.freeze({
    kind: "enemy_kill",
    hitStopMs: 26,
    trauma: 0.08,
    ringRadius: 32,
    ringColor: 0xff4fd8,
    ringDurationSec: 0.24,
    secondaryRingRadius: 0,
    secondaryRingColor: 0xffffff,
    shardCount: 8,
    shardSpeedMin: 105,
    shardSpeedMax: 235,
    shardColors: Object.freeze(["#ff4fd8", "#38f2ff", "#ffffff"]),
    edgeFlashAlpha: 0,
    edgeFlashColor: 0x38f2ff,
    edgeFlashDurationSec: 0,
    recoilPx: 0,
  }),
  player_hit: Object.freeze({
    kind: "player_hit",
    hitStopMs: 78,
    trauma: 0.56,
    ringRadius: 68,
    ringColor: 0xff2d55,
    ringDurationSec: 0.34,
    secondaryRingRadius: 38,
    secondaryRingColor: 0xff922b,
    shardCount: 14,
    shardSpeedMin: 130,
    shardSpeedMax: 280,
    shardColors: Object.freeze(["#ff2d55", "#ff922b", "#ffffff"]),
    edgeFlashAlpha: 0.42,
    edgeFlashColor: 0xff2d55,
    edgeFlashDurationSec: 0.38,
    recoilPx: 11,
  }),
});

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export interface CombatFeel2DOptions {
  readonly reducedMotion?: boolean;
  readonly recoilStiffness?: number;
  readonly recoilDamping?: number;
  readonly maxRecoilPx?: number;
}

export interface TriggerKill2DOptions {
  readonly x: number;
  readonly y: number;
  readonly enemyTier?: "normal" | "elite" | "boss";
  readonly ringColor?: number;
  readonly shardColors?: readonly string[];
}

export interface TriggerKill2DResult {
  readonly kind: "first_kill" | "enemy_kill";
  readonly isFirstKill: boolean;
  readonly killNumber: number;
  readonly hitStopMs: number;
  readonly trauma: number;
  readonly ringRadius: number;
  readonly ringColor: number;
  readonly ringDurationSec: number;
  readonly secondaryRingRadius: number;
  readonly secondaryRingColor: number;
  readonly shardCount: number;
  readonly shardSpeedMin: number;
  readonly shardSpeedMax: number;
  readonly shardColors: readonly string[];
}

export interface TriggerPlayerHit2DOptions {
  readonly playerX: number;
  readonly playerY: number;
  readonly sourceX?: number;
  readonly sourceY?: number;
  readonly fallbackDirX?: number;
  readonly fallbackDirY?: number;
  readonly intensity?: number;
}

export interface TriggerPlayerHit2DResult {
  readonly kind: "player_hit";
  readonly hitStopMs: number;
  readonly trauma: number;
  readonly dirX: number;
  readonly dirY: number;
  readonly recoilPx: number;
  readonly edgeFlashAlpha: number;
  readonly edgeFlashColor: number;
  readonly ringRadius: number;
  readonly ringColor: number;
  readonly ringDurationSec: number;
  readonly shardCount: number;
  readonly shardColors: readonly string[];
}

export interface CombatFeel2DSnapshot {
  readonly reducedMotion: boolean;
  readonly firstKillTriggered: boolean;
  readonly killCount: number;
  readonly hitCount: number;
  readonly edgeFlashAlpha: number;
  readonly edgeFlashColor: number;
  readonly recoilX: number;
  readonly recoilY: number;
  readonly lastHitDirX: number;
  readonly lastHitDirY: number;
}

export interface CombatFeel2DController {
  setReducedMotion(reduced: boolean): void;
  triggerKill(opts: TriggerKill2DOptions): TriggerKill2DResult;
  triggerPlayerHit(opts: TriggerPlayerHit2DOptions): TriggerPlayerHit2DResult;
  step(dtSec: number): CombatFeel2DSnapshot;
  getState(): CombatFeel2DSnapshot;
  reset(): void;
}

const SPRING_SUBSTEP = 1 / 120;

export function createCombatFeel2D(options: CombatFeel2DOptions = {}): CombatFeel2DController {
  let reducedMotion = options.reducedMotion === true;
  const stiffness = clamp(finiteOr(options.recoilStiffness, 260), 40, 1200);
  const damping = clamp(finiteOr(options.recoilDamping, 18), 2, 80);
  const maxRecoilPx = clamp(finiteOr(options.maxRecoilPx, 16), 0, 32);

  let firstKillTriggered = false;
  let killCount = 0;
  let hitCount = 0;

  let edgeFlashRemainingSec = 0;
  let edgeFlashDurationSec = 0;
  let edgeFlashPeakAlpha = 0;
  let edgeFlashColor = COMBAT_FEEL_2D_PROFILES.player_hit.edgeFlashColor;

  let recoilX = 0;
  let recoilY = 0;
  let recoilVx = 0;
  let recoilVy = 0;
  let lastHitDirX = 0;
  let lastHitDirY = 0;

  const snap = {
    reducedMotion,
    firstKillTriggered: false,
    killCount: 0,
    hitCount: 0,
    edgeFlashAlpha: 0,
    edgeFlashColor,
    recoilX: 0,
    recoilY: 0,
    lastHitDirX: 0,
    lastHitDirY: 0,
  };

  function syncSnapshot(): CombatFeel2DSnapshot {
    snap.reducedMotion = reducedMotion;
    snap.firstKillTriggered = firstKillTriggered;
    snap.killCount = killCount;
    snap.hitCount = hitCount;
    if (edgeFlashRemainingSec > 0 && edgeFlashDurationSec > 0) {
      const t = clamp(edgeFlashRemainingSec / edgeFlashDurationSec, 0, 1);
      // Smooth ease-out quadratic vignette fade
      snap.edgeFlashAlpha = edgeFlashPeakAlpha * t * t;
    } else {
      snap.edgeFlashAlpha = 0;
    }
    snap.edgeFlashColor = edgeFlashColor;
    snap.recoilX = reducedMotion ? 0 : recoilX;
    snap.recoilY = reducedMotion ? 0 : recoilY;
    snap.lastHitDirX = lastHitDirX;
    snap.lastHitDirY = lastHitDirY;
    return snap;
  }

  return {
    setReducedMotion(reduced: boolean): void {
      reducedMotion = reduced === true;
      if (reducedMotion) {
        recoilX = recoilY = recoilVx = recoilVy = 0;
        if (edgeFlashPeakAlpha > 0.18) {
          edgeFlashPeakAlpha = 0.18;
        }
      }
      syncSnapshot();
    },

    triggerKill(opts: TriggerKill2DOptions): TriggerKill2DResult {
      killCount += 1;
      const isFirstKill = !firstKillTriggered;
      if (isFirstKill) firstKillTriggered = true;

      const kind: "first_kill" | "enemy_kill" = isFirstKill ? "first_kill" : "enemy_kill";
      const base = COMBAT_FEEL_2D_PROFILES[kind];
      const tierMul = opts.enemyTier === "boss" ? 1.45 : opts.enemyTier === "elite" ? 1.25 : 1.0;

      const hitStopMs = reducedMotion ? 0 : Math.round(base.hitStopMs * tierMul);
      const trauma = reducedMotion ? 0 : clamp(base.trauma * tierMul, 0, 0.35);
      const ringRadius = Math.round(base.ringRadius * (opts.enemyTier === "elite" ? 1.3 : opts.enemyTier === "boss" ? 1.55 : 1));
      const shardCount = reducedMotion
        ? Math.max(3, Math.round(base.shardCount * 0.4))
        : Math.round(base.shardCount * tierMul);

      syncSnapshot();
      return {
        kind,
        isFirstKill,
        killNumber: killCount,
        hitStopMs,
        trauma,
        ringRadius,
        ringColor: opts.ringColor ?? base.ringColor,
        ringDurationSec: base.ringDurationSec,
        secondaryRingRadius: reducedMotion ? 0 : base.secondaryRingRadius,
        secondaryRingColor: base.secondaryRingColor,
        shardCount,
        shardSpeedMin: base.shardSpeedMin,
        shardSpeedMax: base.shardSpeedMax,
        shardColors: opts.shardColors ?? base.shardColors,
      };
    },

    triggerPlayerHit(opts: TriggerPlayerHit2DOptions): TriggerPlayerHit2DResult {
      hitCount += 1;
      const base = COMBAT_FEEL_2D_PROFILES.player_hit;
      const intensity = clamp(finiteOr(opts.intensity, 1.0), 0.4, 1.5);

      let dx = 0;
      let dy = 0;
      if (opts.sourceX !== undefined && opts.sourceY !== undefined) {
        dx = finiteOr(opts.playerX, 0) - finiteOr(opts.sourceX, 0);
        dy = finiteOr(opts.playerY, 0) - finiteOr(opts.sourceY, 0);
      }
      let len = Math.hypot(dx, dy);
      if (len <= 1e-4) {
        dx = finiteOr(opts.fallbackDirX, -1);
        dy = finiteOr(opts.fallbackDirY, 0);
        len = Math.hypot(dx, dy);
      }
      const dirX = len > 1e-4 ? dx / len : -1;
      const dirY = len > 1e-4 ? dy / len : 0;
      lastHitDirX = dirX;
      lastHitDirY = dirY;

      const recoilPx = reducedMotion ? 0 : clamp(base.recoilPx * intensity, 0, maxRecoilPx);
      if (!reducedMotion && recoilPx > 0) {
        recoilX = clamp(recoilX + dirX * recoilPx, -maxRecoilPx, maxRecoilPx);
        recoilY = clamp(recoilY + dirY * recoilPx, -maxRecoilPx, maxRecoilPx);
        recoilVx += dirX * recoilPx * 11;
        recoilVy += dirY * recoilPx * 11;
      }

      const targetAlpha = reducedMotion
        ? Math.min(0.18, base.edgeFlashAlpha * 0.45)
        : clamp(base.edgeFlashAlpha * intensity, 0, 0.58);
      edgeFlashColor = base.edgeFlashColor;
      edgeFlashPeakAlpha = Math.max(edgeFlashPeakAlpha, targetAlpha);
      edgeFlashDurationSec = base.edgeFlashDurationSec;
      edgeFlashRemainingSec = base.edgeFlashDurationSec;

      syncSnapshot();
      return {
        kind: "player_hit",
        hitStopMs: reducedMotion ? 0 : Math.round(base.hitStopMs * clamp(intensity, 0.75, 1.25)),
        trauma: reducedMotion ? 0 : clamp(base.trauma * intensity, 0, 0.85),
        dirX,
        dirY,
        recoilPx,
        edgeFlashAlpha: targetAlpha,
        edgeFlashColor,
        ringRadius: base.ringRadius,
        ringColor: base.ringColor,
        ringDurationSec: base.ringDurationSec,
        shardCount: reducedMotion ? 4 : base.shardCount,
        shardColors: base.shardColors,
      };
    },

    step(dtSec: number): CombatFeel2DSnapshot {
      const dt = clamp(finiteOr(dtSec, 0), 0, 0.1);
      if (dt > 0) {
        if (edgeFlashRemainingSec > 0) {
          edgeFlashRemainingSec = Math.max(0, edgeFlashRemainingSec - dt);
          if (edgeFlashRemainingSec <= 1e-5) {
            edgeFlashRemainingSec = 0;
            edgeFlashDurationSec = 0;
            edgeFlashPeakAlpha = 0;
          }
        }

        if (!reducedMotion && (Math.abs(recoilX) > 0.01 || Math.abs(recoilY) > 0.01 || Math.abs(recoilVx) > 0.01 || Math.abs(recoilVy) > 0.01)) {
          let rem = dt;
          while (rem > 0) {
            const h = rem > SPRING_SUBSTEP ? SPRING_SUBSTEP : rem;
            rem -= h;
            const ax = -recoilX * stiffness - recoilVx * damping;
            const ay = -recoilY * stiffness - recoilVy * damping;
            recoilVx += ax * h;
            recoilVy += ay * h;
            recoilX = clamp(recoilX + recoilVx * h, -maxRecoilPx, maxRecoilPx);
            recoilY = clamp(recoilY + recoilVy * h, -maxRecoilPx, maxRecoilPx);
          }
          if (Math.abs(recoilX) < 0.04 && Math.abs(recoilY) < 0.04 && Math.abs(recoilVx) < 0.15 && Math.abs(recoilVy) < 0.15) {
            recoilX = recoilY = recoilVx = recoilVy = 0;
          }
        }
      }
      return syncSnapshot();
    },

    getState(): CombatFeel2DSnapshot {
      return syncSnapshot();
    },

    reset(): void {
      firstKillTriggered = false;
      killCount = 0;
      hitCount = 0;
      edgeFlashRemainingSec = 0;
      edgeFlashDurationSec = 0;
      edgeFlashPeakAlpha = 0;
      recoilX = recoilY = recoilVx = recoilVy = 0;
      lastHitDirX = lastHitDirY = 0;
      syncSnapshot();
    },
  };
}

export interface CombatAudioBufferCreator {
  readonly sampleRate: number;
  createBuffer(channels: number, length: number, sampleRate: number): {
    readonly duration: number;
    readonly length: number;
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    getChannelData(channel: number): Float32Array;
  };
}

/**
 * Generates zero-asset PCM variation pools with strong spectral separation:
 * - `first_kill`: sparkling high-frequency transient pop + celebratory fifth chime (1046Hz -> 1568Hz)
 * - `enemy_kill`: crisp bright high-frequency transient pop + shatter click (880Hz -> 1320Hz)
 * - `player_hit`: heavy low-frequency warning thud + sub-bass drop + dark alert undertone (128Hz -> 42Hz)
 */
export function synthesizeCombatFeel2DBuffers<TBuffer = ReturnType<CombatAudioBufferCreator["createBuffer"]>>(
  ctx: CombatAudioBufferCreator,
  kind: CombatFeel2DKind,
): TBuffer[] {
  const sr = Math.max(8000, ctx.sampleRate || 44100);

  if (kind === "first_kill") {
    const durationSec = 0.22;
    const len = Math.max(1, Math.floor(sr * durationSec));
    const bases = [1046.5, 1108.73];
    return bases.map((baseHz, vIdx) => {
      const buf = ctx.createBuffer(1, len, sr);
      const data = buf.getChannelData(0);
      let seed = (vIdx + 17) * 0x9e3779b9;
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const norm = i / len;
        // Fast crisp high-frequency transient pop on first 22ms + rising harmonic fifth bell
        const popEnv = Math.min(1, t / 0.0025) * Math.exp(-t * 48);
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const clickNoise = ((seed / 4294967296) * 2 - 1) * popEnv * 0.34;
        const note1Env = Math.min(1, t / 0.004) * Math.pow(1 - norm, 2.2);
        const note2Start = Math.max(0, t - 0.048);
        const note2Env = t >= 0.048 ? Math.min(1, note2Start / 0.004) * Math.exp(-note2Start * 11) : 0;
        const f1 = baseHz * (1 + 0.08 * Math.exp(-t * 35));
        const f2 = baseHz * 1.4983; // crisp musical fifth shimmer
        const s1 = (Math.sin(2 * Math.PI * f1 * t) * 0.7 + Math.sin(2 * Math.PI * f1 * 2 * t) * 0.3) * note1Env;
        const s2 = (Math.sin(2 * Math.PI * f2 * note2Start) * 0.72 + Math.sin(2 * Math.PI * f2 * 2 * note2Start) * 0.28) * note2Env;
        data[i] = clamp((clickNoise + s1 * 0.56 + s2 * 0.62) * 0.78, -0.95, 0.95);
      }
      return buf as unknown as TBuffer;
    });
  }

  if (kind === "enemy_kill") {
    const durationSec = 0.125;
    const len = Math.max(1, Math.floor(sr * durationSec));
    const bases = [880, 932.33, 987.77];
    return bases.map((baseHz, vIdx) => {
      const buf = ctx.createBuffer(1, len, sr);
      const data = buf.getChannelData(0);
      let seed = (vIdx + 31) * 0x9e3779b9;
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const norm = i / len;
        // High-frequency crisp transient shatter click + rising glassy chirp
        const attackEnv = Math.min(1, t / 0.002) * Math.pow(1 - norm, 2.1);
        const clickEnv = Math.exp(-t * 85);
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const crisp = ((seed / 4294967296) * 2 - 1) * clickEnv * 0.32;
        const freq = baseHz * (1 + 0.45 * norm);
        const harmonic = Math.sin(2 * Math.PI * freq * t) * 0.65 + Math.sin(2 * Math.PI * freq * 2.02 * t) * 0.35;
        data[i] = clamp((crisp + harmonic * attackEnv * 0.75) * 0.72, -0.95, 0.95);
      }
      return buf as unknown as TBuffer;
    });
  }

  // player_hit: heavy low-frequency warning thud + dark sub drop + low alert pulse
  const durationSec = 0.24;
  const len = Math.max(1, Math.floor(sr * durationSec));
  const bases = [132, 122, 140];
  return bases.map((baseHz, vIdx) => {
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    let seed = (vIdx + 7) * 0x9e3779b9;
    let lpState = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const norm = i / len;
      const thudEnv = Math.min(1, t / 0.005) * Math.pow(1 - norm, 1.55);
      // Sub-bass drop from ~130Hz down to ~42Hz
      const subHz = baseHz * (1 - 0.68 * norm);
      const sub = Math.sin(2 * Math.PI * subHz * t) * 0.68;
      // Low dissonant warning pulse (minor-second grind in low register, zero high treble)
      const warnEnv = Math.min(1, t / 0.012) * Math.pow(1 - norm, 1.8);
      const warn = Math.sin(2 * Math.PI * (baseHz * 0.79) * t) * 0.26 * warnEnv;
      // One-pole low-passed dull impact noise
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const white = (seed / 4294967296) * 2 - 1;
      lpState = lpState * 0.86 + white * 0.14;
      const crunch = lpState * Math.exp(-t * 24) * 0.55;
      data[i] = clamp((sub * thudEnv + warn + crunch) * 0.88, -0.95, 0.95);
    }
    return buf as unknown as TBuffer;
  });
}
