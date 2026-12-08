import { describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  collectUiCraftFindings,
  evaluatePromotionGate,
  hasCompleteFightingUiCraftFrames,
  resolveCanonicalUiCraftReport,
  type PlaytestEvidence,
  type PlaytestProfile,
  type UiCraftFinding,
  type UiCraftReport,
  type ViewportId,
} from "./index.js";

const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);
const HEX_DIGITS = "0123456789abcdef";
const HASH = (indexOrChar: number | string) => {
  const ch = typeof indexOrChar === "number" ? HEX_DIGITS[indexOrChar % HEX_DIGITS.length]! : indexOrChar;
  return ch.repeat(64);
};

function makeFightingProfile(viewports: readonly ViewportId[] = ["desktop", "mobile", "mobile-landscape"]): PlaytestProfile {
  return {
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    uiCraftProfile: "fighting-ui-v1",
    viewports: viewports.map((id) =>
      id === "desktop"
        ? { id, width: 1280, height: 720, isMobile: false, hasTouch: false }
        : id === "mobile"
          ? { id, width: 390, height: 844, isMobile: true, hasTouch: true }
          : { id, width: 844, height: 390, isMobile: true, hasTouch: true },
    ),
    bootTimeoutMs: 10_000,
    requiresWebGL: true,
    requiresPressMakeHook: true,
    mandatoryAssertions: ["boot_no_errors"],
    defaultSeed: 42,
    defaultSceneId: "arena",
  };
}

function makeCompleteUiCraftReport(
  viewports: readonly ViewportId[],
  overrides?: {
    artifactDigestHex?: string | undefined;
    verdict?: UiCraftReport["verdict"];
    status?: UiCraftReport["status"];
    topFindings?: UiCraftFinding[];
    viewportFindings?: Partial<Record<ViewportId, UiCraftFinding[]>>;
    omitRole?: { viewportId: ViewportId; role: "title" | "title-world" | "before-hit" | "hold" | "settled" };
  },
): UiCraftReport {
  const reports = viewports.flatMap((viewportId, idx) => {
    const base = idx * 5;
    const menuFrames = [
      { role: "title" as const, path: `evidence/frames/ui-craft-${viewportId}-title.png`, sha256Hex: HASH(base), tick: 4, seed: 42, sceneId: "arena" },
      { role: "title-world" as const, path: `evidence/frames/ui-craft-${viewportId}-title-world.png`, sha256Hex: HASH(base + 1), tick: 4, seed: 42, sceneId: "arena" },
    ].filter((f) => !(overrides?.omitRole?.viewportId === viewportId && overrides.omitRole.role === f.role));
    const playingFrames = [
      { role: "before-hit" as const, path: `evidence/frames/ui-craft-${viewportId}-before-hit.png`, sha256Hex: HASH(base + 2), tick: 20, seed: 42, sceneId: "arena" },
      { role: "hold" as const, path: `evidence/frames/ui-craft-${viewportId}-hold.png`, sha256Hex: HASH(base + 3), tick: 28, seed: 42, sceneId: "arena" },
      { role: "settled" as const, path: `evidence/frames/ui-craft-${viewportId}-settled.png`, sha256Hex: HASH(base + 4), tick: 45, seed: 42, sceneId: "arena" },
    ].filter((f) => !(overrides?.omitRole?.viewportId === viewportId && overrides.omitRole.role === f.role));

    return [
      {
        viewportId,
        phase: "menu",
        status: "measured" as const,
        findings: [],
        frames: menuFrames,
      },
      {
        viewportId,
        phase: "playing",
        status: "measured" as const,
        findings: overrides?.viewportFindings?.[viewportId] ?? [],
        frames: playingFrames,
      },
    ];
  });

  const digestField =
    overrides && "artifactDigestHex" in overrides
      ? overrides.artifactDigestHex !== undefined
        ? { artifactDigestHex: overrides.artifactDigestHex }
        : {}
      : { artifactDigestHex: DIGEST };

  return {
    policyVersion: "ui-craft-v1",
    profile: "fighting-ui-v1",
    status: overrides?.status ?? "measured",
    verdict: overrides?.verdict ?? "pass",
    ...digestField,
    viewports: reports,
    findings: overrides?.topFindings ?? [],
  };
}

function makeBaseEvidence(profile: PlaytestProfile, extra?: Partial<PlaytestEvidence>): PlaytestEvidence {
  return PlaytestEvidenceSchema.parse({
    evidenceId: "ev-proto-1",
    artifactDigestHex: DIGEST,
    testSuiteVersion: "2.0.0",
    seed: 42,
    startSceneId: "arena",
    gameplayMode: "action",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: profile.viewports.map((vp) => ({
      browserName: "chromium",
      browserVersion: "136.0.0.0",
      gpuBackend: "angle-metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })),
    assertions: profile.viewports.map((vp) => ({
      id: "boot_no_errors",
      viewportId: vp.id,
      name: "boot_no_errors",
      mandatory: true,
      passed: true,
      screenshotPath: `evidence/${vp.id}-frame.png`,
    })),
    contactSheetPaths: profile.viewports.map((vp) => `evidence/${vp.id}-frame.png`),
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 120,
    createdAt: "2026-12-09T00:00:00.000Z",
    ...extra,
  });
}

describe("protocol playtest uiCraft canonical helpers & promotion gate", () => {
  it("resolves canonical uiCraft from visualAssessment.uiCraft or top-level uiCraft with digest protection and backward compatibility", () => {
    const report = makeCompleteUiCraftReport(["desktop"]);
    const legacyNoDigest = makeCompleteUiCraftReport(["desktop"], { artifactDigestHex: undefined });
    const wrongDigest = makeCompleteUiCraftReport(["desktop"], { artifactDigestHex: OTHER_DIGEST });

    // Top-level only
    expect(resolveCanonicalUiCraftReport({ artifactDigestHex: DIGEST, uiCraft: report })).toEqual(report);

    // Nested visualAssessment.uiCraft only (legacy shape)
    expect(
      resolveCanonicalUiCraftReport({
        artifactDigestHex: DIGEST,
        visualAssessment: { artifactDigestHex: DIGEST, uiCraft: report },
      }),
    ).toEqual(report);

    // Backward-compatible legacy report omitting artifactDigestHex is accepted unless requireExplicitDigest=true
    expect(resolveCanonicalUiCraftReport({ artifactDigestHex: DIGEST, uiCraft: legacyNoDigest })).toEqual(legacyNoDigest);
    expect(
      resolveCanonicalUiCraftReport(
        { artifactDigestHex: DIGEST, uiCraft: legacyNoDigest },
        { requireExplicitDigest: true },
      ),
    ).toBeUndefined();

    // Wrong-artifact digest is rejected; falls back to valid top-level if only visualAssessment is mismatched
    expect(resolveCanonicalUiCraftReport({ artifactDigestHex: DIGEST, uiCraft: wrongDigest })).toBeUndefined();
    expect(
      resolveCanonicalUiCraftReport({
        artifactDigestHex: DIGEST,
        visualAssessment: { artifactDigestHex: OTHER_DIGEST, uiCraft: report },
        uiCraft: report,
      }),
    ).toEqual(report);
  });

  it("reads historical JSON and compares report copies using their persisted fields", () => {
    const legacy = makeCompleteUiCraftReport(["desktop"], { artifactDigestHex: undefined });
    const artifactDigestHex = DIGEST;
    const nested = { ...legacy, noticeZh: undefined };
    expect(resolveCanonicalUiCraftReport({
      artifactDigestHex,
      uiCraft: legacy,
      visualAssessment: { artifactDigestHex, uiCraft: nested },
    })).toBe(nested);

    const historical = makeBaseEvidence(makeFightingProfile(["desktop"]), { uiCraft: legacy });
    const parsed = PlaytestEvidenceSchema.parse(JSON.parse(JSON.stringify(historical)));
    expect(parsed.uiLayoutAudit).toBeUndefined();
    expect(resolveCanonicalUiCraftReport(parsed)).toEqual(legacy);

    expect(resolveCanonicalUiCraftReport({
      artifactDigestHex,
      uiCraft: legacy,
      visualAssessment: { artifactDigestHex, uiCraft: { ...legacy, verdict: "fix_first" } },
    })).toBeNull();
  });

  it("requires distinct frame paths for each required fighting UI Craft role", () => {
    const report = makeCompleteUiCraftReport(["desktop"]);
    const [title, world] = report.viewports[0]!.frames!;
    world!.path = title!.path;
    expect(hasCompleteFightingUiCraftFrames(report, ["desktop"], { seed: 42, startSceneId: "arena" })).toBe(false);
  });

  it("deduplicates findings across top-level and per-viewport uiCraft reports", () => {
    const sharedFinding: UiCraftFinding = {
      code: "GAME_CONTROL_EMOJI",
      severity: "blocking",
      confidence: "confirmed",
      viewportId: "mobile",
      phase: "playing",
      target: "btn-punch",
      message: "Emoji glyph detected on punch button",
      screenshotRef: "evidence/frames/ui-craft-mobile-hold.png",
      screenshotSha256Hex: HASH("c"),
    };
    const viewportOnlyFinding: UiCraftFinding = {
      code: "TITLE_FIGHTER_OCCLUSION",
      severity: "blocking",
      confidence: "confirmed",
      viewportId: "desktop",
      phase: "menu",
      target: "title-overlay",
      message: "Opaque title banner occludes fighter silhouette",
    };
    const report = makeCompleteUiCraftReport(["desktop", "mobile"], {
      verdict: "fix_first",
      topFindings: [sharedFinding],
      viewportFindings: {
        mobile: [sharedFinding],
        desktop: [viewportOnlyFinding],
      },
    });
    const collected = collectUiCraftFindings(report);
    expect(collected).toHaveLength(2);
    expect(collected.map((f) => f.code)).toEqual(["GAME_CONTROL_EMOJI", "TITLE_FIGHTER_OCCLUSION"]);
  });

  it("validates 3-viewport fighting-ui-v1 completeness, rejects missing frames, viewport-only blocking findings, and split-brain conflicts", () => {
    const profile = makeFightingProfile(["desktop", "mobile", "mobile-landscape"]);
    const expected = {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "arena",
    };

    const passingReport = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"]);
    expect(
      hasCompleteFightingUiCraftFrames(passingReport, ["desktop", "mobile", "mobile-landscape"], {
        seed: 42,
        startSceneId: "arena",
      }),
    ).toBe(true);

    const passingEv = makeBaseEvidence(profile, {
      uiCraft: passingReport,
      uiLayoutAudit: [
        {
          viewportId: "desktop",
          phase: "playing",
          screenshotRef: "evidence/frames/quality-desktop-action.png",
          dimensions: {
            geometryAndClipping: "passed",
            hitOcclusion: "passed",
            touchErgonomics: "passed",
            safeArea: "passed",
            canvasCredibility: "passed",
            contractDeclaration: "passed",
          },
        },
      ],
    });
    expect(evaluatePromotionGate(passingEv, profile, expected)).toEqual({ promotable: true, reasons: [] });

    // Missing mobile-landscape settled frame -> rejected
    const missingSettled = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      omitRole: { viewportId: "mobile-landscape", role: "settled" },
    });
    expect(
      hasCompleteFightingUiCraftFrames(missingSettled, ["desktop", "mobile", "mobile-landscape"], {
        seed: 42,
        startSceneId: "arena",
      }),
    ).toBe(false);
    const missingGate = evaluatePromotionGate(makeBaseEvidence(profile, { uiCraft: missingSettled }), profile, expected);
    expect(missingGate.promotable).toBe(false);
    expect(missingGate.reasons.some((r) => r.includes("游戏界面未核验"))).toBe(true);

    // Blocking finding placed ONLY inside viewports[].findings still fails gate with finding code
    const vpOnlyFindingReport = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      verdict: "pass",
      viewportFindings: {
        "mobile-landscape": [
          {
            code: "FIGHTER_HUD_RESPONSE_MISSING",
            severity: "blocking",
            confidence: "confirmed",
            viewportId: "mobile-landscape",
            phase: "playing",
            target: "p2-hp-bar",
            message: "No delayed damage trail detected on defender HP bar",
          },
        ],
      },
    });
    const vpFindingGate = evaluatePromotionGate(
      makeBaseEvidence(profile, { uiCraft: vpOnlyFindingReport }),
      profile,
      expected,
    );
    expect(vpFindingGate.promotable).toBe(false);
    expect(vpFindingGate.reasons.some((r) => r.includes("FIGHTER_HUD_RESPONSE_MISSING"))).toBe(true);

    // Conflicting top-level uiCraft vs visualAssessment.uiCraft -> rejected
    const conflictingEv = makeBaseEvidence(profile, {
      uiCraft: passingReport,
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: DIGEST,
        rubricVersion: "visual-craft-v1",
        score0to100: 90,
        threshold0to100: 75,
        verdict: "ship",
        subscores: {
          heroSilhouette: 90,
          worldComposition: 90,
          lightingMaterials: 90,
          artCohesion: 90,
          motionEffects: 90,
          gameplayReadability: 90,
        },
        blockingIssues: [],
        uiCraft: makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
          verdict: "fix_first",
        }),
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    });
    const conflictGate = evaluatePromotionGate(conflictingEv, profile, expected);
    expect(conflictGate.promotable).toBe(false);
    expect(conflictGate.reasons.some((r) => r.includes("conflicting top-level uiCraft"))).toBe(true);
  });
});
