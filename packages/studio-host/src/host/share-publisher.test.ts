import { describe, expect, it } from "vitest";
import {
  buildShareLinkSummary,
  buildShareOptionsSummary,
  evaluateRevisionShareReadiness,
  normalizeDeployedUrl,
} from "./share-publisher.js";

describe("share-publisher", () => {
  it("evaluates full gameplay_verified vs fast-track boot_smoke_only vs failed revisions", () => {
    const full = evaluateRevisionShareReadiness({
      revision: 3,
      verificationLevel: "gameplay_verified",
      promotable: true,
      verificationTrack: "full_gate",
    });
    expect(full).toMatchObject({
      readyForInstantShare: true,
      recommendsFullShipCheck: false,
      verificationStatus: "gameplay_verified",
    });

    const fastSmoke = evaluateRevisionShareReadiness({
      revision: 4,
      verificationLevel: "boot_smoke_only",
      promotable: true,
      verificationTrack: "fast_tweak",
      needsFullShipCheck: true,
    });
    expect(fastSmoke).toMatchObject({
      readyForInstantShare: true,
      recommendsFullShipCheck: true,
      verificationStatus: "boot_smoke_only",
    });
    expect(fastSmoke.reasonZh).toContain("完整");

    const failed = evaluateRevisionShareReadiness({
      revision: 5,
      verificationLevel: "failed",
      promotable: false,
    });
    expect(failed).toMatchObject({
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "failed",
    });

    const draft = evaluateRevisionShareReadiness({
      revision: 0,
      isDraftOrSample: true,
      verificationLevel: "gameplay_verified",
    });
    expect(draft).toMatchObject({
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "unverified",
    });
  });

  it("normalizes deployed URLs, strips credentials, and builds share text + QR metadata", () => {
    expect(normalizeDeployedUrl("  https://user:secret@MyGame.Pages.Dev/  ")).toBe(
      "https://mygame.pages.dev",
    );
    expect(normalizeDeployedUrl("https://example.com/games/drift/?seed=42")).toBe(
      "https://example.com/games/drift/?seed=42",
    );
    expect(() => normalizeDeployedUrl("javascript:alert(1)")).toThrow(/Unsupported share URL protocol/);

    const summary = buildShareLinkSummary({
      provider: "cloudflare-pages",
      liveUrl: "https://drift-demo.pages.dev/",
      projectTitle: "山谷漂移",
      revision: 7,
      verifiedLive: true,
      deploymentId: "dep-123",
    });
    expect(summary.normalizedUrl).toBe("https://drift-demo.pages.dev");
    expect(summary.shareTextZh).toContain("《山谷漂移》（v7）");
    expect(summary.shareTextZh).toContain("https://drift-demo.pages.dev");
    expect(summary.qrPayload.url).toBe("https://drift-demo.pages.dev");
    expect(summary.qrPayload.svg).toContain("<svg");
  });

  it("surfaces Share-First options ahead of advanced exports with configured deploy providers", () => {
    const summary = buildShareOptionsSummary({
      projectTitle: "像素迷宫",
      revision: 2,
      verificationLevel: "boot_smoke_only",
      promotable: true,
      configuredDeployProviders: ["deploy:github-pages", "s3-r2"],
      latestReceipt: {
        provider: "github-pages",
        liveUrl: "https://creator.github.io/pixel-maze/",
        verifiedLive: true,
        publishedAt: "2026-12-04T08:00:00.000Z",
        deploymentId: "gh-42",
      },
      activeLanPreview: {
        url: "http://192.168.1.25:41234/s/abc123/",
        qrSvg: "<svg></svg>",
        revision: 2,
        expiresAt: "2026-12-04T08:25:00.000Z",
      },
      includeQrSvg: false,
    });

    expect(summary.readiness.recommendsFullShipCheck).toBe(true);
    expect(summary.hasCloudHostingConfigured).toBe(true);
    expect(summary.recommendedCloudProvider).toBe("github-pages");
    expect(summary.configuredCloudProviders).toEqual(["github-pages", "s3-r2"]);
    expect(summary.primaryOptions.map((o) => o.id)).toEqual([
      "cloud-link",
      "lan-qr",
      "single-html",
    ]);
    expect(summary.primaryOptions[0]?.ready).toBe(true);
    expect(summary.latestPublishedLink?.normalizedUrl).toBe("https://creator.github.io/pixel-maze/");
    expect(summary.lanShareLink?.normalizedUrl).toBe("http://192.168.1.25:41234/s/abc123/");
    expect(summary.deployProviders.map((p) => p.id)).toEqual([
      "cloudflare-pages",
      "github-pages",
      "s3-r2",
      "byo-zip",
    ]);
    expect(summary.latestPublishedLink?.verifiedLive).toBe(true);
    expect(summary.latestPublishedLink?.verified).toBe(true);
    expect(summary.latestPublishedLink?.publishedAt).toBe("2026-12-04T08:00:00.000Z");
  });

  it("never falls back to an earlier smoke pass after a failed ship verification and never fabricates receipt verification", () => {
    const failedLatestFlag = evaluateRevisionShareReadiness({
      revision: 4,
      verificationLevel: "boot_smoke_only",
      promotable: true,
      verificationTrack: "fast_tweak",
      needsFullShipCheck: true,
      latestShipVerificationFailed: true,
    });
    expect(failedLatestFlag).toMatchObject({
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "failed",
      status: "failed",
    });

    const failedLatestEvidence = evaluateRevisionShareReadiness({
      revision: 4,
      verificationLevel: "boot_smoke_only",
      promotable: true,
      latestShipVerification: {
        promotable: false,
        verificationLevel: "failed",
        verificationTrack: "full_gate",
      },
    });
    expect(failedLatestEvidence).toMatchObject({
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "failed",
      status: "failed",
    });

    const failedFullTrack = evaluateRevisionShareReadiness({
      revision: 4,
      verificationLevel: "boot_smoke_only",
      promotable: true,
      verificationTrack: "full_gate",
      needsFullShipCheck: true,
    });
    expect(failedFullTrack).toMatchObject({
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "failed",
      status: "failed",
    });

    // Receipt lacking persisted publishedAt / deploymentId is downgraded to unverified
    const unverifiedSummary = buildShareOptionsSummary({
      projectTitle: "像素迷宫",
      revision: 4,
      verificationLevel: "gameplay_verified",
      promotable: true,
      latestReceipt: {
        provider: "cloudflare-pages",
        liveUrl: "https://unverified.pages.dev/",
        verifiedLive: true,
      },
      includeQrSvg: false,
    });
    expect(unverifiedSummary.latestPublishedLink).toMatchObject({
      normalizedUrl: "https://unverified.pages.dev",
      verifiedLive: false,
      verified: false,
    });
    expect(unverifiedSummary.latestPublishedLink?.publishedAt).toBeUndefined();
    expect(unverifiedSummary.latestPublishedLink?.deploymentId).toBeUndefined();
  });
});
