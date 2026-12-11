import type {
  ExperienceProbe,
  GameSnapshot,
  InputTraceStep,
  MobileGestureProbeEvidence,
  ViewportPreset,
} from "@pressmake/protocol";
import { readFile } from "node:fs/promises";
import { decodeStandardPngRgba } from "./png.js";
import type { DrainedTrajectory, QualityInputCommand } from "./assertion-primitives.js";

type BaseInput = ExperienceProbe["desktop"][number];
type Point = Extract<BaseInput, { type: "tap" }>["at"];
type ConditionalInput = Extract<BaseInput, { until?: unknown }>;
type ReplayUntil = NonNullable<ConditionalInput["until"]>;

export type ExtendedExperienceProbe = ExperienceProbe;

export interface ReplayDriver {
  send: (...args: QualityInputCommand) => Promise<unknown>;
  evaluate: (script: string) => Promise<unknown>;
  readSnapshot: () => Promise<GameSnapshot | null>;
  pause: (ms: number) => Promise<void>;
}

export function resolveExperienceProbeSequence(
  probe: ExperienceProbe | ExtendedExperienceProbe,
  view: ViewportPreset,
): readonly BaseInput[] {
  return view.id === "mobile-landscape" ? probe[view.id] ?? probe.mobile : probe[view.id];
}

const inPageGestureZones = `(() => {
  const entries = globalThis.__PRESSMAKE__?.getUiLayout?.() ?? globalThis.__PRESSMAKE_UI_LAYOUT__;
  return Array.isArray(entries) ? entries.slice(0, 64).filter(entry => entry && entry.visible !== false &&
    ["gesture-zone", "direct-touch"].includes(entry.kind) && typeof entry.id === "string" &&
    Array.isArray(entry.rectCss) && entry.rectCss.length === 4 && entry.rectCss.every(Number.isFinite)) : [];
})()`;

async function locate(point: Point, view: ViewportPreset, driver: Pick<ReplayDriver, "evaluate">) {
  if ("x" in point) return { x: point.x * (view.width - 1), y: point.y * (view.height - 1) };
  const target = await driver.evaluate(
    "(() => {" +
      "const id = " + JSON.stringify(point.target) + ";" +
      'const key = CSS.escape(id);' +
      'for (const el of document.querySelectorAll(`[data-pm-action="${key}"], [data-pm-gesture-zone="${key}"]`)) {' +
      "  const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;" +
      "  if (r.width && r.height && el.contains(document.elementFromPoint(x,y))) return {x,y}; }" +
      "const declared = " + inPageGestureZones + ";" +
      "for (const zone of declared.filter(entry => entry.id === id || entry.actionIds?.includes(id))) {" +
      "  const [left, top, width, height] = zone.rectCss; const x = left + width / 2, y = top + height / 2;" +
      "  const hit = document.elementFromPoint(x, y);" +
      '  if (width >= 44 && height >= 44 && hit?.closest("canvas, [data-pm-gesture-surface], [data-pm-gesture-zone]")) return {x,y};' +
      "}" +
      "return null;" +
    "})()",
  );
  if (typeof target !== "object" || !target || !("x" in target) || !("y" in target) ||
      typeof target.x !== "number" || typeof target.y !== "number" ||
      !(target.x >= 0 && target.x < view.width && target.y >= 0 && target.y < view.height)) {
    throw new Error("Cannot reach visible data-pm-action=" + point.target + " on " + view.id);
  }
  return { x: target.x, y: target.y };
}

const keyNumbers: Record<string, number> = {
  Space: 32,
  Enter: 13,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
};
const keyNames: Record<string, string> = {
  Space: " ",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  ControlLeft: "Control",
  ControlRight: "Control",
  AltLeft: "Alt",
  AltRight: "Alt",
};
const keyModifierBits: Record<string, number> = {
  AltLeft: 1,
  AltRight: 1,
  ControlLeft: 2,
  ControlRight: 2,
  ShiftLeft: 8,
  ShiftRight: 8,
};
const keyLocations: Record<string, number> = {
  ShiftLeft: 1,
  ShiftRight: 2,
  ControlLeft: 1,
  ControlRight: 2,
  AltLeft: 1,
  AltRight: 2,
};
function keyEvent(code: string, modifiers?: number) {
  const char = code.replace(/^(Key|Digit)/, "");
  const location = keyLocations[code];
  return {
    code,
    key: keyNames[code] ?? (char.length === 1 ? char.toLowerCase() : char),
    windowsVirtualKeyCode: keyNumbers[code] ?? char.charCodeAt(0),
    ...(location !== undefined ? { location } : {}),
    ...(modifiers !== undefined ? { modifiers } : {}),
  };
}

async function waitForReplayCondition(
  until: ReplayUntil,
  driver: ReplayDriver,
  initial: GameSnapshot,
  afterInputTick?: number,
): Promise<void> {
  const { condition, timeoutMs } = until;
  const deadline = performance.now() + timeoutMs;
  for (let elapsed = 0; ; ) {
    const state = await driver.readSnapshot();
    if (state && state.seed !== initial.seed) throw new Error("Replay switched to a different game run");
    if (state && (afterInputTick === undefined || state.tick > afterInputTick)) {
      if (condition.operator === "phase") {
        if (state.phase === condition.value) return;
      } else if (Object.hasOwn(state.metrics, condition.metric)) {
        const actual = state.metrics[condition.metric];
        if (condition.operator === "eq" && actual === condition.value) return;
        if (typeof actual === "number" && (condition.operator === "gte" ? actual >= condition.value :
          condition.operator === "lte" && actual <= condition.value)) return;
      }
    }
    const delay = Math.min(50, timeoutMs - elapsed, deadline - performance.now());
    if (delay <= 0) break;
    await driver.pause(delay);
    elapsed += delay;
  }
  throw new Error("Replay condition timed out after " + timeoutMs + " ms: " + JSON.stringify(condition));
}

/** Send real, bounded browser inputs. The project supplies data only, never an evaluation script. */
export async function replayExperience(
  probe: ExperienceProbe | ExtendedExperienceProbe, view: ViewportPreset, driver: ReplayDriver, trace: InputTraceStep[],
): Promise<string> {
  const before = await driver.readSnapshot();
  if (!before || before.phase !== "playing") throw new Error("Representative action requires a playing frame");
  const sequence = resolveExperienceProbeSequence(probe, view);
  for (const input of sequence) {
    const tick = (await driver.readSnapshot())?.tick ?? before.tick;
    if (input.type === "wait") {
      await waitForReplayCondition(input.until, driver, before);
    } else if (input.type === "key") {
      const key = keyEvent(input.code, keyModifierBits[input.code]);
      await driver.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
      trace.push({ tick, action: "key_down", key: key.code });
      try {
        if (input.until) await waitForReplayCondition(input.until, driver, before, tick);
        else await driver.pause(input.holdMs ?? 90);
      } finally {
        await driver.send("Input.dispatchKeyEvent", { type: "keyUp", ...keyEvent(input.code) });
        trace.push({ tick: (await driver.readSnapshot())?.tick ?? tick, action: "key_up", key: key.code });
      }
    } else if (input.type === "chord") {
      // Press modifier keys first so non-modifier keys receive active Shift/Ctrl/Alt bits regardless of input array order.
      const deduped = [...new Set(input.codes)];
      const codes = [
        ...deduped.filter((code) => (keyModifierBits[code] ?? 0) !== 0),
        ...deduped.filter((code) => (keyModifierBits[code] ?? 0) === 0),
      ];
      const pressed: string[] = [];
      const computeModifiers = (held: readonly string[]): number => {
        let bits = 0;
        for (const heldCode of held) bits |= keyModifierBits[heldCode] ?? 0;
        return bits;
      };
      let releaseError: unknown;
      try {
        for (const code of codes) {
          pressed.push(code);
          const key = keyEvent(code, computeModifiers(pressed));
          await driver.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
          trace.push({ tick: (await driver.readSnapshot())?.tick ?? tick, action: "key_down", key: key.code });
        }
        if (input.until) await waitForReplayCondition(input.until, driver, before, tick);
        else await driver.pause(input.holdMs ?? 120);
      } finally {
        while (pressed.length > 0) {
          const code = pressed.pop()!;
          const key = keyEvent(code, computeModifiers(pressed));
          try {
            await driver.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
            trace.push({ tick: (await driver.readSnapshot())?.tick ?? tick, action: "key_up", key: key.code });
          } catch (err) {
            releaseError ??= err;
          }
        }
      }
      if (releaseError !== undefined) throw releaseError;
    } else if (input.type === "multiTap") {
      const coords: Array<{ x: number; y: number }> = [];
      for (const pt of input.points) {
        coords.push(await locate(pt, view, driver));
      }
      for (const pos of coords) {
        trace.push({
          tick,
          action: "pointer_tap",
          xRatio: Math.max(0, Math.min(1, pos.x / view.width)),
          yRatio: Math.max(0, Math.min(1, pos.y / view.height)),
        });
      }
      if (view.hasTouch || coords.length > 1) {
        // Chromium CDP Input.dispatchTouchEvent starts all simultaneous touches in ONE touchStart
        // and cleanly releases all active fingers with an empty touchPoints array in touchEnd.
        const touchPoints = coords.map((pt, i) => ({ ...pt, id: i + 1 }));
        await driver.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints,
        });
        try {
          if (input.until) await waitForReplayCondition(input.until, driver, before, tick);
          else await driver.pause(input.holdMs ?? 120);
        } finally {
          await driver.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        }
      } else if (coords.length === 1) {
        const pos = coords[0]!;
        await driver.send("Input.dispatchMouseEvent", { type: "mousePressed", ...pos, button: "left", buttons: 1, clickCount: 1 });
        try {
          if (input.until) await waitForReplayCondition(input.until, driver, before, tick);
          else await driver.pause(input.holdMs ?? 120);
        } finally {
          await driver.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pos, button: "left", buttons: 0, clickCount: 1 });
        }
      }
    } else {
      const start = await locate(input.type === "drag" ? input.from : input.at, view, driver);
      const end = input.type === "drag" ? await locate(input.to, view, driver) : start;
      const xy = { xRatio: start.x / view.width, yRatio: start.y / view.height };
      trace.push(input.type === "tap" ? { tick, action: "pointer_tap", ...xy }
        : { tick, action: "pointer_drag", ...xy, toXRatio: end.x / view.width, toYRatio: end.y / view.height });
      if (view.hasTouch) await driver.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...start, id: 1 }] });
      else await driver.send("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", buttons: 1, clickCount: 1 });
      try {
        if (input.type === "drag") {
          const steps = Math.max(1, Math.min(32, Math.round(input.steps ?? 8)));
          const stepDelayMs =
            input.durationMs !== undefined && input.durationMs > 0
              ? Math.max(4, Math.round(input.durationMs / steps))
              : 16;
          for (let i = 1; i <= steps; i++) {
            const pos = { x: start.x + (end.x - start.x) * i / steps, y: start.y + (end.y - start.y) * i / steps };
            if (view.hasTouch) await driver.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...pos, id: 1 }] });
            else await driver.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...pos, button: "left", buttons: 1 });
            await driver.pause(stepDelayMs);
          }
          // A real virtual stick stays deflected until the finger comes up.
          // Hold the end of the same native gesture, without re-sending events.
          if (input.until) await waitForReplayCondition(input.until, driver, before, tick);
          else if (input.holdMs) await driver.pause(input.holdMs);
        } else if (input.holdMs && input.holdMs > 0) {
          await driver.pause(input.holdMs);
        }
      } finally {
        if (view.hasTouch) {
          await driver.send("Input.dispatchTouchEvent", {
            type: input.type === "drag" && input.cancel ? "touchCancel" : "touchEnd",
            touchPoints: [],
          });
        } else {
          await driver.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", buttons: 0, clickCount: 1 });
        }
      }
    }
    await driver.pause(65);
  }
  await driver.pause(probe.settleMs ?? 100);
  let after = await driver.readSnapshot();
  if (probe.metric && before.metrics[probe.metric.name] !== probe.metric.equals) {
    // Rendering and physics progress at different wall-clock rates in an offscreen viewport.
    // Observe the real transition without re-sending input or advancing the game hook.
    const { name, equals } = probe.metric;
    for (let remaining = outcomeWaitAllowance(probe);
      after && after.seed === before.seed && after.metrics[name] !== equals && remaining > 0; remaining -= 100) {
      await driver.pause(Math.min(100, remaining));
      after = await driver.readSnapshot();
    }
  }
  if (!after || after.seed !== before.seed) throw new Error("Missing representative action result in the same run");
  if (probe.metric) {
    const { name, equals } = probe.metric;
    if (before.metrics[name] === equals || after.metrics[name] !== equals) {
      throw new Error(name + " transitioned " + JSON.stringify(before.metrics[name]) + " → " +
        JSON.stringify(after.metrics[name]) + "; required a transition to " + JSON.stringify(equals));
    }
  }
  return probe.action + " • Expected on screen: " + probe.expected +
    (probe.metric ? " • Observed " + probe.metric.name + " → " + JSON.stringify(probe.metric.equals) : " • Inputs delivered; inspect the captured result.");
}

function outcomeWaitAllowance(probe: ExperienceProbe): number {
  return probe.metric ? Math.min(3000, Math.max(750, 2 * (probe.settleMs ?? 100))) : 0;
}

/** Leave room for the same sequence in an independent idle run, including compositor and CDP latency. */
export function replayControlDuration(probe: ExperienceProbe | ExtendedExperienceProbe, view: ViewportPreset): number {
  const sequence = resolveExperienceProbeSequence(probe, view);
  const gestures = sequence.reduce((ms, input) =>
    ms + 150 + (
      "until" in input && input.until
        ? input.until.timeoutMs + (input.type === "drag" ? (input.durationMs ?? 280) : 0)
        : input.type === "key"
        ? input.holdMs ?? 90
        : input.type === "chord" || input.type === "multiTap"
          ? input.holdMs ?? 120
          : input.type === "drag"
            ? (input.durationMs ?? 280) + (input.holdMs ?? 0)
            : input.type === "tap" ? input.holdMs ?? 0 : 0
    ), 0);
  return gestures + (probe.settleMs ?? 100) + outcomeWaitAllowance(probe) + 600;
}

export interface GestureProbeSpec {
  readonly gestureType: "tap" | "hold" | "swipe" | "cancel";
  readonly zoneId?: string;
  readonly actionId?: string;
  readonly from: Point;
  readonly to?: Point;
  /** Hold duration in ms (for `hold`, defaults to 180ms >= 160ms). */
  readonly holdMs?: number;
  /** Swipe duration in ms (defaults to 140ms). */
  readonly durationMs?: number;
  /** Interpolated swipe steps (defaults to 8). */
  readonly steps?: number;
  /** Optional metric name expected to change (or stay unchanged on cancel/blocked). */
  readonly expectMetricName?: string;
  /** When true, asserts ZERO gameplay state/metric change occurred (e.g. cancelled or menu-blocked gesture). */
  readonly expectNoCommit?: boolean;
  /** Independent no-input state at the observed tick, needed to verify blocked input. */
  readonly readIdleSnapshot?: (tick: number) => GameSnapshot | undefined;
}

/**
 * Dispatches an explicit native touch gesture probe (tap, >=160ms hold, directional swipe with
 * explicit duration + steps, or touchCancel) against a declared zone and returns verifiable
 * `MobileGestureProbeEvidence`.
 */
export async function runMobileGestureProbe(
  spec: GestureProbeSpec,
  view: ViewportPreset,
  driver: ReplayDriver,
): Promise<MobileGestureProbeEvidence> {
  if (!view.hasTouch) throw new Error(`A native touch viewport is required for ${spec.gestureType}`);
  if (spec.gestureType === "swipe" && !spec.to) throw new Error("A swipe requires an endpoint");
  const before = await driver.readSnapshot();
  const start = await locate(spec.from, view, driver);
  const end = spec.to ? await locate(spec.to, view, driver) : start;
  const startedAt = performance.now();

  const isQuickTap = spec.gestureType === "tap" && !(spec.holdMs && spec.holdMs > 0);
  if (isQuickTap) {
    // Pipeline touchStart + touchEnd with a deterministic 16ms CDP event delta so slow
    // browser IPC or main-thread stalls cannot cross the 160ms hold threshold and
    // reclassify a native tap as a hold.
    const timestamp = Date.now() / 1000;
    await Promise.all([
      driver.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        timestamp,
        touchPoints: [{ ...start, id: 1 }],
      }),
      driver.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        timestamp: timestamp + 0.016,
        touchPoints: [],
      }),
    ]);
  } else if (spec.gestureType === "swipe" || spec.gestureType === "cancel") {
    const steps = Math.max(2, Math.min(32, Math.round(spec.steps ?? 8)));
    const durationMs = Math.min(800, Math.max(32, Math.round(spec.durationMs ?? 140)));
    const stepPause = Math.max(4, Math.round(durationMs / steps));
    const timestamp = Date.now() / 1000;
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    const queueTouch = (...args: QualityInputCommand) => pending.push(Promise.allSettled([driver.send(...args)]));

    // Keep the intended movement cadence while Chromium acknowledges prior
    // events. Waiting for each round trip can turn a swipe into a hold.
    queueTouch("Input.dispatchTouchEvent", { type: "touchStart", timestamp, touchPoints: [{ ...start, id: 1 }] });
    try {
      for (let i = 1; i <= steps; i++) {
        queueTouch("Input.dispatchTouchEvent", {
          type: "touchMove",
          timestamp: timestamp + ((i - 1) * stepPause) / 1000,
          touchPoints: [{
            x: start.x + ((end.x - start.x) * i) / steps,
            y: start.y + ((end.y - start.y) * i) / steps,
            id: 1,
          }],
        });
        await driver.pause(stepPause);
      }
    } finally {
      queueTouch("Input.dispatchTouchEvent", {
        type: spec.gestureType === "cancel" ? "touchCancel" : "touchEnd",
        timestamp: timestamp + steps * stepPause / 1000,
        touchPoints: [],
      });
      const failed = (await Promise.all(pending)).flat().find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  } else {
    await driver.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...start, id: 1 }],
    });

    try {
      if (spec.gestureType === "hold") {
        await driver.pause(Math.min(1500, Math.max(160, spec.holdMs ?? 200)));
      } else if (spec.holdMs && spec.holdMs > 0) {
        await driver.pause(spec.holdMs);
      }
    } finally {
      await driver.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    }
  }

  await driver.pause(60);
  const after = await driver.readSnapshot();
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  let stateChanged = false;
  const idle = after && spec.readIdleSnapshot?.(after.tick);
  const comparable = before && after && before.seed === after.seed && before.sceneId === after.sceneId && after.tick >= before.tick;
  const observedAgainstIdle = comparable && idle && idle.seed === after.seed && idle.sceneId === after.sceneId && idle.tick === after.tick;
  if (comparable) {
    const reference = observedAgainstIdle ? idle : before;
    if (spec.expectMetricName) {
      stateChanged = reference.metrics[spec.expectMetricName] !== after.metrics[spec.expectMetricName];
    } else {
      stateChanged =
        reference.phase !== after.phase ||
        JSON.stringify(reference.metrics) !== JSON.stringify(after.metrics);
    }
  }

  return {
    viewportId: view.id,
    gestureType: spec.gestureType,
    ...(spec.zoneId ? { zoneId: spec.zoneId } : {}),
    ...(spec.actionId ? { actionId: spec.actionId } : {}),
    dispatched: true,
    stateChanged,
    ...(spec.expectNoCommit && observedAgainstIdle ? { committedOnBlockedOrCancelled: stateChanged } : {}),
    durationMs,
  };
}

/** Selects a representative native gesture from the game's reachable input zones. */
export async function findDeclaredMobileGesture(view: ViewportPreset, driver: Pick<ReplayDriver, "evaluate">): Promise<GestureProbeSpec | undefined> {
  if (!view.hasTouch) return undefined;
  const zones = await driver.evaluate(inPageGestureZones) as Array<{ id: string; paradigm?: string; actionIds?: string[] }> | null;
  if (!Array.isArray(zones)) return undefined;
  const zone = zones.find((item) => item.actionIds?.includes("light-attack")) ?? zones.find((item) => item.actionIds?.length);
  if (!zone) return undefined;
  const from = { target: zone.id };
  const actionId = zone.actionIds![0]!;
  if (zone.paradigm === "one-thumb-drag-steer" || zone.paradigm === "floating-stick-minimal-arc") {
    const start = await locate(from, view, driver);
    return { gestureType: "swipe", from, to: { x: Math.min(0.96, (start.x + 58) / (view.width - 1)), y: start.y / (view.height - 1) }, zoneId: zone.id, actionId };
  }
  return { gestureType: zone.paradigm === "steer-zones" ? "hold" : "tap", from, zoneId: zone.id, actionId };
}

export async function assessExperienceResult(params: {
  probe: ExperienceProbe; result?: string | undefined; error?: string | undefined; deliveryTick?: number | undefined;
  control: DrainedTrajectory; active: DrainedTrajectory; before?: string | undefined; after?: string | undefined;
}): Promise<{ passed: boolean; message: string }> {
  if (params.error || !params.result) return { passed: false, message: params.error ?? "The representative action did not finish" };
  if (!params.before || !params.after || params.deliveryTick === undefined) {
    return { passed: false, message: "A real input and two frames from the same playthrough are required" };
  }
  const metric = params.probe.metric;
  if (metric) {
    const idle = new Map(params.control.points.map(p => [p.tick, p.snapshot]));
    const afterInput = params.deliveryTick;
    const observed = params.active.points.some(p => {
      const control = idle.get(p.tick);
      return p.tick >= afterInput && control && p.snapshot.metrics[metric.name] === metric.equals &&
        control.metrics[metric.name] !== metric.equals;
    });
    if (!observed) return { passed: false, message: "Could not distinguish the requested " + metric.name + " result from an idle run at the same tick" };
  }
  try {
    const [before, after] = await Promise.all([params.before, params.after].map(async file => decodeStandardPngRgba(await readFile(file))));
    if (!before || !after || before.width !== after.width || before.height !== after.height ||
        before.channels !== after.channels || Buffer.from(before.pixels.buffer, before.pixels.byteOffset, before.pixels.byteLength).equals(after.pixels)) {
      return { passed: false, message: "The declared visible result has no comparable change in the two gameplay frames" };
    }
  } catch {
    return { passed: false, message: "Could not decode the representative-action frame pair" };
  }
  return { passed: true, message: params.result };
}
