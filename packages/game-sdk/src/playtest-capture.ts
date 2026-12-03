/**
 * Notify the PressMake recorder after a fixed simulation step. Rendering can
 * batch several simulation ticks into one browser frame; these read-only
 * snapshots keep exact-tick input/idle comparisons possible. Normal play has
 * no recorder; this call then performs no capture.
 */
export function samplePlaytestSimulationTick(): void {
  const sample = (globalThis as typeof globalThis & { __pmSampleNow?: () => void }).__pmSampleNow;
  if (typeof sample === "function") sample();
}
