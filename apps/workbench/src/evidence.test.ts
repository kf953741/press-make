import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RevisionEvidenceCache,
  buildPlaytestPolishPrompt,
  summarizeRevisionEvidence,
} from "./evidence.js";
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

describe("Workbench evidence uiCraft canonical harmonization & summaries", () => {
  const digest = "f".repeat(64);
  const baseQuality = {
    schemaVersion: 1 as const,
    artifactDigestHex: digest,
    suiteVersion: "2.0.0",
    archetypeId: "custom-3d-runtime",
    renderBackend: "webgl2",
    tier: "deliverable" as const,
    score0to10: 9.5,
    createdAt: "2026-12-09T00:00:00.000Z",
    rejectionReasons: [],
    checks: [
      { id: "audio_responsiveness" as const, name: "Audio", required: true, passed: true, score: 1, detail: "ok" },
    ],
  };

  function makeEvidence(overrides?: Partial<RevisionEvidenceResponse["evidence"]>): RevisionEvidenceResponse["evidence"] {
    return {
      evidenceId: "ev-wb-1",
      artifactDigestHex: digest,
      testSuiteVersion: "2.0.0",
      seed: 1,
      startSceneId: "arena",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      promotable: true,
      environments: [],
      assertions: [],
      contactSheetPaths: [],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 50,
      createdAt: "2026-12-09T00:00:00.000Z",
      ...overrides,
    };
  }

  it("preserves exact qualityAssessment summary shape when uiCraft is absent", () => {
    expect(summarizeRevisionEvidence(makeEvidence({ qualityAssessment: baseQuality }))).toEqual({
      label: "玩法与自动质量检查通过",
      qualityGaps: [],
    });
  });

  it("harmonizes uiCraft from visualAssessment.uiCraft and top-level uiCraft and reflects fix_first / missing status cleanly", () => {
    const failingUiCraft = {
      policyVersion: "ui-craft-v1" as const,
      profile: "fighting-ui-v1" as const,
      status: "measured" as const,
      verdict: "fix_first" as const,
      artifactDigestHex: digest,
      noticeZh: "游戏界面待调整" as const,
      viewports: [
        {
          viewportId: "mobile" as const,
          phase: "playing",
          status: "measured" as const,
          findings: [
            {
              code: "GAME_CONTROL_EMOJI" as const,
              severity: "blocking" as const,
              confidence: "confirmed" as const,
              viewportId: "mobile" as const,
              phase: "playing",
              target: "btn-strike",
              message: "Emoji icon found",
            },
          ],
        },
      ],
      findings: [],
    };

    // Nested visualAssessment.uiCraft (legacy shape) blocks "deliverable" green badge
    const nestedEv = makeEvidence({
      qualityAssessment: baseQuality,
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: digest,
        rubricVersion: "visual-craft-v1",
        score0to100: 88,
        threshold0to100: 75,
        verdict: "fix_first",
        subscores: {
          heroSilhouette: 88,
          worldComposition: 88,
          lightingMaterials: 88,
          artCohesion: 88,
          motionEffects: 88,
          gameplayReadability: 88,
        },
        blockingIssues: [],
        uiCraft: failingUiCraft,
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    });
    const fromNested = summarizeRevisionEvidence(nestedEv);
    expect(fromNested.label).toBe("玩法通过 · 游戏界面待调整");
    expect(fromNested.qualityGaps).toEqual(["控件使用了 Emoji 图标"]);
    expect(fromNested.uiCraftStatus).toBe("fix_first");
    expect(fromNested.uiCraftFindings).toEqual(["[mobile/playing] 控件使用了 Emoji 图标 (btn-strike)"]);

    const conflict = summarizeRevisionEvidence({
      ...nestedEv,
      uiCraft: { ...failingUiCraft, verdict: "pass" },
    });
    expect(conflict).toEqual({
      label: "玩法通过 · 游戏界面未核验",
      qualityGaps: ["界面工艺检查报告不一致"],
      uiCraftStatus: "missing",
    });

    // Top-level uiCraft produces identical summary and feeds buildPlaytestPolishPrompt
    const topEv = makeEvidence({
      qualityAssessment: {
        ...baseQuality,
        tier: "playable_needs_polish",
        score0to10: 7,
        checks: [{ id: "audio_responsiveness", name: "Audio", required: true, passed: false, score: 0, detail: "No cue" }],
      },
      uiCraft: failingUiCraft,
    });
    const fromTop = summarizeRevisionEvidence(topEv);
    expect(fromTop.label).toBe("玩法通过 · 还需打磨");
    expect(fromTop.qualityGaps).toEqual(["交互音效", "控件使用了 Emoji 图标"]);
    const prompt = buildPlaytestPolishPrompt(topEv, [{ name: "desktop-action.png", dataUrl: "data:image/png;base64,AA==" }]);
    expect(prompt).toContain("自动试玩未确认：交互音效、控件使用了 Emoji 图标");
    expect(prompt).toContain("界面工艺检查发现：[mobile/playing] 控件使用了 Emoji 图标 (btn-strike)");

    // Missing fighting-ui-v1 evidence reports 游戏界面未核验
    const missingSummary = summarizeRevisionEvidence(
      makeEvidence({
        qualityAssessment: baseQuality,
        uiCraft: {
          policyVersion: "ui-craft-v1",
          profile: "fighting-ui-v1",
          status: "missing",
          verdict: "fix_first",
          artifactDigestHex: digest,
          noticeZh: "游戏界面未核验",
          viewports: [],
          findings: [],
        },
      }),
    );
    expect(missingSummary.label).toBe("玩法通过 · 游戏界面未核验");
    expect(missingSummary.qualityGaps).toEqual(["游戏界面未核验"]);
    expect(missingSummary.uiCraftStatus).toBe("missing");

    // Wrong-artifact uiCraft digest is ignored just like wrong-artifact qualityAssessment
    expect(
      summarizeRevisionEvidence(
        makeEvidence({
          qualityAssessment: baseQuality,
          uiCraft: { ...failingUiCraft, artifactDigestHex: "0".repeat(64) },
        }),
      ),
    ).toEqual({
      label: "玩法与自动质量检查通过",
      qualityGaps: [],
    });
  });

  it("reports missing evidence when a fighting UI Craft pass lacks required frame tuples", () => {
    const summary = summarizeRevisionEvidence(makeEvidence({
      qualityAssessment: baseQuality,
      environments: [{
        browserName: "chromium",
        browserVersion: "136.0.0.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "desktop",
        viewportWidth: 1280,
        viewportHeight: 720,
      }],
      uiCraft: {
        policyVersion: "ui-craft-v1",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "pass",
        artifactDigestHex: digest,
        viewports: [],
        findings: [],
      },
    }));
    expect(summary).toEqual({
      label: "玩法通过 · 游戏界面未核验",
      qualityGaps: ["游戏界面未核验"],
      uiCraftStatus: "missing",
    });
  });

  it("surfaces ui-craft-v2 redline labels (timer, portrait height, hint overlap) and flags missing v2 measurements while staying backward-compatible with ui-craft-v1", () => {
    const v2FindingsEv = makeEvidence({
      qualityAssessment: baseQuality,
      uiCraft: {
        policyVersion: "ui-craft-v2",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "fix_first",
        artifactDigestHex: digest,
        noticeZh: "游戏界面待调整",
        viewports: [
          {
            viewportId: "desktop",
            phase: "playing",
            status: "measured",
            findings: [
              {
                code: "ROUND_TIMER_OFF_CENTER",
                severity: "blocking",
                confidence: "confirmed",
                viewportId: "desktop",
                phase: "playing",
                target: "round-timer",
                message: "Timer center drifts 128px from content center",
              },
            ],
          },
          {
            viewportId: "mobile",
            phase: "playing",
            status: "measured",
            findings: [
              {
                code: "PORTRAIT_FIGHTER_TOO_SMALL",
                severity: "blocking",
                confidence: "confirmed",
                viewportId: "mobile",
                phase: "playing",
                target: "hero",
                message: "Visible fighter height 14% < 20%",
              },
              {
                code: "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
                severity: "blocking",
                confidence: "confirmed",
                viewportId: "mobile",
                phase: "playing",
                target: "hero",
                message: "Hint overlaps active fighter focus",
              },
            ],
          },
        ],
        findings: [],
      },
    });
    const summary = summarizeRevisionEvidence(v2FindingsEv);
    expect(summary.label).toBe("玩法通过 · 游戏界面待调整");
    expect(summary.qualityGaps).toEqual([
      "桌面端回合计时器未居中",
      "竖屏角色可视高度过小",
      "首操作提示遮挡角色焦点",
    ]);
    expect(summary.uiCraftStatus).toBe("fix_first");

    // v2 report claiming pass without required v2 measurements -> 游戏界面未核验
    const sha = "c".repeat(64);
    const v2PassWithoutMeasurements = makeEvidence({
      qualityAssessment: baseQuality,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      uiCraft: {
        policyVersion: "ui-craft-v2",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "pass",
        artifactDigestHex: digest,
        viewports: [
          {
            viewportId: "desktop",
            phase: "menu",
            status: "measured",
            findings: [],
            frames: [
              { role: "title", path: "frames/d-t.png", sha256Hex: sha, tick: 1, seed: 1, sceneId: "arena" },
              { role: "title-world", path: "frames/d-tw.png", sha256Hex: sha, tick: 1, seed: 1, sceneId: "arena" },
            ],
          },
          {
            viewportId: "desktop",
            phase: "playing",
            status: "measured",
            findings: [],
            frames: [
              { role: "before-hit", path: "frames/d-b.png", sha256Hex: sha, tick: 10, seed: 1, sceneId: "arena" },
              { role: "hold", path: "frames/d-h.png", sha256Hex: sha, tick: 15, seed: 1, sceneId: "arena" },
              { role: "settled", path: "frames/d-s.png", sha256Hex: sha, tick: 30, seed: 1, sceneId: "arena" },
            ],
          },
        ],
        findings: [],
      },
    });
    expect(summarizeRevisionEvidence(v2PassWithoutMeasurements)).toEqual({
      label: "玩法通过 · 游戏界面未核验",
      qualityGaps: ["游戏界面未核验"],
      uiCraftStatus: "missing",
    });

    // Historical ui-craft-v1 complete pass remains readable as passing in workbench history
    const legacyV1Pass = makeEvidence({
      qualityAssessment: baseQuality,
      environments: v2PassWithoutMeasurements.environments,
      uiCraft: {
        ...v2PassWithoutMeasurements.uiCraft!,
        policyVersion: "ui-craft-v1",
      },
    });
    expect(summarizeRevisionEvidence(legacyV1Pass)).toEqual({
      label: "玩法与自动质量检查通过",
      qualityGaps: [],
      uiCraftStatus: "pass",
    });
  });
});
