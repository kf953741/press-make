/** Optional host-side diagnostic, not a GPU FPS or input latency measurement. */
export function summarizeFrameCadence(stamps: readonly number[]) {
  const gaps = stamps.slice(1).map((time, i) => time - stamps[i]!);
  if (gaps.length < 10 || gaps.some(gap => !Number.isFinite(gap) || gap <= 0)) return undefined;
  const sorted = [...gaps].sort((a, b) => a - b);
  const nth = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1]!;
  const ms = (value: number) => Math.round(value * 100) / 100;
  return {
    mode: "idle-playing-raf" as const,
    intervals: gaps.length,
    measuredMs: ms(stamps.at(-1)! - stamps[0]!),
    medianFrameIntervalMs: ms(nth(0.5)),
    p95FrameIntervalMs: ms(nth(0.95)),
    over33ms: gaps.filter(gap => gap > 1000 / 30).length,
  };
}

// Passed as a Playwright function; keep this browser routine self-contained.
export function measurePlayingAnimationFrames(durationMs: number): Promise<number[] | null> {
  return new Promise(resolve => {
    const times: number[] = [];
    const snapshot = () => (window as typeof window & {
      __PRESSMAKE__?: { getSnapshot?: () => { phase?: string; tick?: number } };
    }).__PRESSMAKE__?.getSnapshot?.();
    if (document.visibilityState !== "visible" || snapshot()?.phase !== "playing") {
      resolve(null);
      return;
    }
    const initialTick = snapshot()?.tick;
    if (typeof initialTick !== "number" || !Number.isFinite(initialTick)) {
      resolve(null);
      return;
    }
    let frame = 0;
    const deadline = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve(null);
    }, durationMs + 1500);
    const sample = (timestamp: number) => {
      if (document.visibilityState !== "visible") {
        clearTimeout(deadline);
        resolve(null);
        return;
      }
      times.push(timestamp);
      if (timestamp - times[0]! >= durationMs) {
        clearTimeout(deadline);
        const final = snapshot();
        resolve(final?.phase === "playing" && (final.tick ?? -1) > initialTick ? times : null);
      } else {
        frame = requestAnimationFrame(sample);
      }
    };
    frame = requestAnimationFrame(sample);
  });
}
