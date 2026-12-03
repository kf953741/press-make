import type { ExperienceProbe, GameSnapshot } from "@pressmake/protocol";
import type { DrainedTrajectory, InputDeliveryBoundary } from "./core-assertions.js";

export interface RepresentativeAudio {
  audioCueCount: number;
  audioPeakDelta: number;
  matchedTicks: number;
}

/** Attribute feedback to a verified gameplay action, not start music or background timers.
 * Used when generic movement lacks a cue (e.g. turning a handle or solving a puzzle).
 * Only compare live, unmuted samples against a separate no-input run at the same game ticks. */
export function observeRepresentativeAudio(input: {
  metric: NonNullable<ExperienceProbe["metric"]>;
  delivery: InputDeliveryBoundary | null;
  active: DrainedTrajectory;
  idle: DrainedTrajectory;
}): RepresentativeAudio | undefined {
  const start = input.delivery?.snapshot;
  const { name, equals } = input.metric;
  if (!start || start.phase !== "playing" || start.tick !== input.delivery?.tick ||
      typeof start.metrics[name] !== typeof equals || start.metrics[name] === equals ||
      input.active.violations.length || input.idle.violations.length) return;
  function read(s: GameSnapshot) {
    const { audioMuted, audioUnlocked, audioContextState, audioCueCount, audioOutputPeak } = s.metrics;
    if (s.phase !== "playing" && s.phase !== "cleared" && s.phase !== "failed") return;
    if (s.seed !== start!.seed || s.sceneId !== start!.sceneId || audioMuted !== false ||
        audioUnlocked !== true || audioContextState !== "running" ||
        typeof audioCueCount !== "number" || !Number.isSafeInteger(audioCueCount) || audioCueCount < 0 ||
        typeof audioOutputPeak !== "number" || !Number.isFinite(audioOutputPeak) ||
        audioOutputPeak < 0 || audioOutputPeak > 2) return;
    return { cues: audioCueCount, peak: audioOutputPeak };
  }
  const idle = new Map(input.idle.points.map(p => [p.tick, p.snapshot]));
  const idleStart = idle.get(start.tick);
  const baseline = read(start), idleBaseline = idleStart && read(idleStart);
  if (!baseline || !idleBaseline || idleStart!.phase !== "playing" ||
      typeof idleStart!.metrics[name] !== typeof equals || idleStart!.metrics[name] === equals) return;
  let matchedTicks = 0, cueExcess = 0, peakExcess = 0, actionObserved = false, terminalActionObserved = false;
  for (const point of input.active.points) {
    const isTerminalTransition = point.snapshot.phase === "cleared" || point.snapshot.phase === "failed";
    if (point.tick < start.tick || (point.tick === start.tick && !isTerminalTransition)) continue;
    const control = idle.get(point.tick);
    if (!control || control.phase !== "playing" || typeof control.metrics[name] !== typeof equals ||
        control.metrics[name] === equals) continue;
    const a = read(point.snapshot), b = read(control);
    if (!a || !b || a.cues < baseline.cues || b.cues < idleBaseline.cues) continue;
    matchedTicks++;
    const cues = (a.cues - baseline.cues) - (b.cues - idleBaseline.cues);
    if (point.snapshot.metrics[name] === equals) {
      actionObserved = true;
      if (isTerminalTransition) terminalActionObserved = true;
      cueExcess = Math.max(cueExcess, cues);
    }
    if (cues > 0) {
      const idleRise = Math.max(0, b.peak - idleBaseline.peak);
      peakExcess = Math.max(peakExcess, (a.peak - baseline.peak) - idleRise);
    }
  }
  const minMatchedTicks = terminalActionObserved ? 1 : 2;
  if (!actionObserved || matchedTicks < minMatchedTicks || cueExcess <= 0 || peakExcess <= 0) return;
  return { audioCueCount: cueExcess, audioPeakDelta: peakExcess, matchedTicks };
}
