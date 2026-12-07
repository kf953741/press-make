import { describe, expect, it } from "vitest";
import type { GameSnapshot } from "@pressmake/protocol";
import {
  describeMetricsDiff,
  isNonDeterministicAudioAmplitudeKey,
} from "./core-assertions.js";
import { formatHorizontalOverflowFailureMessage } from "./runner.js";

function makeSnapshot(metrics: GameSnapshot["metrics"], tick = 8): GameSnapshot {
  return {
    schemaVersion: 1,
    phase: "playing",
    sceneId: "arena",
    tick,
    seed: 42,
    metrics,
    recentEvents: [],
    objects: [],
  };
}

describe("core-assertions determinism diffing & overflow diagnostics", () => {
  it("ignores real-time hardware audio amplitude jitter in describeMetricsDiff while strictly catching deterministic state divergence", () => {
    for (const key of ["audioOutputPeak", "audioPeakDelta", "audioRms", "audioWindLevel"]) {
      expect(isNonDeterministicAudioAmplitudeKey(key)).toBe(true);
    }
    for (const key of ["audioCueCount", "audioMuted", "audioUnlocked", "audioContextState", "playerHp", "score"]) {
      expect(isNonDeterministicAudioAmplitudeKey(key)).toBe(false);
    }

    const baseMetrics: GameSnapshot["metrics"] = {
      playerHp: 100,
      opponentHp: 100,
      score: 0,
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 2,
      audioOutputPeak: 0,
      audioPeakDelta: 0,
      audioRms: 0,
      audioWindLevel: 0.05,
    };

    const ctrl = makeSnapshot(baseMetrics, 8);
    const bgmJitter = makeSnapshot(
      {
        ...baseMetrics,
        audioOutputPeak: 0.859315,
        audioPeakDelta: 0.70563,
        audioRms: 0.084955,
        audioWindLevel: 0.42,
      },
      8,
    );

    // Looping BGM AnalyserNode amplitude jitter must not break baseline or post-restart determinism diffing.
    expect(describeMetricsDiff(ctrl, bgmJitter, undefined, "ctrl", "postRestart")).toEqual([]);

    // Deterministic audio state and gameplay metrics MUST still trigger exact divergence reports.
    const diverged = makeSnapshot(
      {
        ...baseMetrics,
        audioOutputPeak: 0.5,
        audioCueCount: 5,
        audioMuted: true,
        audioUnlocked: false,
        audioContextState: "suspended",
        playerHp: 82,
        score: 150,
      },
      8,
    );
    const diffs = describeMetricsDiff(ctrl, diverged, undefined, "ctrl", "postRestart");
    expect(diffs).toEqual(
      expect.arrayContaining([
        expect.stringContaining("metric.audioCueCount"),
        expect.stringContaining("metric.audioMuted"),
        expect.stringContaining("metric.audioUnlocked"),
        expect.stringContaining("metric.audioContextState"),
        expect.stringContaining("metric.playerHp"),
        expect.stringContaining("metric.score"),
      ]),
    );
    expect(diffs.some((d) => d.includes("audioOutputPeak"))).toBe(false);
  });

  it("reports malformed non-numeric values even under audio amplitude metric keys", () => {
    const ctrl = makeSnapshot({ audioOutputPeak: 0.12 });
    const bad = makeSnapshot({ audioOutputPeak: "broken" });
    expect(describeMetricsDiff(ctrl, bad)).toEqual([
      'metric.audioOutputPeak (ctrl=0.12, input="broken")',
    ]);
  });

  it("formats boot-failure horizontal overflow message clearly instead of reporting equal scrollWidth/clientWidth", () => {
    expect(
      formatHorizontalOverflowFailureMessage("page.goto timeout after 5000ms", 1280, 1280),
    ).toBe("Cannot verify horizontal overflow because boot failed: page.goto timeout after 5000ms");
    expect(formatHorizontalOverflowFailureMessage(null, 1340, 1280)).toBe(
      "Horizontal overflow detected: scrollWidth=1340 > clientWidth=1280",
    );
    expect(formatHorizontalOverflowFailureMessage(undefined, 420, 390)).toBe(
      "Horizontal overflow detected: scrollWidth=420 > clientWidth=390",
    );
  });
});
