import type { ExperienceProbe, GameSnapshot, InputTraceStep, ViewportPreset } from "@pressmake/protocol";
import { readFile } from "node:fs/promises";
import { decodeStandardPngRgba } from "./png.js";
import type { DrainedTrajectory, QualityInputCommand } from "./core-assertions.js";

type Input = ExperienceProbe["desktop"][number];
type Point = Extract<Input, { type: "tap" }>["at"];

interface ReplayDriver {
  send: (...args: QualityInputCommand) => Promise<unknown>;
  evaluate: (script: string) => Promise<unknown>;
  readSnapshot: () => Promise<GameSnapshot | null>;
  pause: (ms: number) => Promise<void>;
}

async function locate(point: Point, view: ViewportPreset, driver: ReplayDriver) {
  if ("x" in point) return { x: point.x * (view.width - 1), y: point.y * (view.height - 1) };
  const target = await driver.evaluate('(() => { const el = document.querySelector(' +
    JSON.stringify('[data-pm-action="' + point.target + '"]') +
    '); if (!el) return null; const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;' +
    ' return r.width && r.height && el.contains(document.elementFromPoint(x,y)) ? {x,y} : null; })()');
  if (typeof target !== "object" || !target || !("x" in target) || !("y" in target) ||
      typeof target.x !== "number" || typeof target.y !== "number" ||
      !(target.x >= 0 && target.x < view.width && target.y >= 0 && target.y < view.height)) {
    throw new Error("Cannot reach visible data-pm-action=" + point.target + " on " + view.id);
  }
  return { x: target.x, y: target.y };
}

const keyNumbers: Record<string, number> = { Space: 32, Enter: 13, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
function keyEvent(code: string) {
  const char = code.replace(/^(Key|Digit)/, "");
  return { code, key: code === "Space" ? " " : char.length === 1 ? char.toLowerCase() : char,
    windowsVirtualKeyCode: keyNumbers[code] ?? char.charCodeAt(0) };
}

/** Send real, bounded browser inputs. The project supplies data only, never an evaluation script. */
export async function replayExperience(
  probe: ExperienceProbe, view: ViewportPreset, driver: ReplayDriver, trace: InputTraceStep[],
): Promise<string> {
  const before = await driver.readSnapshot();
  if (!before || before.phase !== "playing") throw new Error("Representative action requires a playing frame");
  for (const input of probe[view.id]) {
    const tick = (await driver.readSnapshot())?.tick ?? before.tick;
    if (input.type === "key") {
      const key = keyEvent(input.code);
      await driver.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
      trace.push({ tick, action: "key_down", key: key.code });
      try {
        await driver.pause(input.holdMs ?? 90);
      } finally {
        await driver.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
        trace.push({ tick: (await driver.readSnapshot())?.tick ?? tick, action: "key_up", key: key.code });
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
          for (let i = 1; i <= 8; i++) {
            const pos = { x: start.x + (end.x - start.x) * i / 8, y: start.y + (end.y - start.y) * i / 8 };
            if (view.hasTouch) await driver.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...pos, id: 1 }] });
            else await driver.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...pos, button: "left", buttons: 1 });
            await driver.pause(16);
          }
        }
      } finally {
        if (view.hasTouch) await driver.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        else await driver.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", buttons: 0, clickCount: 1 });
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
export function replayControlDuration(probe: ExperienceProbe, view: ViewportPreset): number {
  const gestures = probe[view.id].reduce((ms, input) =>
    ms + 150 + (input.type === "key" ? input.holdMs ?? 90 : input.type === "drag" ? 280 : 0), 0);
  return gestures + (probe.settleMs ?? 100) + outcomeWaitAllowance(probe) + 600;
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
