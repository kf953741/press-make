import { describe, expect, it } from "vitest";
import { ExperienceProbeSchema, type GameSnapshot, type InputTraceStep, type ViewportPreset } from "@pressmake/protocol";
import { replayExperience } from "./experience-replay.js";

const view: ViewportPreset = { id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false };
const until = { condition: { operator: "gte", metric: "gates", value: 1 }, timeoutMs: 250 };
const probe = ExperienceProbeSchema.parse({
  action: "accelerate through the first gate",
  expected: "the gate counter increases",
  desktop: [{ type: "key", code: "ArrowUp", until }],
  mobile: [{ type: "multiTap", points: [{ x: 0.8, y: 0.8 }], until }],
  metric: { name: "gates", equals: 1 },
});

function driver(crossesGate: boolean) {
  let tick = 0;
  let gates = 0;
  let held = false;
  const calls: unknown[] = [];
  return {
    calls,
    send: async (_name: string, command: { type: string }) => {
      calls.push(command.type);
      held = command.type === "rawKeyDown" || command.type === "touchStart";
    },
    evaluate: async () => null,
    pause: async () => { tick++; if (crossesGate && held && tick >= 2) gates = 1; },
    readSnapshot: async (): Promise<GameSnapshot> => ({
      schemaVersion: 1, phase: "playing", sceneId: "track", seed: 4, tick,
      metrics: { gates }, recentEvents: [], objects: [],
    }),
  };
}

describe("bounded native-input replay", () => {
  it("holds a key until the gameplay condition changes and then releases it", async () => {
    const desktop = driver(true);
    const trace: InputTraceStep[] = [];
    await expect(replayExperience(probe, view, desktop, trace)).resolves.toContain("Observed gates");
    expect(desktop.calls).toEqual(["rawKeyDown", "keyUp"]);
    expect(trace.at(-1)?.tick).toBe(2);
  });

  it("releases a touch when its condition times out", async () => {
    const mobile = driver(false);
    await expect(replayExperience(probe, { ...view, id: "mobile", hasTouch: true, isMobile: true }, mobile, []))
      .rejects.toThrow(/timed out/);
    expect(mobile.calls).toEqual(["touchStart", "touchEnd"]);
  });
});
