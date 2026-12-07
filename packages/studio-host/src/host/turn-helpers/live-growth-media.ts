import { randomUUID } from "node:crypto";
import type { LiveGrowthMediaRef } from "@pressmake/protocol";

const MAX_MEDIA_SNAPSHOTS = 12;
const MAX_MEDIA_BYTES = 24 * 1024 * 1024;

interface MediaSnapshot {
  relPath: string;
  sha256Hex: string;
  bytes: Buffer;
  readers: number;
}

export interface LiveGrowthMediaLease {
  bytes: Buffer;
  isActive(): boolean;
  release(): void;
}

/** Holds exact, validated bytes independently of the provider's writable checkout. */
export class LiveGrowthMedia {
  private readonly snapshots = new Map<string, MediaSnapshot>();
  private bytes = 0;
  private active = true;
  private drain: Promise<void> | undefined;
  private resolveDrain: (() => void) | undefined;

  constructor(private readonly attemptId: string) {}

  retain(relPath: string, bytes: Buffer, sha256Hex: string): LiveGrowthMediaRef | undefined {
    if (!this.active || relPath.length > 512 || bytes.length > MAX_MEDIA_BYTES) return;
    for (const [id, snapshot] of this.snapshots) {
      if (this.snapshots.size < MAX_MEDIA_SNAPSHOTS && this.bytes + bytes.length <= MAX_MEDIA_BYTES) break;
      if (snapshot.readers === 0) this.remove(id, snapshot);
    }
    if (this.snapshots.size >= MAX_MEDIA_SNAPSHOTS || this.bytes + bytes.length > MAX_MEDIA_BYTES) return;
    const assetId = randomUUID();
    this.snapshots.set(assetId, { relPath, sha256Hex, bytes, readers: 0 });
    this.bytes += bytes.length;
    return { attemptId: this.attemptId, assetId, sha256Hex };
  }

  acquire(relPath: string, ref: LiveGrowthMediaRef): LiveGrowthMediaLease | null {
    const snapshot = this.snapshots.get(ref.assetId);
    if (!this.active || !snapshot || ref.attemptId !== this.attemptId ||
        snapshot.relPath !== relPath || snapshot.sha256Hex !== ref.sha256Hex) return null;
    snapshot.readers += 1;
    let released = false;
    return {
      bytes: snapshot.bytes,
      isActive: () => this.active,
      release: () => {
        if (released) return;
        released = true;
        snapshot.readers -= 1;
        if (!this.active && snapshot.readers === 0) this.remove(ref.assetId, snapshot);
      },
    };
  }

  fence(): void {
    this.active = false;
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.readers === 0) this.remove(id, snapshot);
    }
  }

  close(): Promise<void> {
    this.fence();
    if (this.snapshots.size === 0) return Promise.resolve();
    return this.drain ??= new Promise<void>((resolve) => { this.resolveDrain = resolve; });
  }

  private remove(id: string, snapshot: MediaSnapshot): void {
    this.snapshots.delete(id);
    this.bytes -= snapshot.bytes.length;
    if (this.snapshots.size === 0) this.resolveDrain?.();
  }
}
