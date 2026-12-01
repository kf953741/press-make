export interface RuntimeQualityTelemetry {
  readonly rendererBackend: "webgpu" | "webgl2" | "canvas2d";
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  readonly visibleActorCount: number;
  readonly activeBoneCount: number;
  readonly animatedBoneDelta: number;
  readonly footSlipMeters: number | null;
  readonly surfaceTrailPoints: number;
  readonly contactEventsCount: number;
  readonly vfxSpawnedCount: number;
  readonly cameraOccluded: boolean;
  readonly audioUnlocked: boolean;
  readonly audioMuted: boolean;
  readonly audioActiveCues: number;
  readonly audioWindLevel: number;
  readonly frameTimeP95Ms: number;
  readonly tuningAppliedKeys: readonly string[];
}

/**
 * Rolling ring buffer computing P95 frame time (ms) without per-frame allocations during gameplay.
 */
export class FrameTimeTracker {
  private readonly samples: Float64Array;
  private cursor = 0;
  private count = 0;

  constructor(capacity = 120) {
    this.samples = new Float64Array(Math.max(16, capacity));
  }

  record(frameMs: number): void {
    if (!Number.isFinite(frameMs) || frameMs < 0) return;
    this.samples[this.cursor] = frameMs;
    this.cursor = (this.cursor + 1) % this.samples.length;
    if (this.count < this.samples.length) this.count += 1;
  }

  p95(): number {
    if (this.count === 0) return 0;
    const copy = Array.from(this.samples.subarray(0, this.count)).sort((a, b) => a - b);
    const idx = Math.min(copy.length - 1, Math.floor(copy.length * 0.95));
    return Number((copy[idx] ?? 0).toFixed(2));
  }

  reset(): void {
    this.cursor = 0;
    this.count = 0;
  }
}
