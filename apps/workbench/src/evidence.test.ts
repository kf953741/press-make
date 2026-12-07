import { afterEach, describe, expect, it, vi } from "vitest";
import { RevisionEvidenceCache } from "./evidence.js";
import type { RevisionEvidenceResponse, WorkspaceMediaAssetPreview } from "./types.js";
import {
  clearBoundedMediaPreviewCache,
  getBoundedMediaPreviewCache,
  putBoundedMediaPreviewCache,
} from "./workshop/studio3d-stage.js";

function makeEvidencePayload(
  revision: number,
  frameDataUrl: string,
): RevisionEvidenceResponse {
  return {
    revision: { revision },
    evidence: { promotable: true, assertions: [] },
    frames: [{ name: `desktop-action-v${revision}.png`, dataUrl: frameDataUrl }],
  } as unknown as RevisionEvidenceResponse;
}

describe("Cut #4 Long-Session Memory Hygiene — RevisionEvidenceCache & Studio3D Media LRU Budgets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a recently opened evidence entry and revokes a shared URL only after the last entry releases it", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const cache = new RevisionEvidenceCache(vi.fn(), 4096, 2);
    const shared = "blob:pressmake://workbench/shared-frame";
    await cache.load("session", 1, async () => makeEvidencePayload(1, shared));
    await cache.load("session", 2, async () => makeEvidencePayload(2, shared));
    expect(cache.get("session", 1)).toBeDefined();
    await cache.load("session", 3, async () => makeEvidencePayload(3, "data:image/png;base64,AAAA"));
    expect(cache.get("session", 2)).toBeUndefined();
    expect(cache.get("session", 1)).toBeDefined();
    expect(revoke).not.toHaveBeenCalled();
    cache.clear();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(shared);
  });

  it("Red-Team #5: enforces BOTH byte and entry budgets in RevisionEvidenceCache, evicts oldest cleanly, and revokes blob object URLs", async () => {
    const revokedUrls: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revokedUrls.push(url);
    });

    try {
      const evictedBatches: Array<ReadonlyArray<{ sessionId: string; revision: number }>> = [];
      // Budget: 64 KiB max bytes, 4 max entries
      const cache = new RevisionEvidenceCache(
        (evicted) => evictedBatches.push(evicted),
        64 * 1024,
        4,
      );

      // Push 30 entries across multiple project switches -> entryCount MUST plateau strictly <= 4!
      for (let i = 1; i <= 30; i += 1) {
        const sessionId = `sess-${Math.ceil(i / 5)}`;
        const blobUrl = `blob:pressmake://workbench/evidence-${i}`;
        const payload = makeEvidencePayload(i, blobUrl);
        await cache.load(sessionId, i, async () => payload);
        expect(cache.entryCount).toBeLessThanOrEqual(4);
        expect(cache.currentBytes).toBeLessThanOrEqual(64 * 1024);
      }

      expect(cache.entryCount).toBe(4);
      // Oldest 26 entries were evicted and their blob URLs revoked!
      expect(cache.get("sess-1", 1)).toBeUndefined();
      expect(cache.get("sess-6", 27)).toBeDefined();
      expect(cache.get("sess-6", 30)).toBeDefined();
      expect(revokedUrls).toContain("blob:pressmake://workbench/evidence-1");
      expect(revokedUrls).toContain("blob:pressmake://workbench/evidence-26");
      expect(revokedUrls).not.toContain("blob:pressmake://workbench/evidence-30");
      expect(evictedBatches.flat()).toHaveLength(26);

      // Clear revokes remaining 4 blob URLs and resets counters to 0
      cache.clear();
      expect(cache.entryCount).toBe(0);
      expect(cache.currentBytes).toBe(0);
      expect(revokedUrls).toContain("blob:pressmake://workbench/evidence-30");

      // Byte-budget strict enforcement: push entries exceeding byte cap even when entryCount < maxEntries
      const byteEvicted: Array<{ sessionId: string; revision: number }> = [];
      const byteCapped = new RevisionEvidenceCache(
        (evicted) => byteEvicted.push(...evicted),
        5_000,
        20,
      );
      for (let rev = 1; rev <= 10; rev += 1) {
        const dataUrl = `data:image/png;base64,${"A".repeat(700)}`; // ~1.5 KB UTF-16 each
        await byteCapped.load("s-byte", rev, async () => makeEvidencePayload(rev, dataUrl));
        expect(byteCapped.currentBytes).toBeLessThanOrEqual(5_000);
      }
      expect(byteCapped.get("s-byte", 1)).toBeUndefined();
      expect(byteCapped.get("s-byte", 10)).toBeDefined();
      expect(byteEvicted.length).toBeGreaterThanOrEqual(7);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("Red-Team #5 (Studio3D): bounds mediaPreviewCache by byte and entry LRU caps, revokes evicted blob URLs, and skips oversized payloads", () => {
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revoked.push(url);
    });

    try {
      const cache = new Map<string, WorkspaceMediaAssetPreview>();
      const makeMedia = (id: number, bytes: number, dataUrl?: string): WorkspaceMediaAssetPreview => ({
        path: `assets/models/m${id}.glb`,
        kind: "model3d",
        bytes,
        mimeType: "model/gltf-binary",
        dataUrl: dataUrl ?? `blob:pressmake://workbench/glb-${id}`,
      });

      // Insert 30 inspected 3D assets under a strict 10 KB / 5-entry budget
      for (let i = 1; i <= 30; i += 1) {
        const res = putBoundedMediaPreviewCache(cache, `k-${i}`, makeMedia(i, 1_500), {
          maxBytes: 10_000,
          maxEntries: 5,
        });
        expect(res.stored).toBe(true);
        expect(cache.size).toBeLessThanOrEqual(5);
        expect(res.totalBytes).toBeLessThanOrEqual(10_000);
        // Touch the latest item to verify LRU recency refresh works
        expect(getBoundedMediaPreviewCache(cache, `k-${i}`)).toBeDefined();
      }

      expect(cache.size).toBeLessThanOrEqual(5);
      expect(cache.has("k-1")).toBe(false);
      expect(revoked).toContain("blob:pressmake://workbench/glb-1");
      expect(revoked).not.toContain("blob:pressmake://workbench/glb-30");

      // Oversized payload (> maxBytes) MUST NOT be stored and MUST NOT evict healthy hot entries
      const sizeBefore = cache.size;
      const hugeRes = putBoundedMediaPreviewCache(
        cache,
        "k-huge",
        makeMedia(999, 50_000, "data:model/gltf-binary;base64," + "X".repeat(30_000)),
        { maxBytes: 10_000, maxEntries: 5 },
      );
      expect(hugeRes.stored).toBe(false);
      expect(cache.has("k-huge")).toBe(false);
      expect(cache.size).toBe(sizeBefore);

      clearBoundedMediaPreviewCache(cache);
      expect(cache.size).toBe(0);
      expect(revoked).toContain("blob:pressmake://workbench/glb-30");
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });
});
