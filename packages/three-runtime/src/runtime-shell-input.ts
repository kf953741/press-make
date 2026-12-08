import type { RuntimeInputActionFrameEvent, RuntimeSession } from "./runtime-session.js";

/** Browser input is sampled at the shell boundary; RuntimeSession remains DOM-free. */
export function createRuntimeShellInput(session: RuntimeSession, target?: EventTarget) {
  const held = new Map<string, RuntimeInputActionFrameEvent>();
  let queued: RuntimeInputActionFrameEvent[] = [];
  let priorTouches = new Set<string>();
  const onKey = (event: Event) => {
    const key = event as KeyboardEvent;
    const down = event.type === "keydown";
    const frame = session.input.translateDeviceInput("keyboard", key.code, 0, down ? 1 : 0,
      { pressed: down && !held.has(key.code), released: !down });
    if (!frame || key.repeat) return;
    if (down) held.set(key.code, frame); else held.delete(key.code);
    queued.push(frame);
  };
  const clear = () => {
    for (const frame of held.values()) queued.push({ ...frame, value: 0, pressed: false, released: true });
    held.clear();
  };
  target?.addEventListener("keydown", onKey);
  target?.addEventListener("keyup", onKey);
  target?.addEventListener("blur", clear);
  return {
    pushActionFrames(extraFrames: readonly RuntimeInputActionFrameEvent[]) {
      for (const frame of extraFrames) {
        if (!frame || typeof frame.actionId !== "string" || !frame.actionId) continue;
        queued.push(frame);
      }
    },
    sample(
      touches: ReadonlySet<string>,
      extraFrames?: readonly RuntimeInputActionFrameEvent[],
    ): RuntimeInputActionFrameEvent[] {
      let frames = extraFrames && extraFrames.length > 0 ? [...queued, ...extraFrames] : queued;
      queued = [];
      const keyboardValues = new Map<string, number>();
      for (const frame of held.values()) {
        keyboardValues.set(frame.actionId, (keyboardValues.get(frame.actionId) ?? 0) + frame.value);
      }
      for (const [actionId, value] of keyboardValues) {
        const pending = frames.filter((frame) => frame.actionId === actionId);
        if (session.input.isTriggerAction(actionId) && pending.length === 0) continue;
        frames = frames.filter((frame) => frame.actionId !== actionId);
        frames.push({ tick: 0, actionId, value: Math.max(-1, Math.min(1, value)), pressed: pending.some((frame) => frame.pressed), released: false, sourceDevice: "keyboard" });
      }
      for (const touch of touches) {
        const actionId = session.input.resolveDeviceBinding("touch", touch) ?? touch;
        if (session.input.isTriggerAction(actionId) && priorTouches.has(touch)) continue;
        const translated = session.input.translateDeviceInput("touch", touch, 0, 1, { pressed: !priorTouches.has(touch) });
        frames.push(translated ?? { tick: 0, actionId: touch, value: 1, pressed: !priorTouches.has(touch), sourceDevice: "touch" });
      }
      for (const touch of priorTouches) if (!touches.has(touch)) {
        const translated = session.input.translateDeviceInput("touch", touch, 0, 0, { released: true });
        frames.push(translated ?? { tick: 0, actionId: touch, value: 0, released: true, sourceDevice: "touch" });
      }
      priorTouches = new Set(touches);
      return frames;
    },
    reset() { held.clear(); queued = []; priorTouches.clear(); },
    dispose() {
      target?.removeEventListener("keydown", onKey);
      target?.removeEventListener("keyup", onKey);
      target?.removeEventListener("blur", clear);
    },
  };
}
