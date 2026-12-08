import { describe, expect, it } from "vitest";
import {
  MOBILE_CONTROL_PARADIGMS,
  clearProceduralTextureCache,
  computeNineSliceRegions,
  createFirstActionHint,
  createFloatingThumbstick,
  createMobileGestureRecognizer,
  createProceduralSurfaceTexture,
  createVisualDirection,
  createVitalityBarController,
  getProceduralTextureCacheSize,
  mountMobileControls,
  selectMobileControlParadigm,
  type MobileControlParadigm,
} from "../index.js";

describe("game-sdk — Mobile Controls & Universal UI Surface Adversarial Tests", () => {
  it("instantiates all 6 AAA mobile control paradigms cleanly and enforces strict button caps", () => {
    const allParadigms: MobileControlParadigm[] = [
      "direct-manipulation",
      "one-thumb-gesture",
      "split-gesture-fighter",
      "one-thumb-drag-steer",
      "floating-stick-minimal-arc",
      "steer-zones",
    ];
    for (const paradigm of allParadigms) {
      expect(MOBILE_CONTROL_PARADIGMS[paradigm]).toBeDefined();
      const orientation = paradigm === "split-gesture-fighter" || paradigm === "floating-stick-minimal-arc" ? "landscape" : "portrait";
      const ctrl = mountMobileControls({
        paradigm,
        orientation,
        publishUiLayout: false,
        buttons: [
          { id: "b1", actionId: "a1", label: "A1" },
          { id: "b2", actionId: "a2", label: "A2" },
          { id: "b3", actionId: "a3", label: "A3" },
          { id: "b4", actionId: "a4", label: "A4" },
        ],
      });
      expect(ctrl.paradigm).toBe(paradigm);
      expect(ctrl.getUiLayoutEntries().length).toBeGreaterThanOrEqual(1);
      if (paradigm === "direct-manipulation") expect(ctrl.mountedButtonIds).toHaveLength(0);
      if (paradigm === "one-thumb-gesture") expect(ctrl.mountedButtonIds).toHaveLength(1);
      if (paradigm === "split-gesture-fighter") expect(ctrl.mountedButtonIds).toHaveLength(2);
      if (paradigm === "floating-stick-minimal-arc") {
        expect(ctrl.mountedButtonIds).toHaveLength(3);
        expect(ctrl.floatingStick).not.toBeNull();
      }
      ctrl.dispose();
    }

    expect(selectMobileControlParadigm("fighter-duelist", "portrait").id).toBe("one-thumb-gesture");
    expect(selectMobileControlParadigm("fighter-duelist", "landscape").id).toBe("split-gesture-fighter");
    expect(selectMobileControlParadigm("puzzle-cozy-builder", "portrait").id).toBe("direct-manipulation");
    expect(selectMobileControlParadigm("racer-runner", "portrait").id).toBe("one-thumb-drag-steer");
    expect(selectMobileControlParadigm("racer-runner", "landscape").id).toBe("steer-zones");
    expect(selectMobileControlParadigm("action-rpg-survival", "landscape").id).toBe("floating-stick-minimal-arc");
  });

  it("locks rival facing at gesture start in portrait fighting so mid-swipe cross-up NEVER flips toward/away", () => {
    let facing: 1 | -1 = 1; // Rival starts to the right (+X)
    const rec = createMobileGestureRecognizer({
      paradigm: "one-thumb-gesture",
      orientation: "portrait",
      swipeThresholdPx: 22,
      getFacingDirection: () => facing,
    });

    // Touch down while facing right (+1)
    rec.handlePointerDown({ pointerId: 1, clientX: 180, clientY: 640 });
    // Rival crosses over to the left (-1) MID-SWIPE before threshold is crossed!
    facing = -1;
    // Player continues swiping right (+30px) -> MUST still resolve as `dash-heavy` (toward locked start facing)!
    rec.handlePointerMove({ pointerId: 1, clientX: 210, clientY: 642 });
    rec.handlePointerUp({ pointerId: 1, clientX: 215, clientY: 642 });

    const actions = rec.drainTickActions();
    expect(actions).toMatchObject([{ actionId: "dash-heavy", pressed: true }, { actionId: "dash-heavy", released: true }]);
    // Tap strictly suppressed after swipe!
    expect(actions.some((a) => a.actionId === "light-attack")).toBe(false);

    // Next gesture starts while facing left (-1); swiping right (+30px) is now AWAY -> `evade`!
    rec.handlePointerDown({ pointerId: 2, clientX: 180, clientY: 640 });
    rec.handlePointerMove({ pointerId: 2, clientX: 210, clientY: 640 });
    rec.handlePointerUp({ pointerId: 2, clientX: 215, clientY: 640 });
    const actions2 = rec.drainTickActions();
    expect(actions2).toMatchObject([{ actionId: "evade", pressed: true }, { actionId: "evade", released: true }]);
  });

  it("suppresses tap after hold, buffers fast down+up pulses between fixed ticks, and clears on cancel/rotation", () => {
    const rec = createMobileGestureRecognizer({
      paradigm: "one-thumb-gesture",
      orientation: "portrait",
      holdDelayMs: 160,
    });

    // 1. Fast tap (down + up) between two fixed simulation ticks -> buffered completely!
    rec.handlePointerDown({ pointerId: 10, clientX: 195, clientY: 650, timeStamp: 0 });
    rec.handlePointerUp({ pointerId: 10, clientX: 197, clientY: 651, timeStamp: 30 });
    const tapPulse = rec.drainTickActions();
    expect(tapPulse).toHaveLength(2);
    expect(tapPulse[0]).toMatchObject({ actionId: "light-attack", pressed: true, released: false });
    expect(tapPulse[1]).toMatchObject({ actionId: "light-attack", pressed: false, released: true });

    // 2. Hold >= 160ms engages `guard`, and releasing does NOT emit `light-attack`
    rec.handlePointerDown({ pointerId: 11, clientX: 195, clientY: 650, timeStamp: 100 });
    rec.advanceTime(170);
    const holdStart = rec.drainTickActions();
    expect(holdStart).toHaveLength(1);
    expect(holdStart[0]).toMatchObject({ actionId: "guard", pressed: true, phase: "held" });

    // Next tick while still held continues emitting held state
    const holdTick = rec.drainTickActions();
    expect(holdTick[0]).toMatchObject({ actionId: "guard", value: 1, phase: "held" });

    // Orientation change / cancel clears active hold cleanly with zero stuck inputs
    rec.setOrientation("landscape");
    expect(rec.getActivePointerCount()).toBe(0);
    const afterRotate = rec.drainTickActions();
    expect(afterRotate[0]).toMatchObject({ actionId: "guard", released: true, cancelled: true });
    expect(rec.drainTickActions()).toEqual([]);
  });

  it("supports drag-to-aim commit and drag-back-to-cancel dead-zone / invalid target rejection", () => {
    const rec = createMobileGestureRecognizer({
      paradigm: "floating-stick-minimal-arc",
      orientation: "landscape",
      cancelDeadZonePx: 14,
    });
    const spec = {
      actionId: "fireball",
      aimThresholdPx: 18,
      cancelDeadZonePx: 14,
      isCancelTarget: (x: number, y: number) => x > 800 && y < 60,
    };

    // 1. Drag out to aim, then drag back inside dead-zone -> cancelled with ZERO committed press!
    rec.handlePointerDown({ pointerId: 20, clientX: 700, clientY: 300 }, spec);
    rec.handlePointerMove({ pointerId: 20, clientX: 745, clientY: 280 });
    rec.handlePointerMove({ pointerId: 20, clientX: 705, clientY: 298 });
    rec.handlePointerUp({ pointerId: 20, clientX: 704, clientY: 299 });
    const cancelledEvents = rec.drainTickActions();
    expect(cancelledEvents.some((e) => e.pressed === true)).toBe(false);
    expect(cancelledEvents.at(-1)).toMatchObject({ actionId: "fireball", cancelled: true, phase: "cancelled" });

    // 2. Drag out to aim over invalid cancel drop zone -> cancelled!
    rec.handlePointerDown({ pointerId: 21, clientX: 700, clientY: 300 }, spec);
    rec.handlePointerMove({ pointerId: 21, clientX: 820, clientY: 30 });
    rec.handlePointerUp({ pointerId: 21, clientX: 820, clientY: 30 });
    const invalidEvents = rec.drainTickActions();
    expect(invalidEvents.some((e) => e.pressed === true)).toBe(false);

    // 3. Drag out to valid aim vector and release -> commits with aim vector!
    rec.handlePointerDown({ pointerId: 22, clientX: 700, clientY: 300 }, spec);
    rec.handlePointerMove({ pointerId: 22, clientX: 740, clientY: 270 });
    rec.handlePointerUp({ pointerId: 22, clientX: 740, clientY: 270 });
    const commitEvents = rec.drainTickActions();
    const pressed = commitEvents.find((e) => e.pressed === true);
    expect(pressed).toBeDefined();
    expect(pressed?.actionId).toBe("fireball");
    expect(pressed?.x).toBeGreaterThan(0.5);
    expect(pressed?.y).toBeLessThan(-0.4);
  });

  it("drops undelivered input on cancel or restart and releases only consumed holds", () => {
    const ctrl = mountMobileControls({ genre: "fighter-duelist", publishUiLayout: false });
    const rec = ctrl.recognizer;
    const contact = (pointerId: number, clientX = 185, timeStamp = 0) => ({ pointerId, clientX, clientY: 650, timeStamp });
    rec.handlePointerDown(contact(1));
    rec.handlePointerUp(contact(1, 185, 10));
    ctrl.reset();
    expect(ctrl.drainTickActions()).toEqual([]);

    rec.handlePointerDown(contact(1));
    rec.handlePointerMove(contact(1, 228, 30));
    rec.handlePointerCancel(1);
    expect(ctrl.drainTickActions()).toEqual([]);

    rec.handlePointerDown(contact(1, 185, 50));
    rec.handlePointerDown(contact(2, 160, 50));
    expect(rec.getActivePointerCount()).toBe(1);
    rec.handlePointerUp(contact(2, 160, 60));
    rec.advanceTime(160);
    expect(ctrl.drainTickActions()).toMatchObject([{ actionId: "guard", pressed: true }]);
    ctrl.setOrientation("landscape");
    expect(ctrl.paradigm).toBe("split-gesture-fighter");
    expect(rec.getUiLayoutRegions()).toHaveLength(2);
    expect(ctrl.drainTickActions()).toMatchObject([{ actionId: "guard", released: true, cancelled: true }]);
    expect(ctrl.drainTickActions()).toEqual([]);
    ctrl.dispose();
  });

  it("handles movement on release, independent direct contacts, and neutral stick edge activation", () => {
    const fighter = createMobileGestureRecognizer({ paradigm: "one-thumb-gesture" });
    fighter.handlePointerDown({ pointerId: 1, clientX: 200, clientY: 640, timeStamp: 0 });
    fighter.handlePointerUp({ pointerId: 1, clientX: 168, clientY: 640, timeStamp: 45 });
    expect(fighter.drainTickActions().filter(action => action.pressed).map(action => action.actionId)).toEqual(["evade"]);

    const direct = createMobileGestureRecognizer({ paradigm: "direct-manipulation" });
    direct.handlePointerDown({ pointerId: 1, clientX: 180, clientY: 625 });
    direct.handlePointerDown({ pointerId: 2, clientX: 230, clientY: 640 });
    expect(direct.drainTickActions().map(action => [action.pointerId, action.clientX])).toEqual([[1, 180], [2, 230]]);
    direct.handlePointerCancel(1);
    expect(direct.drainTickActions()).toMatchObject([{ pointerId: 1, released: true }, { pointerId: 2, phase: "held" }]);

    const stick = mountMobileControls({ paradigm: "floating-stick-minimal-arc", orientation: "landscape", publishUiLayout: false });
    stick.recognizer.handlePointerDown({ pointerId: 1, clientX: 600, clientY: 200 });
    stick.recognizer.handlePointerUp({ pointerId: 1, clientX: 600, clientY: 200 });
    expect(stick.drainTickActions()).toEqual([]);
    stick.recognizer.handlePointerDown({ pointerId: 2, clientX: 9, clientY: 280 });
    stick.recognizer.handlePointerMove({ pointerId: 2, clientX: 10, clientY: 280 });
    expect(stick.drainTickActions()).toEqual([]);
    stick.recognizer.handlePointerMove({ pointerId: 2, clientX: 55, clientY: 280 });
    expect(stick.drainTickActions()).toMatchObject([{ actionId: "move", pressed: true, pointerId: 2 }]);
    stick.recognizer.handlePointerCancel(2);
    expect(stick.floatingStick?.getState().active).toBe(false);
    expect(stick.drainTickActions()).toMatchObject([{ actionId: "move", released: true, cancelled: true }]);
    stick.dispose();
  });

  it("drives FloatingThumbstick, 2-second FirstActionHint, VitalityBar 120ms/300ms trail, and procedural texture cache", () => {
    // Floating stick
    const stick = createFloatingThumbstick({ maxRadiusPx: 50, deadZoneRatio: 0.2, activationWidthFraction: 0.5 });
    const bounds = { left: 0, top: 0, width: 844, height: 390 };
    expect(stick.handlePointerDown(1, 600, 250, bounds)).toBe(false); // Right half ignored
    expect(stick.handlePointerDown(2, 160, 260, bounds)).toBe(true);
    stick.handlePointerMove(2, 165, 260); // Inside dead-zone (5/50 = 0.1 < 0.2)
    expect(stick.getState().magnitude).toBe(0);
    stick.handlePointerMove(2, 210, 260); // Full right deflection
    expect(stick.getState().x).toBeCloseTo(1, 3);
    expect(stick.getState().magnitude).toBeCloseTo(1, 3);
    stick.handlePointerEnd(2);
    expect(stick.getState().active).toBe(false);

    // 2-second FirstActionHint
    const hint = createFirstActionHint({
      cues: [
        { id: "strike", actionId: "light-attack", label: "轻点出招", motion: "tap" },
        { id: "evade", actionId: "evade", label: "后滑闪避", motion: "swipe-left" },
      ],
      reducedMotion: true,
    });
    hint.show();
    expect(hint.getState().visible).toBe(true);
    expect(hint.getState().reducedMotion).toBe(true);
    // Immediate fade on first confirmed matching input
    expect(hint.confirmAction("light-attack")).toBe(true);
    expect(hint.getState().visible).toBe(false);
    // Replay from pause resets the cue and timing.
    hint.replayFromPause();
    expect(hint.getState().visible).toBe(true);
    expect(hint.getState().replayCount).toBe(1);
    expect(hint.step(1999).visible).toBe(true);
    hint.step(1);
    expect(hint.getState().visible).toBe(false);
    hint.dispose();

    // Vitality bar delayed damage trail (120ms hold + 300ms ease-out)
    const hp = createVitalityBarController({ maxHp: 100, initialHp: 100, holdMs: 120, easeMs: 300 });
    hp.setHp(65);
    expect(hp.getSnapshot()).toMatchObject({ currentHp: 65, trailHp: 100, holding: true });
    hp.step(60);
    expect(hp.getSnapshot().trailHp).toBe(100); // Still holding at 60ms
    // Repeated hit merges seamlessly from current trail value (100 -> 41)
    hp.setHp(41);
    hp.step(120); // Hold finishes
    hp.step(150); // Halfway through 300ms ease
    expect(hp.getSnapshot().trailHp).toBeLessThan(100);
    expect(hp.getSnapshot().trailHp).toBeGreaterThan(41);
    hp.step(200); // Converged cleanly
    expect(hp.getSnapshot().trailHp).toBe(41);
    hp.setHp(80); // Heal clears trail immediately
    expect(hp.getSnapshot().trailHp).toBe(80);

    // Seeded procedural surface texture cache + 9-slice region math
    clearProceduralTextureCache();
    const dir = createVisualDirection({ preset: "oriental-ink" });
    expect(dir.shapeMotif).toBe("ink-seal");
    const t1 = createProceduralSurfaceTexture({ seed: 42, width: 64, height: 64, dpr: 2, style: "paper" });
    const t2 = createProceduralSurfaceTexture({ seed: 42, width: 64, height: 64, dpr: 2, style: "paper" });
    expect(t1).toBe(t2);
    expect(t1.pixels.length).toBe(128 * 128 * 4);
    expect(getProceduralTextureCacheSize()).toBe(1);
    expect(computeNineSliceRegions(64, 64, 220, 88, { top: 12, right: 12, bottom: 12, left: 12 }, 2)).toHaveLength(9);
  });
});
