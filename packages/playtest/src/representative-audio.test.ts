import { expect, test } from "vitest";
import type { GameSnapshot } from "@pressmake/protocol";
import { parseDrainedTrajectory } from "./core-assertions.js";
import {
  assessHostAudio,
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  observeRepresentativeAudio,
  parseHostAudioObservation,
  type HostAudioObservation,
} from "./representative-audio.js";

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

test("does not penalize idle start-SFX decay and attributes immediate terminal completion cues", () => {
  const decayDelivery = { tick: 20, snapshot: snapshot(20, 1, .25), recentEvents: [] };
  const decayingIdle = timeline(snapshot(20, 1, .25), snapshot(21, 1, .05), snapshot(22, 1, 0));
  const risingActive = timeline(snapshot(21, 2, .35, true), snapshot(22, 2, .45, true));
  const decayResult = observeRepresentativeAudio({ metric, delivery: decayDelivery, active: risingActive, idle: decayingIdle });
  expect(decayResult).toMatchObject({ audioCueCount: 1, matchedTicks: 2 });
  expect(decayResult?.audioPeakDelta).toBeCloseTo(.2);

  const clearedAtDelivery: GameSnapshot = { ...snapshot(20, 2, .4, true), phase: "cleared" };
  const terminalResult = observeRepresentativeAudio({
    metric, delivery, idle, active: timeline(clearedAtDelivery),
  });
  expect(terminalResult).toMatchObject({ audioCueCount: 1, matchedTicks: 1 });
  expect(terminalResult?.audioPeakDelta).toBeCloseTo(.37);
});

test("prefers host-measured AnalyserNode audio and flags silent self-reported audio", () => {
  const realHostAudio: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 2,
    runningSamples: 12,
    renderedSeconds: 0.45,
    peak: 0.28,
    meanRms: 0.08,
    maxRms: 0.19,
    activeTriggers: 2,
  };
  // Works even when the game omits audioCueCount/audioOutputPeak in snapshots if host observed real audio
  const noGameAudioSnap = (tick: number, done = false): GameSnapshot => ({
    schemaVersion: 1, sceneId: "fixture", seed: 42, tick, phase: "playing", recentEvents: [], objects: [],
    metrics: { done },
  });
  const hostPreferred = observeRepresentativeAudio({
    metric,
    delivery: { tick: 20, snapshot: noGameAudioSnap(20, false), recentEvents: [] },
    active: timeline(noGameAudioSnap(21, true), noGameAudioSnap(22, true)),
    idle: timeline(noGameAudioSnap(20, false), noGameAudioSnap(21, false), noGameAudioSnap(22, false)),
    hostAudio: realHostAudio,
  });
  expect(hostPreferred).toMatchObject({
    audioCueCount: 2,
    audioPeakDelta: 0.28,
    matchedTicks: 2,
    hostAudioVerified: true,
    hostAudioPeak: 0.28,
  });

  // Silent running AudioContext while game reports audioCueCount > 0 && audioPeakDelta > 0.05 -> discrepancy warning
  const silentHostAudio: HostAudioObservation = {
    contextsCreated: 1,
    contextStates: ["running"],
    destinationConnections: 1,
    runningSamples: 10,
    renderedSeconds: 0.35,
    peak: 0,
    meanRms: 0,
    maxRms: 0,
    activeTriggers: 0,
  };
  const faked = observeRepresentativeAudio({
    metric,
    delivery,
    active,
    idle,
    hostAudio: silentHostAudio,
  });
  expect(faked).toMatchObject({
    audioCueCount: 1,
    hostAudioVerified: false,
    hostAudioPeak: 0,
  });
  expect(faked?.hostAudioDiscrepancy).toMatch(/silent output/i);

  // No AudioContext created (silent unit test) -> no false-positive warning
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, undefined)).toEqual({});
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, { ...silentHostAudio, contextsCreated: 0 })).toEqual({});
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, { ...silentHostAudio, runningSamples: 1, renderedSeconds: 0.01 })).toEqual({});
  expect(assessHostAudio({ audioCueCount: 3, audioPeakDelta: 0.4 }, { ...silentHostAudio, peak: HOST_AUDIO_SILENCE_PEAK })).toEqual({
    hostAudioVerified: true,
  });
  expect(parseHostAudioObservation(null)).toBeUndefined();
  expect(parseHostAudioObservation({ ...realHostAudio, contextStates: ["running", 123] })?.contextStates).toEqual(["running"]);
  expect(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN).toContain("__PRESSMAKE_HOST_AUDIO_PROBE__");
  expect(IN_PAGE_READ_HOST_AUDIO_PROBE_FN).toContain("__PRESSMAKE_HOST_AUDIO_PROBE__");
});
