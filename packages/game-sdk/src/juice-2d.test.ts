import { describe, expect, it, vi } from "vitest";
import type { AudioDirector } from "./audio-director.js";
import {
  CameraShake2D,
  FEEL_PRESETS,
  HitFlashTimer,
  HitStopController,
  SquashStretchSpring,
  createJuice2D,
  createParticleBurst,
  getFeelPreset,
} from "./juice-2d.js";

describe("Juice2D game feel toolkit", () => {
  it("defines monotonically scaling light / medium / heavy FEEL_PRESETS", () => {
    const { light, medium, heavy } = FEEL_PRESETS;
    expect(light.trauma).toBe(0.12);
    expect(heavy.trauma).toBe(0.75);
    expect(light.hitStopMs).toBe(40);
    expect(heavy.hitStopMs).toBe(110);
    expect(light.particleCount).toBe(6);
    expect(heavy.particleCount).toBe(24);

    expect(light.trauma).toBeLessThan(medium.trauma);
    expect(medium.trauma).toBeLessThan(heavy.trauma);
    expect(light.hitStopMs).toBeLessThan(medium.hitStopMs);
    expect(medium.hitStopMs).toBeLessThan(heavy.hitStopMs);
    expect(light.particleCount).toBeLessThan(medium.particleCount);
    expect(medium.particleCount).toBeLessThan(heavy.particleCount);
    expect(light.audioDuckDb).toBeLessThan(medium.audioDuckDb);
    expect(medium.audioDuckDb).toBeLessThan(heavy.audioDuckDb);
    expect(light.squash.x).toBeLessThan(medium.squash.x);
    expect(medium.squash.x).toBeLessThan(heavy.squash.x);
    expect(getFeelPreset("medium")).toBe(medium);
    expect(() => getFeelPreset("extreme" as never)).toThrow(/Unknown feel intensity/);
  });

  it("HitStopController freezes combat entities only, never UI/camera, and replays buffered inputs on recovery", () => {
    const hs = new HitStopController<string>({ maxBufferedInputs: 3 });
    expect(hs.active).toBe(false);
    expect(hs.bufferInput("attack")).toBe(false);

    hs.trigger(70);
    expect(hs.active).toBe(true);
    expect(hs.remainingMs).toBe(70);
    expect(hs.isFrozen("combat")).toBe(true);
    expect(hs.isFrozen("attacker")).toBe(true);
    expect(hs.isFrozen("defender")).toBe(true);
    expect(hs.isFrozen("ui")).toBe(false);
    expect(hs.isFrozen("camera")).toBe(false);
    expect(hs.shouldAdvance("ui")).toBe(true);
    expect(hs.shouldAdvance("camera")).toBe(true);
    expect(hs.shouldAdvance("combat")).toBe(false);

    // Shorter trigger never shortens an active stronger hit-stop.
    hs.trigger(30);
    expect(hs.remainingMs).toBe(70);

    // Buffer 4 inputs with capacity 3 -> oldest dropped, FIFO order preserved.
    expect(hs.bufferInput("dash")).toBe(true);
    expect(hs.bufferInput("jump")).toBe(true);
    expect(hs.bufferInput("parry")).toBe(true);
    expect(hs.bufferInput("slash")).toBe(true);
    expect(hs.bufferedCount).toBe(3);
    expect(hs.peekBufferedInputs()).toEqual(["jump", "parry", "slash"]);

    // Advance 30ms -> still frozen (40ms left), no replay yet.
    const mid = hs.step(0.03);
    expect(mid).toMatchObject({
      frozen: true,
      combatFrozen: true,
      uiFrozen: false,
      cameraFrozen: false,
      justEnded: false,
      replayedInputs: [],
      effectiveCombatDtSec: 0,
    });
    expect(mid.remainingMs).toBeCloseTo(40, 6);

    // Advance 55ms -> recovers on this frame with 15ms leftover dt and replays buffered inputs immediately.
    const resume = hs.step(0.055);
    expect(resume.frozen).toBe(false);
    expect(resume.combatFrozen).toBe(false);
    expect(resume.justEnded).toBe(true);
    expect(resume.replayedInputs).toEqual(["jump", "parry", "slash"]);
    expect(resume.effectiveCombatDtSec).toBeCloseTo(0.015, 6);
    expect(hs.bufferedCount).toBe(0);
    expect(hs.isFrozen("combat")).toBe(false);

    // Subsequent tick has justEnded=false and full dt.
    const post = hs.step(1 / 60);
    expect(post.justEnded).toBe(false);
    expect(post.replayedInputs).toEqual([]);
    expect(post.effectiveCombatDtSec).toBeCloseTo(1 / 60, 6);

    // Custom trigger freezeRoles never freezes exempt ui/camera even if passed.
    hs.trigger(50, { freezeRoles: ["boss", "ui", "camera"] });
    expect(hs.isFrozen("boss")).toBe(true);
    expect(hs.isFrozen("player")).toBe(false);
    expect(hs.isFrozen("ui")).toBe(false);
    expect(hs.isFrozen("camera")).toBe(false);
  });

  it("CameraShake2D uses squared nonlinear trauma decay, outputs (offsetX, offsetY, angleRad), and respects reducedMotion", () => {
    const shake = new CameraShake2D({
      maxOffsetX: 20,
      maxOffsetY: 16,
      maxAngleRad: 0.08,
      decayPerSec: 1.0,
    });
    shake.addTrauma(1.0);
    expect(shake.trauma).toBe(1);
    expect(shake.shake).toBe(1);

    const s0 = shake.sample();
    expect(Math.abs(s0.offsetX)).toBeGreaterThan(0);
    expect(Math.abs(s0.offsetX)).toBeLessThanOrEqual(20);
    expect(Math.abs(s0.offsetY)).toBeLessThanOrEqual(16);
    expect(Math.abs(s0.angleRad)).toBeLessThanOrEqual(0.08);

    // Linear trauma drops 1.0 -> 0.5 -> 0.25, while shake drops quadratically 1.0 -> 0.25 -> 0.0625.
    const s1 = shake.step(0.5);
    expect(s1.trauma).toBeCloseTo(0.5, 6);
    expect(s1.shake).toBeCloseTo(0.25, 6);
    const s2 = shake.step(0.25);
    expect(s2.trauma).toBeCloseTo(0.25, 6);
    expect(s2.shake).toBeCloseTo(0.0625, 6);
    const sEnd = shake.step(0.5);
    expect(sEnd).toEqual({ offsetX: 0, offsetY: 0, angleRad: 0, trauma: 0, shake: 0 });

    // Reduced motion suppresses all trauma and offsets.
    shake.addTrauma(0.75);
    expect(shake.shake).toBeGreaterThan(0);
    shake.setReducedMotion(true);
    expect(shake.reducedMotion).toBe(true);
    expect(shake.sample()).toEqual({ offsetX: 0, offsetY: 0, angleRad: 0, trauma: 0, shake: 0 });
    shake.addTrauma(0.9);
    expect(shake.step(0.016)).toEqual({ offsetX: 0, offsetY: 0, angleRad: 0, trauma: 0, shake: 0 });
  });

  it("SquashStretchSpring preserves area by default and settles cleanly back to (1, 1)", () => {
    const spring = new SquashStretchSpring({ stiffness: 280, damping: 16 });
    spring.impulse(1.4);
    expect(spring.getState().scaleX).toBeCloseTo(1.4, 6);
    expect(spring.getState().scaleY).toBeCloseTo(1 / 1.4, 6);
    expect(spring.getState().settled).toBe(false);

    // Step 1/60s frames for 1 second; underdamped spring rebounds and settles to 1,1 without blowing up.
    let minX = 2;
    for (let i = 0; i < 60; i++) {
      const st = spring.step(1 / 60);
      expect(Number.isFinite(st.scaleX)).toBe(true);
      expect(Number.isFinite(st.scaleY)).toBe(true);
      if (st.scaleX < minX) minX = st.scaleX;
    }
    expect(minX).toBeLessThan(1); // Overshoots into stretch before settling.
    for (let i = 0; i < 120; i++) spring.step(1 / 60);
    expect(spring.getState()).toEqual({ scaleX: 1, scaleY: 1, settled: true });

    // Large dt substepping stays stable.
    spring.impulse(1.3, 0.7);
    const jumped = spring.step(0.25);
    expect(jumped.scaleX).toBeGreaterThan(0.35);
    expect(jumped.scaleX).toBeLessThan(2.5);

    spring.setReducedMotion(true);
    spring.impulse(1.5, 0.5);
    expect(spring.step(0.016)).toEqual({ scaleX: 1, scaleY: 1, settled: true });
  });

  it("HitFlashTimer tracks active alpha decay and reset", () => {
    const flash = new HitFlashTimer();
    expect(flash.getState()).toMatchObject({ active: false, alpha: 0, remainingMs: 0 });
    flash.trigger(100, "#ffeedd");
    expect(flash.getState()).toMatchObject({ active: true, alpha: 1, remainingMs: 100, color: "#ffeedd" });
    expect(flash.step(0.04)).toMatchObject({ active: true, alpha: 0.6, remainingMs: 60 });
    expect(flash.step(0.06)).toMatchObject({ active: false, alpha: 0, remainingMs: 0 });
  });

  it("createParticleBurst respects preset counts, directional cone, and reducedMotion", () => {
    let seed = 0.25;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const heavy = createParticleBurst({ x: 100, y: 200, intensity: "heavy", random: rng });
    expect(heavy.origin).toEqual({ x: 100, y: 200 });
    expect(heavy.count).toBe(24);
    expect(heavy.particles).toHaveLength(24);
    for (const p of heavy.particles) {
      const speed = Math.hypot(p.vx, p.vy);
      expect(speed).toBeGreaterThanOrEqual(FEEL_PRESETS.heavy.particleSpeed.min - 1e-6);
      expect(speed).toBeLessThanOrEqual(FEEL_PRESETS.heavy.particleSpeed.max + 1e-6);
      expect(p.alpha).toBe(1);
    }

    // Narrow cone rightwards (+X) keeps all particles moving rightwards.
    const cone = createParticleBurst({
      x: 0,
      y: 0,
      intensity: "light",
      directionRad: 0,
      spreadRad: Math.PI / 4,
      random: rng,
    });
    expect(cone.count).toBe(6);
    expect(cone.particles.every((p) => p.vx > 0)).toBe(true);

    const reduced = createParticleBurst({ x: 10, y: 20, intensity: "heavy", reducedMotion: true });
    expect(reduced.count).toBe(0);
    expect(reduced.particles).toEqual([]);
  });

  it("createJuice2D coordinates hit-stop, camera shake, squash, flash, particles, and AudioDirector ducking", () => {
    const duckMusic = vi.fn();
    const fakeAudio = { duckMusic } as unknown as AudioDirector;
    const juice = createJuice2D<{ action: string }>({ audio: fakeAudio, random: () => 0.5 });

    const impact = juice.triggerImpact("heavy", { x: 50, y: 80 });
    expect(impact.preset).toBe(FEEL_PRESETS.heavy);
    expect(impact.burst?.count).toBe(24);
    expect(duckMusic).toHaveBeenCalledWith(
      FEEL_PRESETS.heavy.audioDuckDb,
      FEEL_PRESETS.heavy.audioDuckHoldSec,
      FEEL_PRESETS.heavy.audioDuckReleaseSec,
    );

    expect(juice.hitStop.bufferInput({ action: "dash" })).toBe(true);

    // During hit-stop (40ms < 110ms), camera shake & flash keep advancing while combat squash holds frozen.
    const frozenFrame = juice.step(0.04);
    expect(frozenFrame.hitStop.combatFrozen).toBe(true);
    expect(frozenFrame.hitStop.uiFrozen).toBe(false);
    expect(frozenFrame.hitStop.cameraFrozen).toBe(false);
    expect(frozenFrame.squash.scaleX).toBeCloseTo(FEEL_PRESETS.heavy.squash.x, 6);
    expect(frozenFrame.flash.active).toBe(true);
    expect(frozenFrame.flash.remainingMs).toBeCloseTo(FEEL_PRESETS.heavy.flashMs - 40, 6);
    expect(frozenFrame.camera.trauma).toBeLessThan(FEEL_PRESETS.heavy.trauma);

    // Advance 80ms -> hit-stop ends, replaying input & releasing squash spring.
    const resumeFrame = juice.step(0.08);
    expect(resumeFrame.hitStop.justEnded).toBe(true);
    expect(resumeFrame.hitStop.replayedInputs).toEqual([{ action: "dash" }]);
    expect(resumeFrame.squash.scaleX).not.toBe(FEEL_PRESETS.heavy.squash.x);

    // Reduced motion propagates to shake & squash & particles.
    juice.setReducedMotion(true);
    const reducedImpact = juice.triggerImpact("medium", { x: 0, y: 0 });
    expect(reducedImpact.burst?.count).toBe(0);
    const after = juice.step(0.016);
    expect(after.camera).toEqual({ offsetX: 0, offsetY: 0, angleRad: 0, trauma: 0, shake: 0 });
    expect(after.squash).toEqual({ scaleX: 1, scaleY: 1, settled: true });
  });
});
