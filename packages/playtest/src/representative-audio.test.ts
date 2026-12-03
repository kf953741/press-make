import { expect, test } from "vitest";
import type { GameSnapshot } from "@pressmake/protocol";
import { parseDrainedTrajectory } from "./core-assertions.js";
import { observeRepresentativeAudio } from "./representative-audio.js";

const snapshot = (tick: number, cues: number, peak: number, done = false, muted = false): GameSnapshot => ({
  schemaVersion: 1, sceneId: "fixture", seed: 42, tick, phase: "playing", recentEvents: [], objects: [],
  metrics: { done, audioMuted: muted, audioUnlocked: true, audioContextState: "running",
    audioCueCount: cues, audioOutputPeak: peak },
});
const timeline = (...s: GameSnapshot[]) => parseDrainedTrajectory(s, [], "generic-interactive");
const metric = { name: "done", equals: true };
const delivery = { tick: 20, snapshot: snapshot(20, 1, .03), recentEvents: [] };
const active = timeline(snapshot(21, 2, .1, true), snapshot(22, 2, .4, true));
const idle = timeline(snapshot(20, 4, .01), snapshot(21, 4, .02), snapshot(22, 4, .03));

test("attributes a puzzle reward sound to its native action, not starting cue counts or background levels", () => {
  const result = observeRepresentativeAudio({ metric, delivery, active, idle });
  expect(result).toMatchObject({ audioCueCount: 1, matchedTicks: 2 });
  expect(result?.audioPeakDelta).toBeCloseTo(.35);
});

test("rejects unmatched, muted or pre-input evidence and cues that also play in an idle game", () => {
  expect(observeRepresentativeAudio({
    metric, delivery, active, idle: timeline(snapshot(20, 4, .01), snapshot(21, 5, .02), snapshot(22, 5, .03)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, active, idle: timeline(snapshot(21, 4, .02), snapshot(22, 4, .03)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(21, 2, .3, true, true), snapshot(22, 2, .3, true, true)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(19, 2, .3, true), snapshot(20, 2, .3, true)),
  })).toBeUndefined();
});

test("rejects unrelated audio and unique cues without an observed output rise", () => {
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(21, 2, .4), snapshot(22, 2, .4)),
  })).toBeUndefined();
  expect(observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(snapshot(21, 2, .03, true), snapshot(22, 2, .04, true)),
  })).toBeUndefined();
});
