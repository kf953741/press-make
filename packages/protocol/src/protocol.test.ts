import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AcpDiscoveryStatusSchema,
  AiSettingsSchema,
  ArtifactManifestSchema,
  AssetPlanItemSchema,
  CANONICAL_TEMPLATE_CATALOG,
  AssetCandidateSchema,
  AttemptRecordSchema,
  BuiltArtifactSchema,
  ChatHistoryItemSchema,
  DesignConstraintsSchema,
  DirectorSpecSchema,
  GameConfigSchema,
  GenreAnchorSchema,
  InterruptedTurnSummarySchema,
  MediaReferenceImageSchema,
  PlaytestEvidenceSchema,
  ProgressionArcSchema,
  ResolvedVerificationTrackSchema,
  RevisionCodeDiffSchema,
  RevisionRecordSchema,
  RuntimeEventSchema,
  SessionSnapshotSchema,
  TurnCommandSchema,
  TurnVerificationTrackSchema,
  assertSafeRelativePosixPath,
  base32DigestToHex,
  buildPlayOriginUrl,
  canonicalJson,
  classifyAiRequestError,
  decodeBase32Sha256,
  evaluatePromotionGate,
  formatDirectorSpecPromptBlock,
  formatPlaytestFailureDiagnosisZh,
  hexToBase32Digest,
  isValidBase32Digest,
  normalizeDirectorSpecExtensions,
  resolveArchetypeSkills,
  resolveEffectiveTurnEffort,
  resolveFastSmokeViewport,
  scrubCredentialPatterns,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "./index.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import {
  normalizeAndHashManifest,
  sha256Base32,
  sha256Hex,
  verifyBuiltArtifactIdentity,
  verifyBuiltArtifactOnDisk,
} from "./node-hash.js";

describe("@pressmake/protocol — browser-safe entry & RFC 4648/1035/8785 invariants", () => {
  it("keeps main entry completely free of node:* imports for browser bundling", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const file of [
      "index.ts",
      "codec.ts",
      "artifact.ts",
      "creative.ts",
      "engine.ts",
      "playtest.ts",
      "turn.ts",
      "agent.ts",
      "media.ts",
    ]) {
      const src = await readFile(path.join(dir, file), "utf8");
      expect(src).not.toMatch(/from\s+["']node:/);
    }

    // Cross-platform Windows segment safety: reject DOS reserved names & trailing dots!
    expect(() => assertSafeRelativePosixPath("NUL.txt")).toThrow(/reserved device name/i);
    expect(() => assertSafeRelativePosixPath("assets/CON")).toThrow(/reserved device name/i);
    expect(() => assertSafeRelativePosixPath("src/COM1.ts")).toThrow(/reserved device name/i);
    expect(() => assertSafeRelativePosixPath("foo.")).toThrow(/Trailing dot/i);
    expect(() => assertSafeRelativePosixPath(".PressMake./ledger.sqlite")).toThrow(/Trailing dot/i);
  });

  it("encodes SHA-256 as exact 52-char RFC 1035 DNS-safe lowercase Base32 and rejects non-canonical pad bits", () => {
    const hex = sha256Hex("press-make-immutable-artifact");
    const label = hexToBase32Digest(hex);

    expect(label).toHaveLength(52);
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label).toMatch(/^[a-z2-7]{52}$/);
    expect(label).toBe(sha256Base32("press-make-immutable-artifact"));
    expect(isValidBase32Digest(label)).toBe(true);
    expect(base32DigestToHex(label)).toBe(hex);

    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const lastIdx = alphabet.indexOf(label[51]!);
    const corrupted = label.slice(0, 51) + alphabet[lastIdx ^ 1]!;
    expect(isValidBase32Digest(corrupted)).toBe(false);
    expect(() => decodeBase32Sha256(corrupted)).toThrow(/Non-canonical/);
  });

  it("enforces full DNS hostname length <= 253 bytes", () => {
    const label = sha256Base32("sunlit-cove");
    expect(buildPlayOriginUrl("pmplay.gg", label)).toBe(`https://${label}.pmplay.gg`);
    const overlongDomain = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.gg`;
    expect(() => buildPlayOriginUrl(overlongDomain, label)).toThrow(/exceeds 253/);
  });

  it("blocks literal traversal, percent-encoded traversal (%2e%2e), query/hash, and route collisions", () => {
    expect(assertSafeRelativePosixPath("index.html")).toBe("index.html");
    expect(assertSafeRelativePosixPath("assets/sprites/boat.webp")).toBe("assets/sprites/boat.webp");
    expect(() => assertSafeRelativePosixPath("/index.html")).toThrow();
    expect(() => assertSafeRelativePosixPath("../secret.txt")).toThrow();
    expect(() => assertSafeRelativePosixPath("assets/%2e%2e/index.html")).toThrow();
    expect(() => assertSafeRelativePosixPath("assets/a?x=1")).toThrow();
    expect(() => assertSafeRelativePosixPath("assets/a#frag")).toThrow();
    expect(() => assertSafeRelativePosixPath("assets\\boat.png")).toThrow();
  });

  it("canonicalJson strictly accepts pure JSON only, normalizes -0 to 0, rejects undefined/Date/Map/sparse/lone surrogates", () => {
    expect(canonicalJson({ b: -0, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":0}');
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined/);
    expect(() => canonicalJson({ bad: Number.NaN })).toThrow();
    expect(() => canonicalJson(new Date())).toThrow(/non-plain/);
    expect(() => canonicalJson(new Map())).toThrow(/non-plain/);
    const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
    expect(() => canonicalJson(sparse)).toThrow(/sparse array/);
    expect(() => canonicalJson("\uD800")).toThrow(/surrogate/);
  });
});

describe("@pressmake/protocol — manifest & identity integrity (P0-3 / P0-4)", () => {
  it("hashes identically regardless of files[] order and rejects duplicate paths or case-colliding routes", () => {
    const fileA = {
      path: "assets/main.js",
      bytes: 120,
      sha256Hex: sha256Hex("console.log('a')"),
      contentType: "text/javascript; charset=utf-8",
    };
    const fileB = {
      path: "index.html",
      bytes: 42,
      sha256Hex: sha256Hex("<!doctype html>"),
      contentType: "text/html; charset=utf-8",
    };

    const h1 = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: [fileB, fileA],
      totalBytes: 162,
    });
    const h2 = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: [fileA, fileB],
      totalBytes: 162,
    });
    expect(h1.artifactDigestHex).toBe(h2.artifactDigestHex);

    // Duplicate path rejected
    expect(() =>
      ArtifactManifestSchema.parse({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [fileB, fileB],
        totalBytes: 84,
      }),
    ).toThrow(/Duplicate file path/);

    // Case-insensitive route collision rejected
    expect(() =>
      ArtifactManifestSchema.parse({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [fileB, { ...fileA, path: "Index.html" }],
        totalBytes: 162,
      }),
    ).toThrow(/route collision/);

    // Mismatched hex <-> label in BuiltArtifact and RevisionRecord rejected
    const wrongLabel = sha256Base32("other-artifact");
    expect(() =>
      BuiltArtifactSchema.parse({
        manifest: h1.canonicalManifest,
        artifactDigestHex: h1.artifactDigestHex,
        artifactDigestLabel: wrongLabel,
        outDir: "/tmp/out",
        durationMs: 10,
        warnings: [],
      }),
    ).toThrow(/does not match artifactDigestHex/);

    expect(() =>
      RevisionRecordSchema.parse({
        revision: 1,
        projectId: "p1",
        parentRevision: null,
        commandId: "c1",
        sourceRev: sha256Hex("src"),
        artifactDigestHex: h1.artifactDigestHex,
        artifactDigestLabel: wrongLabel,
        evidenceId: "ev-1",
        piActiveLeafId: null,
        summary: "v1",
        createdAt: "2026-11-28T02:30:00.000Z",
      }),
    ).toThrow(/does not match artifactDigestHex/);
    // Mismatched manifest vs (matching hex+label) rejected by verifyBuiltArtifactIdentity & verifyBuiltArtifactOnDisk
    const fakeHex = sha256Hex("unrelated-manifest");
    const fakeLabel = hexToBase32Digest(fakeHex);
    expect(() =>
      verifyBuiltArtifactIdentity({
        manifest: h1.canonicalManifest,
        artifactDigestHex: fakeHex,
        artifactDigestLabel: fakeLabel,
        outDir: "/tmp/out",
        durationMs: 10,
        warnings: [],
      }),
    ).toThrow(/digest mismatch vs manifest/);
  });

  it("verifyBuiltArtifactOnDisk validates exact file set, byte sizes, and hashes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pressmake-art-verify-"));
    try {
      const html = "<!doctype html><p>ok</p>";
      await writeFile(path.join(dir, "index.html"), html, "utf8");
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: Buffer.byteLength(html, "utf8"),
            sha256Hex: sha256Hex(html),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: Buffer.byteLength(html, "utf8"),
      });
      const artifact = {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir: dir,
        durationMs: 5,
        warnings: [],
      };
      await expect(verifyBuiltArtifactOnDisk(artifact)).resolves.toMatchObject({
        artifactDigestHex: hashed.artifactDigestHex,
      });

      // Extra un-manifested file must fail verification
      await writeFile(path.join(dir, "extra.js"), "alert(1)", "utf8");
      await expect(verifyBuiltArtifactOnDisk(artifact)).rejects.toThrow(/file count mismatch/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("@pressmake/protocol — Playtest gate anti-bypass (P0-1)", () => {
  const profile: PlaytestProfile = {
    engineId: "phaser-2d",
    viewports: [
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
      { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    ],
    bootTimeoutMs: 5000,
    requiresWebGL: false,
    requiresPressMakeHook: true,
    mandatoryAssertions: ["boot", "restart"],
    defaultSeed: 42,
    defaultSceneId: "cove-main",
  };

  const digest = sha256Hex("artifact-v1");

  const validEvidence: PlaytestEvidence = {
    evidenceId: "ev-ok",
    artifactDigestHex: digest,
    testSuiteVersion: "1.0.0",
    seed: 42,
    startSceneId: "cove-main",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: [
      {
        browserName: "chromium",
        browserVersion: "136.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "desktop",
        viewportWidth: 1280,
        viewportHeight: 720,
      },
      {
        browserName: "chromium",
        browserVersion: "136.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "mobile",
        viewportWidth: 390,
        viewportHeight: 844,
      },
    ],
    assertions: [
      { id: "boot", viewportId: "desktop", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/desktop.png" },
      { id: "restart", viewportId: "desktop", name: "Restart", mandatory: true, passed: true },
      { id: "boot", viewportId: "mobile", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/mobile.png" },
      { id: "restart", viewportId: "mobile", name: "Restart", mandatory: true, passed: true },
    ],
    contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 1200,
    createdAt: "2026-11-28T02:31:00.000Z",
  };

  it("approves valid multi-viewport evidence and rejects contradictory or missing-mobile evidence", () => {
    expect(
      evaluatePromotionGate(validEvidence, profile, {
        artifactDigestHex: digest,
        testSuiteVersion: "1.0.0",
        seed: 42,
        startSceneId: "cove-main",
      }),
    ).toEqual({ promotable: true, reasons: [] });

    // Schema rejects promotable=true with empty assertions
    expect(() =>
      PlaytestEvidenceSchema.parse({ ...validEvidence, assertions: [] }),
    ).toThrow(/empty assertions/);

    // Schema rejects promotable=true with failed mandatory assertion
    expect(() =>
      PlaytestEvidenceSchema.parse({
        ...validEvidence,
        assertions: [
          { id: "boot", viewportId: "desktop", name: "Boot", mandatory: true, passed: false },
        ],
      }),
    ).toThrow(/mandatory assertion failed/);

    // Schema rejects promotable=true with consoleErrors
    expect(() =>
      PlaytestEvidenceSchema.parse({ ...validEvidence, consoleErrors: ["ReferenceError"] }),
    ).toThrow(/consoleErrors/);

    // Schema rejects boot_smoke_only promotable=true without explicit authorization
    expect(() =>
      PlaytestEvidenceSchema.parse({
        ...validEvidence,
        hookDetected: false,
        verificationLevel: "boot_smoke_only",
        smokePromotionAuthorized: false,
        promotable: true,
      }),
    ).toThrow(/smokePromotionAuthorized/);

    // Gate rejects missing mobile viewport even if desktop passed!
    const desktopOnly: PlaytestEvidence = {
      ...validEvidence,
      environments: [validEvidence.environments[0]!],
      assertions: validEvidence.assertions.filter((a) => a.viewportId === "desktop"),
    };
    const decision = evaluatePromotionGate(desktopOnly, profile, {
      artifactDigestHex: digest,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "cove-main",
    });
    expect(decision.promotable).toBe(false);
    expect(decision.reasons.some((r) => r.includes("mobile"))).toBe(true);

    for (const paths of [[], ["", " "], ["frames/desktop.png", "frames/desktop.png"]]) {
      const incomplete = { ...validEvidence, contactSheetPaths: paths };
      expect(PlaytestEvidenceSchema.safeParse(incomplete).success).toBe(true);
      const noFrames = evaluatePromotionGate(incomplete, profile, {
        artifactDigestHex: digest,
        testSuiteVersion: "1.0.0",
        seed: 42,
        startSceneId: "cove-main",
      });
      expect(noFrames.promotable).toBe(false);
      expect(noFrames.reasons).toContain("Missing contact sheet frame for required viewport: mobile");
    }

    // Gate rejects mismatched viewport dimensions
    const wrongSize: PlaytestEvidence = {
      ...validEvidence,
      environments: [
        { ...validEvidence.environments[0]!, viewportWidth: 800 },
        validEvidence.environments[1]!,
      ],
    };
    const sizeDecision = evaluatePromotionGate(wrongSize, profile, {
      artifactDigestHex: digest,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "cove-main",
    });
    expect(sizeDecision.promotable).toBe(false);
    expect(sizeDecision.reasons.some((r) => r.includes("dimensions mismatch"))).toBe(true);

    // Gate rejects unapproved waivedConsoleErrors
    const badWaiver: PlaytestEvidence = {
      ...validEvidence,
      waivedConsoleErrors: ["Unhandled WebGL crash"],
    };
    const waiverDecision = evaluatePromotionGate(badWaiver, profile, {
      artifactDigestHex: digest,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "cove-main",
    });
    expect(waiverDecision.promotable).toBe(false);
    expect(waiverDecision.reasons.some((r) => r.includes("waiver not authorized"))).toBe(true);
  });

  it("enforces locked regressionProbes consistency and per-viewport regression_probes_replayed gate", () => {
    const probe1 = {
      action: "Jump onto ledge",
      expected: "Player lands on ledge",
      metric: { name: "onLedge", equals: true },
      desktop: [{ type: "key" as const, code: "Space", holdMs: 120 }],
      mobile: [{ type: "tap" as const, at: { target: "jump-btn" } }],
    };
    const probe2 = {
      action: "Open chest",
      expected: "Chest opens and awards coins",
      metric: { name: "chestOpened", equals: true },
      desktop: [{ type: "key" as const, code: "KeyE" }],
      mobile: [{ type: "tap" as const, at: { target: "interact-btn" } }],
    };
    const expected = {
      artifactDigestHex: digest,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "cove-main",
    };

    const profileWithProbes: PlaytestProfile = {
      ...profile,
      regressionProbes: [probe1, probe2],
    };

    // Empty regressionProbes keeps legacy evidence 100% promotable.
    expect(
      evaluatePromotionGate(validEvidence, { ...profile, regressionProbes: [] }, expected),
    ).toEqual({ promotable: true, reasons: [] });

    const validWithProbes: PlaytestEvidence = {
      ...validEvidence,
      regressionProbes: [probe1, probe2],
      assertions: [
        ...validEvidence.assertions,
        {
          id: "regression_probes_replayed",
          viewportId: "desktop",
          name: "Replay 2 locked regression probe(s)",
          mandatory: true,
          passed: true,
          message: "2/2 locked regression probes passed",
          screenshotPath: "frames/desktop.png",
        },
        {
          id: "regression_probes_replayed",
          viewportId: "mobile",
          name: "Replay 2 locked regression probe(s)",
          mandatory: true,
          passed: true,
          message: "2/2 locked regression probes passed",
          screenshotPath: "frames/mobile.png",
        },
      ],
    };
    expect(evaluatePromotionGate(validWithProbes, profileWithProbes, expected)).toEqual({
      promotable: true,
      reasons: [],
    });

    // Missing ev.regressionProbes blocks promotion.
    const missingEvidenceProbes: PlaytestEvidence = {
      ...validWithProbes,
    };
    delete missingEvidenceProbes.regressionProbes;
    const missingFieldGate = evaluatePromotionGate(missingEvidenceProbes, profileWithProbes, expected);
    expect(missingFieldGate.promotable).toBe(false);
    expect(missingFieldGate.reasons.some((r) => r.includes("regressionProbes"))).toBe(true);

    // Mutated or incomplete ev.regressionProbes blocks promotion.
    const mismatchGate = evaluatePromotionGate(
      { ...validWithProbes, regressionProbes: [probe1] },
      profileWithProbes,
      expected,
    );
    expect(mismatchGate.promotable).toBe(false);
    expect(mismatchGate.reasons.some((r) => r.includes("regressionProbes"))).toBe(true);

    // Missing regression_probes_replayed on mobile viewport blocks promotion.
    const missingMobileAssertion: PlaytestEvidence = {
      ...validWithProbes,
      assertions: validWithProbes.assertions.filter(
        (a) => !(a.id === "regression_probes_replayed" && a.viewportId === "mobile"),
      ),
    };
    const missingMobileGate = evaluatePromotionGate(missingMobileAssertion, profileWithProbes, expected);
    expect(missingMobileGate.promotable).toBe(false);
    expect(missingMobileGate.reasons).toContain(
      'Missing mandatory assertion "regression_probes_replayed" on viewport "mobile"',
    );

    // Also blocks when profile omits regressionProbes (e.g., DB policy profile) while ev.regressionProbes is present!
    const dbPolicyMissingMobileGate = evaluatePromotionGate(missingMobileAssertion, profile, expected);
    expect(dbPolicyMissingMobileGate.promotable).toBe(false);
    expect(dbPolicyMissingMobileGate.reasons).toContain(
      'Missing mandatory assertion "regression_probes_replayed" on viewport "mobile"',
    );

    // Failed regression_probes_replayed blocks promotion and generates Chinese diagnosis.
    const failedMobileProbe: PlaytestEvidence = {
      ...validWithProbes,
      promotable: false,
      verificationLevel: "failed",
      assertions: validWithProbes.assertions.map((a) =>
        a.id === "regression_probes_replayed" && a.viewportId === "mobile"
          ? {
              ...a,
              passed: false,
              message: '1/2 locked regression probes passed; failed: [#2 "Open chest"] chestOpened did not flip',
            }
          : a,
      ),
    };
    const failedGate = evaluatePromotionGate(failedMobileProbe, profileWithProbes, expected);
    expect(failedGate.promotable).toBe(false);
    expect(
      failedGate.reasons.some((r) => r.includes('Failed mandatory assertion "regression_probes_replayed" on viewport "mobile"')),
    ).toBe(true);

    const diagnosis = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: failedGate.reasons,
      evidence: failedMobileProbe,
    });
    expect(diagnosis.itemsZh.some((item) => item.includes("移动端锁定回归探针") && item.includes("Open chest"))).toBe(
      true,
    );

    const mismatchDiagnosis = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: mismatchGate.reasons,
    });
    expect(mismatchDiagnosis.itemsZh.some((item) => item.includes("锁定回归探针"))).toBe(true);
  });
});

describe("@pressmake/protocol — strict command payloads, Pi snapshot, config & media guards (P0-2/5/6 & P1)", () => {
  it("rejects missing command payloads, inverted timestamps, and self-rollback", () => {
    const base = {
      commandId: "cmd-1",
      projectId: "proj-1",
      workerEpoch: 1,
      expiresAt: "2026-11-28T03:00:00.000Z",
      createdAt: "2026-11-28T02:30:00.000Z",
    };

    expect(() =>
      TurnCommandSchema.parse({
        ...base,
        kind: "rollback",
        expectedRevision: 3,
        expectedCasVersion: 3,
      }),
    ).toThrow();

    expect(() =>
      TurnCommandSchema.parse({
        ...base,
        kind: "rollback",
        expectedRevision: 3,
        expectedCasVersion: 3,
        rollbackTargetRevision: 3,
      }),
    ).toThrow(/must differ/);

    expect(() =>
      TurnCommandSchema.parse({
        ...base,
        kind: "edit",
        expectedRevision: 1,
        expectedCasVersion: 1,
        prompt: "   ",
      }),
    ).toThrow();

    expect(() =>
      TurnCommandSchema.parse({
        ...base,
        kind: "create",
        expectedRevision: 0,
        expectedCasVersion: 0,
        prompt: "Build game",
        expiresAt: "2026-11-28T02:00:00.000Z",
      }),
    ).toThrow(/expiresAt/);

    // Strict command schemas reject unknown / cross-kind fields
    expect(() =>
      TurnCommandSchema.parse({
        ...base,
        kind: "rollback",
        expectedRevision: 3,
        expectedCasVersion: 3,
        rollbackTargetRevision: 1,
        prompt: "cross-kind extra field must fail",
      }),
    ).toThrow(/Unrecognized key/);

    // Attempt terminal invariants
    expect(() =>
      AttemptRecordSchema.parse({
        attemptId: "a1",
        commandId: "c1",
        requestFingerprint: sha256Hex("req"),
        projectId: "p1",
        baseRevision: 0,
        baseCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        status: "committed",
        startedAt: "2026-11-28T02:30:00.000Z",
      }),
    ).toThrow(/committedRevision/);
  });

  it("validates Pi snapshot native header, entries, parent chains, cycles, and compaction ancestry", () => {
    const validHeader = JSON.stringify({
      type: "session",
      version: 3,
      id: "s1",
      timestamp: "2026-11-28T02:30:00.000Z",
      cwd: "/work",
    });
    const ts = "2026-11-28T02:30:00.000Z";

    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: "{not-json",
        entriesJson: "[]",
        activeLeafId: null,
        savedAt: ts,
      }),
    ).toThrow(/headerJson/);

    // Reject missing native fields on message entry
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([{ id: "e1", parentId: null, timestamp: ts, type: "message" }]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/message\.role/);

    // Reject duplicate entry IDs
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: "hi" } },
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: "dup" } },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/duplicate entry id/);

    // Reject parent cycle
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: "e2", timestamp: ts, type: "message", message: { role: "user", content: "a" } },
          { id: "e2", parentId: "e1", timestamp: ts, type: "message", message: { role: "user", content: "b" } },
        ]),
        activeLeafId: "e2",
        savedAt: ts,
      }),
    ).toThrow(/cycle/);

    // Reject compaction pointing to sibling branch (not an ancestor!)
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "root", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: "r" } },
          { id: "sib", parentId: "root", timestamp: ts, type: "message", message: { role: "user", content: "s" } },
          { id: "c1", parentId: "root", timestamp: ts, type: "compaction", summary: "s", firstKeptEntryId: "sib", tokensBefore: 100 },
        ]),
        activeLeafId: "c1",
        savedAt: ts,
      }),
    ).toThrow(/not self or an ancestor/);

    // Reject assistant message with null content (P1-3)
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "assistant", content: null } },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/array content/);

    // Reject label referencing nonexistent targetId
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "label", targetId: "missing-id", label: "v1" },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/nonexistent targetId/);

    // Reject invalid user text block (missing text), null in toolResult, unknown assistant block, numeric label/context_edit,
    // AND accept Pi SDK native branch_summary with fromId="root" (P1-3)!
    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: [{ type: "text" }] } },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/content blocks/);

    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "assistant", content: [{ type: "bogus_block" }] } },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/unsupported content block type/);

    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "read_file", content: [null], isError: false } },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }),
    ).toThrow(/toolResult/);

    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: "hi" } },
          { id: "l1", parentId: "e1", timestamp: ts, type: "label", targetId: "e1", label: 123 },
        ]),
        activeLeafId: "l1",
        savedAt: ts,
      }),
    ).toThrow(/non-string label/);

    expect(() =>
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: "hi" } },
          { id: "ce1", parentId: "e1", timestamp: ts, type: "context_edit", targetId: "e1", replacement: { content: 42 } },
        ]),
        activeLeafId: "ce1",
        savedAt: ts,
      }),
    ).toThrow(/context_edit/);

    // Pi SDK native branch_summary with fromId="root" MUST be accepted!
    expect(
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "bs1", parentId: null, timestamp: ts, type: "branch_summary", fromId: "root", summary: "Abandoned root branch" },
        ]),
        activeLeafId: "bs1",
        savedAt: ts,
      }).activeLeafId,
    ).toBe("bs1");

    // Valid Pi snapshot passes
    expect(
      SessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        headerJson: validHeader,
        entriesJson: JSON.stringify([
          { id: "e1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: "hi" } },
        ]),
        activeLeafId: "e1",
        savedAt: ts,
      }).activeLeafId,
    ).toBe("e1");
  });

  it("enforces GameConfig cross-field validation, DesignConstraints uniqueness, and Media/Candidate guards", () => {
    const aliases = { movement: "feel", combat: "difficulty", weapon: "feel", camera: "presentation", audio: "presentation" };
    expect(GameConfigSchema.parse({
      schemaVersion: 1,
      specs: Object.keys(aliases).map(key => ({
        key, label: key, type: "boolean", defaultValue: false, category: key,
      })),
      values: Object.fromEntries(Object.keys(aliases).map(key => [key, false])),
    }).specs.map(spec => spec.category)).toEqual(Object.values(aliases));

    expect(() =>
      GameConfigSchema.parse({
        schemaVersion: 1,
        specs: [
          {
            key: "speed",
            label: "Speed",
            type: "number",
            min: 10,
            max: 20,
            step: 1,
            defaultValue: 15,
            category: "feel",
          },
        ],
        values: { speed: 99 },
      }),
    ).toThrow(/outside/);

    // Off-grid step value rejected
    expect(() =>
      GameConfigSchema.parse({
        schemaVersion: 1,
        specs: [
          {
            key: "speed",
            label: "Speed",
            type: "number",
            min: 10,
            max: 20,
            step: 2,
            defaultValue: 14,
            category: "feel",
          },
        ],
        values: { speed: 15 },
      }),
    ).toThrow(/step grid/);

    expect(() =>
      DesignConstraintsSchema.parse({
        schemaVersion: 1,
        gameTitle: "Sunlit Cove",
        engineId: "phaser-2d",
        coreFantasy: "Sail",
        coreLoop: "Sail -> ring",
        keyChoices: ["Left vs Right"],
        lockedRules: [
          { id: "dup", statement: "A", lockedAtRevision: 1, category: "feel" },
          { id: "dup", statement: "B", lockedAtRevision: 2, category: "feel" },
        ],
        visualDirection: {
          palette: ["#111", "#222"],
          camera: "Follow",
          readabilityHierarchy: ["Boat"],
          uiSafeZones: "Top corners",
        },
        audioDirection: { mood: "Warm" },
      }),
    ).toThrow(/Duplicate lockedRule/);

    expect(() =>
      AssetCandidateSchema.parse({
        candidateId: "cand-1",
        projectId: "p1",
        slotId: "boat",
        idempotencyKey: "idem-1",
        requestFingerprint: sha256Hex("req"),
        status: "ready",
        provider: "gemini",
        model: "gemini-image",
        createdAt: "2026-11-28T02:30:00.000Z",
        updatedAt: "2026-11-28T02:30:00.000Z",
      }),
    ).toThrow(/requires both contentHash and localPath/);

    expect(() =>
      MediaReferenceImageSchema.parse({
        mediaType: "image/png",
        bytesBase64: "not valid base64!!!",
        role: "style-reference",
      }),
    ).toThrow(/Invalid Base64/);
  });

  it("M6: classifies AI request errors into Chinese diagnostic cards & validates chat/diff/instructions schemas", () => {
    const authDiag = classifyAiRequestError("HTTP 401 Unauthorized: Incorrect API key provided", {
      engine: "pi-byok",
      providerId: "openai",
      modelId: "gpt-4.1",
    });
    expect(authDiag.category).toBe("auth");
    expect(authDiag.httpStatus).toBe(401);
    expect(authDiag.suggestedSettingsTab).toBe("providers");
    expect(authDiag.diagnosticText).toContain("服务商: openai");

    const quotaDiag = classifyAiRequestError("You exceeded your current quota, please check billing");
    expect(quotaDiag.category).toBe("quota");

    const rateDiag = classifyAiRequestError("status 429: Too Many Requests / rate limit");
    expect(rateDiag.category).toBe("rate_limit");
    expect(rateDiag.httpStatus).toBe(429);

    const ctxDiag = classifyAiRequestError("This model's maximum context length is 128000 tokens");
    expect(ctxDiag.category).toBe("context_length");
    expect(ctxDiag.suggestedSettingsTab).toBeUndefined();

    const cliDiag = classifyAiRequestError("本机 Codex CLI 尚未启用，请在设置中开启");
    expect(cliDiag.category).toBe("cli_unavailable");
    expect(cliDiag.suggestedSettingsTab).toBe("agent");

    const netDiag = classifyAiRequestError("fetch failed: ECONNREFUSED 127.0.0.1:11434");
    expect(netDiag.category).toBe("network");

    const disDiag = classifyAiRequestError("服务商已停用，请在「设置 → 服务商」中启用后再使用。");
    expect(disDiag.category).toBe("provider_disabled");

    expect(
      AiSettingsSchema.parse({ customInstructions: "始终使用中文与像素风" }).customInstructions,
    ).toBe("始终使用中文与像素风");

    expect(
      ChatHistoryItemSchema.parse({
        id: "h-1",
        role: "assistant",
        text: "Updated jump physics",
        toolSummary: "write_file ×1",
        adapterKind: "pi-sdk",
      }).role,
    ).toBe("assistant");

    expect(
      RevisionCodeDiffSchema.parse({
        filesChanged: 1,
        totalAdded: 2,
        totalRemoved: 1,
        files: [
          {
            path: "src/main.ts",
            status: "modified",
            addedLines: 2,
            removedLines: 1,
            isBinary: false,
            truncated: false,
            oldBytes: 120,
            newBytes: 140,
            lines: [
              { kind: "hunk", text: "@@ -1,2 +1,3 @@" },
              { kind: "del", text: "const x = 1;", oldLine: 1 },
              { kind: "add", text: "const x = 2;", newLine: 1 },
              { kind: "add", text: "const y = 3;", newLine: 2 },
            ],
          },
        ],
      }).files[0]?.path,
    ).toBe("src/main.ts");
  });

  it.each([
    ["Codex authentication failed (HTTP 401)", undefined],
    ["claude-code: HTTP 403 forbidden", undefined],
    ["Claude CLI login required", undefined],
    ["HTTP 401 authentication failed", "codex-cli"],
    ["not signed in", "claude-code"],
  ])("routes local CLI sign-in failures to Agent settings (%s / %s)", (message, engine) => {
    expect(classifyAiRequestError(message, engine ? { engine } : undefined)).toMatchObject({
      category: "cli_unavailable", suggestedSettingsTab: "agent",
    });
  });

  it("sanitizes displayed and copyable diagnostics before clipping either output", () => {
    const message = [
      "fetch failed for http://user:s3cr3t@proxy.local:8080/path?key=query-value&seed=42",
      "socks5://user:percent%40password@proxy.local:1080",
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'Authorization: "Bearer short-token"',
      "Bearer another-token api_key=inline-key sk-proj-fakekey1234567 AIza0123456789abcdefghij",
      "x".repeat(1_700) + " http://user:placed-at-cutoff@proxy.local/",
    ].join("\n");
    const diagnosis = classifyAiRequestError(message, { modelId: "mirror?api_key=model-key" });
    for (const credential of [
      "s3cr3t", "percent%40password", "dXNlcjpwYXNz", "short-token", "another-token", "query-value",
      "inline-key", "sk-proj-fakekey1234567", "AIza0123456789abcdefghij", "placed-at-cutoff", "model-key",
    ]) {
      expect(JSON.stringify(diagnosis)).not.toContain(credential);
    }
    expect(diagnosis.diagnosticText).toContain("http://[REDACTED_SECRET]@proxy.local:8080/path?key=[REDACTED_SECRET]&seed=42");
    expect(diagnosis.diagnosticText).toContain("模型: mirror?api_key=[REDACTED_SECRET]");
    expect(scrubCredentialPatterns(diagnosis.diagnosticText)).toBe(diagnosis.diagnosticText);
  });

  it("resolves effective turn effort across auto/fast/deep and pure-text modes without regressing omitted effortMode", () => {
    // Omitted effortMode preserves configured effort for backward compatibility
    expect(resolveEffectiveTurnEffort("xhigh", { mode: "execute", isInitialCreate: false })).toBe("xhigh");
    expect(resolveEffectiveTurnEffort("high", { mode: "plan", isInitialCreate: false })).toBe("high");

    // Auto mode: deep on initial v1 create, capped to medium on follow-up edits
    expect(resolveEffectiveTurnEffort("xhigh", { mode: "execute", effortMode: "auto", isInitialCreate: true })).toBe("xhigh");
    expect(resolveEffectiveTurnEffort("xhigh", { mode: "execute", effortMode: "auto", isInitialCreate: false })).toBe("medium");
    expect(resolveEffectiveTurnEffort("high", { mode: "execute", effortMode: "auto", isInitialCreate: false })).toBe("medium");
    expect(resolveEffectiveTurnEffort("low", { mode: "execute", effortMode: "auto", isInitialCreate: false })).toBe("low");

    // Fast mode caps even initial create to medium (never upgrading low/minimal)
    expect(resolveEffectiveTurnEffort("xhigh", { mode: "execute", effortMode: "fast", isInitialCreate: true })).toBe("medium");
    expect(resolveEffectiveTurnEffort("minimal", { mode: "execute", effortMode: "fast", isInitialCreate: true })).toBe("minimal");

    // Deep mode preserves configured effort on follow-up edits
    expect(resolveEffectiveTurnEffort("xhigh", { mode: "execute", effortMode: "deep", isInitialCreate: false })).toBe("xhigh");

    // Pure-text mode (Prompt Enhancer) always uses balanced medium effort
    expect(resolveEffectiveTurnEffort("xhigh", { mode: "text", effortMode: "deep", isInitialCreate: true })).toBe("medium");
    expect(resolveEffectiveTurnEffort("low", { mode: "text", effortMode: "deep", isInitialCreate: true })).toBe("medium");
  });

  it("extends DirectorSpec & DesignConstraints with optional genreAnchor, progressionArc, assetPlan and regressionProbes while preserving legacy docs", () => {
    // 1. Legacy constraints and directorSpec documents without any new fields remain 100% valid.
    const legacy = DesignConstraintsSchema.parse({
      schemaVersion: 1,
      gameTitle: "Legacy Puzzle",
      engineId: "phaser-2d",
      coreFantasy: "Match runes under pressure",
      coreLoop: "Swap tiles to clear rows",
      keyChoices: ["Combo vs safe clear"],
      lockedRules: [],
      visualDirection: {
        palette: ["#111827", "#38BDF8"],
        camera: "Fixed top-down board",
        readabilityHierarchy: ["Active runes", "Board frame"],
        uiSafeZones: "Top bar",
      },
      audioDirection: {
        mood: "Crisp chimes",
        eventCues: ["clear"],
      },
      directorSpec: {
        openingShot: "Board lit by lantern glow",
      },
    });
    expect(legacy.genreAnchor).toBeUndefined();
    expect(legacy.regressionProbes).toBeUndefined();
    expect(DirectorSpecSchema.parse({}).genreAnchor).toBeUndefined();

    // 2. Full genreAnchor / progressionArc / assetPlan / regressionProbes round-trip cleanly.
    const anchor = GenreAnchorSchema.parse({
      firstGlance: "An isometric clockwork deduction table with brass gears and suspect ledgers",
      nativeFun: "Cross-reference contradictory alibis and rotate mechanism dials to expose a lie",
      outcome: "Submit the sealed verdict to unlock the master vault",
      rejectedCliche: "No generic timer-based match-3 or arcade vehicle chase",
      signatureTwist: "Every gear turn shifts suspect timelines across two floor plans",
      peakMoment: "Locking the final contradictory cog snaps open the secret ledger compartment",
    });
    const arc = ProgressionArcSchema.parse({
      beats: ["onboarding", "escalation", "twist", "climax", "resolution"],
      difficultyCurve: "Case 1 introduces 2 suspects/1 contradiction; Cases 2-3 add timeline shifts and forged stamps",
      contentInventory: ["3 interconnected cases", "6 interactive clockwork props", "4 suspect dossiers"],
      winLoseLoop: "3 false accusations trigger case lock; retrying preserves uncovered ledger clues",
    });
    const planItem = AssetPlanItemSchema.parse({
      id: "hero-magnifier",
      role: "Player inspection lens with brass rim",
      kind: "sprite",
      targetPath: "assets/sprites/magnifier.png",
      fallback: "Procedural crisp vector lens reticle",
    });
    expect(() =>
      AssetPlanItemSchema.parse({ id: "bad", role: "x", kind: "sprite", targetPath: "../escape.png" }),
    ).toThrow(/relative/i);

    const probe = {
      action: "Tap suspect alibi card and rotate gear",
      expected: "Contradiction badge highlights in gold",
      metric: { name: "cluesFound", equals: 1 },
      desktop: [{ type: "tap" as const, at: { x: 0.45, y: 0.55 } }],
      mobile: [{ type: "tap" as const, at: { x: 0.45, y: 0.55 } }],
    };

    const extended = DesignConstraintsSchema.parse({
      ...legacy,
      genreAnchor: anchor,
      progressionArc: arc,
      assetPlan: [planItem],
      regressionProbes: [probe],
      directorSpec: {
        openingShot: "Warm brass lamp sweeping across two suspect ledgers",
        genreAnchor: anchor,
        progressionArc: arc,
        assetPlan: [planItem],
      },
    });
    expect(extended.regressionProbes).toHaveLength(1);
    const formatted = formatDirectorSpecPromptBlock(extended.directorSpec);
    expect(formatted).toContain("Genre Anchor:");
    expect(formatted).toContain("Progression Arc:");
    expect(formatted).toContain("Asset Plan");
    expect(formatted).toContain("No generic timer-based match-3");

    // 3. Tolerant normalizer keeps valid fields and skips bad assetPlan paths.
    const extracted = normalizeDirectorSpecExtensions({
      genreAnchor: { firstGlance: "  Clockwork table  ", nativeFun: "   " },
      assetPlan: [
        { id: "ok", role: "Desk", kind: "background", targetPath: "assets/bg/desk.png" },
        { id: "bad", role: "Bad", kind: "sprite", targetPath: "../../secret.png" },
      ],
    });
    expect(extracted.genreAnchor?.firstGlance).toBe("Clockwork table");
    expect(extracted.assetPlan?.map((item) => item.id)).toEqual(["ok"]);
  });

  it("injects phaser-2d and godot-4-creator across every matching template and blank engine route", () => {
    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      const expectedCore =
        tpl.engineId === "phaser-2d"
          ? "phaser-2d"
          : tpl.engineId === "godot-4"
            ? "godot-4-creator"
            : "three-3d-creator";
      expect(tpl.recommendedSkills, tpl.skeletonId).toContain(expectedCore);
      const resolved = resolveArchetypeSkills({ engineId: tpl.engineId, skeletonId: tpl.skeletonId });
      expect(resolved.skillSlugs, tpl.skeletonId).toContain(expectedCore);
    }
    expect(resolveArchetypeSkills({ engineId: "phaser-2d", prompt: "A cozy herbalist shop sim" }).skillSlugs).toContain("phaser-2d");
    expect(resolveArchetypeSkills({ engineId: "godot-4", prompt: "A 2D clockwork puzzle room" }).skillSlugs).toContain("godot-4-creator");
    expect(resolveArchetypeSkills({ engineId: "three-3d", prompt: "A 3D origami workshop" }).skillSlugs).toContain("three-3d-creator");
  });

  it("validates dual-track verification schemas, backward-compatible commands/records, and allowFastTrackSmoke promotion gate", () => {
    expect(TurnVerificationTrackSchema.parse("auto")).toBe("auto");
    expect(TurnVerificationTrackSchema.parse("fast_tweak")).toBe("fast_tweak");
    expect(TurnVerificationTrackSchema.parse("full_gate")).toBe("full_gate");
    expect(() => TurnVerificationTrackSchema.parse("invalid")).toThrow();

    expect(ResolvedVerificationTrackSchema.parse("fast_tweak")).toBe("fast_tweak");
    expect(ResolvedVerificationTrackSchema.parse("full_gate")).toBe("full_gate");
    expect(() => ResolvedVerificationTrackSchema.parse("auto")).toThrow();

    // Backward-compatible TurnCommand without verificationTrack AND with explicit verificationTrack
    const baseEdit = {
      commandId: "cmd-dual-1",
      projectId: "proj-1",
      workerEpoch: 1,
      expiresAt: "2026-12-04T08:00:00.000Z",
      createdAt: "2026-12-04T07:55:00.000Z",
      kind: "edit" as const,
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Warm up the sky color",
    };
    const legacyCmd = TurnCommandSchema.parse(baseEdit);
    expect(legacyCmd.verificationTrack).toBeUndefined();
    const trackedCmd = TurnCommandSchema.parse({ ...baseEdit, verificationTrack: "fast_tweak" });
    expect(trackedCmd.verificationTrack).toBe("fast_tweak");

    // Backward-compatible RevisionRecord with and without dual-track metadata
    const digest = "b".repeat(64);
    const label = hexToBase32Digest(digest);
    const legacyRev = RevisionRecordSchema.parse({
      revision: 1,
      projectId: "proj-1",
      parentRevision: null,
      commandId: "cmd-1",
      sourceRev: "a".repeat(64),
      artifactDigestHex: digest,
      artifactDigestLabel: label,
      evidenceId: "ev-1",
      piActiveLeafId: null,
      summary: "Initial build",
      createdAt: "2026-12-04T07:55:00.000Z",
    });
    expect(legacyRev.verificationTrack).toBeUndefined();
    expect(legacyRev.needsFullShipCheck).toBeUndefined();

    const fastRev = RevisionRecordSchema.parse({
      ...legacyRev,
      revision: 2,
      parentRevision: 1,
      verificationTrack: "fast_tweak",
      needsFullShipCheck: true,
    });
    expect(fastRev.verificationTrack).toBe("fast_tweak");
    expect(fastRev.needsFullShipCheck).toBe(true);

    // Strict profile with dual viewports, WebGL, hook, lookPreset, experienceProbe & regressionProbes
    const strictProfile: PlaytestProfile = {
      engineId: "three-3d",
      lookPreset: "stylized-cel",
      sceneAuditPolicy: { setting: "land", lighting: "daylight" },
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 12000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: ["boot_no_errors", "real_input_moves_player", "restart_resets_state_cleanly"],
      experienceProbe: {
        action: "Boost forward",
        expected: "Speed increases",
        desktop: [{ type: "key", code: "Space", holdMs: 100 }],
        mobile: [{ type: "tap", at: { x: 0.8, y: 0.8 } }],
      },
      regressionProbes: [
        {
          action: "Steer right",
          expected: "Car turns right",
          desktop: [{ type: "key", code: "ArrowRight", holdMs: 100 }],
          mobile: [{ type: "tap", at: { x: 0.7, y: 0.8 } }],
        },
      ],
      defaultSeed: 42,
      defaultSceneId: "cove-main",
    };

    const smokeEvidence: PlaytestEvidence = {
      evidenceId: "ev-fast-smoke-1",
      artifactDigestHex: digest,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "cove-main",
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: true,
      verificationLevel: "boot_smoke_only",
      verificationTrack: "fast_tweak",
      needsFullShipCheck: true,
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "131.0",
          gpuBackend: "ANGLE",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "desktop",
          name: "Boot cleanly",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-desktop-smoke.png",
        },
        {
          id: "fast_smoke_render",
          viewportId: "desktop",
          name: "Canvas renders non-blank",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-desktop-smoke.png",
        },
      ],
      contactSheetPaths: ["frames/01-desktop-smoke.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 320,
      createdAt: "2026-12-04T07:56:00.000Z",
    };

    const expected = {
      artifactDigestHex: digest,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "cove-main",
    };

    // Default allowFastTrackSmoke=false MUST still reject boot_smoke_only!
    const defaultGate = evaluatePromotionGate(smokeEvidence, strictProfile, expected);
    expect(defaultGate.promotable).toBe(false);
    expect(defaultGate.reasons.some((r) => r.includes("boot_smoke_only"))).toBe(true);

    // Explicit allowFastTrackSmoke=true authorizes fast_tweak smoke promotion
    expect(
      evaluatePromotionGate(smokeEvidence, strictProfile, { ...expected, allowFastTrackSmoke: true }),
    ).toEqual({ promotable: true, reasons: [] });

    // Still rejects when smokePromotionAuthorized is false
    expect(
      evaluatePromotionGate(
        { ...smokeEvidence, smokePromotionAuthorized: false, promotable: false },
        strictProfile,
        { ...expected, allowFastTrackSmoke: true },
      ).promotable,
    ).toBe(false);

    // Still enforces exact digest, suite, seed, scene, hookDetected, WebGL2, errors, primary viewport & PNG frame
    expect(
      evaluatePromotionGate(smokeEvidence, strictProfile, {
        ...expected,
        artifactDigestHex: "c".repeat(64),
        allowFastTrackSmoke: true,
      }).promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(
        { ...smokeEvidence, hookDetected: false },
        strictProfile,
        { ...expected, allowFastTrackSmoke: true },
      ).promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(
        { ...smokeEvidence, environments: [{ ...smokeEvidence.environments[0]!, webgl2Available: false }] },
        strictProfile,
        { ...expected, allowFastTrackSmoke: true },
      ).promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(
        { ...smokeEvidence, contactSheetPaths: [] },
        strictProfile,
        { ...expected, allowFastTrackSmoke: true },
      ).promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(
        { ...smokeEvidence, pageErrors: ["ReferenceError: boom"], promotable: false },
        strictProfile,
        { ...expected, allowFastTrackSmoke: true },
      ).promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(
        {
          ...smokeEvidence,
          assertions: [{ id: "boot_no_errors", viewportId: "mobile", name: "Boot", mandatory: true, passed: true }],
        },
        strictProfile,
        { ...expected, allowFastTrackSmoke: true },
      ).promotable,
    ).toBe(false);

    // Rejects missing fast_smoke_render even when another arbitrary assertion passes
    const missingRenderGate = evaluatePromotionGate(
      {
        ...smokeEvidence,
        assertions: [
          smokeEvidence.assertions[0]!,
          { id: "arbitrary_passing_check", viewportId: "desktop", name: "Dummy", mandatory: true, passed: true, screenshotPath: "frames/01-desktop-smoke.png" },
        ],
      },
      strictProfile,
      { ...expected, allowFastTrackSmoke: true },
    );
    expect(missingRenderGate.promotable).toBe(false);
    expect(missingRenderGate.reasons.some((r) => r.includes("fast_smoke_render"))).toBe(true);

    // Rejects missing boot_no_errors even when fast_smoke_render passes
    const missingBootGate = evaluatePromotionGate(
      {
        ...smokeEvidence,
        assertions: [smokeEvidence.assertions[1]!],
      },
      strictProfile,
      { ...expected, allowFastTrackSmoke: true },
    );
    expect(missingBootGate.promotable).toBe(false);
    expect(missingBootGate.reasons.some((r) => r.includes("boot_no_errors"))).toBe(true);

    // Rejects fast_smoke_render without a listed .png screenshot bound to the smoke viewport
    const unboundFrameGate = evaluatePromotionGate(
      {
        ...smokeEvidence,
        assertions: smokeEvidence.assertions.map((a) => ({ ...a, screenshotPath: undefined })),
      },
      strictProfile,
      { ...expected, allowFastTrackSmoke: true },
    );
    expect(unboundFrameGate.promotable).toBe(false);
    expect(unboundFrameGate.reasons.some((r) => r.includes("Missing contact sheet frame"))).toBe(true);

    // Portrait 9:16 template (gate-rush) resolves mobile as fast-smoke viewport; explicit smokeViewportId overrides
    const portraitProfile: PlaytestProfile = {
      ...strictProfile,
      engineId: "phaser-2d",
      skeletonId: "gate-rush",
      requiresWebGL: false,
    };
    expect(resolveFastSmokeViewport(strictProfile).id).toBe("desktop");
    expect(resolveFastSmokeViewport(portraitProfile).id).toBe("mobile");
    expect(resolveFastSmokeViewport({ ...strictProfile, smokeViewportId: "mobile" }).id).toBe("mobile");
    expect(resolveFastSmokeViewport({ ...portraitProfile, smokeViewportId: "desktop" }).id).toBe("desktop");

    // Portrait 9:16 gate rejects desktop-only smoke evidence and accepts mobile smoke evidence
    expect(
      evaluatePromotionGate(smokeEvidence, portraitProfile, { ...expected, allowFastTrackSmoke: true }).promotable,
    ).toBe(false);
    const mobileSmokeEvidence: PlaytestEvidence = {
      ...smokeEvidence,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "131.0",
          gpuBackend: "ANGLE",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "mobile",
          viewportWidth: 390,
          viewportHeight: 844,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "mobile",
          name: "Boot cleanly",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-mobile-smoke.png",
        },
        {
          id: "fast_smoke_render",
          viewportId: "mobile",
          name: "Canvas renders non-blank",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-mobile-smoke.png",
        },
      ],
      contactSheetPaths: ["frames/01-mobile-smoke.png"],
    };
    expect(
      evaluatePromotionGate(mobileSmokeEvidence, portraitProfile, { ...expected, allowFastTrackSmoke: true }),
    ).toEqual({ promotable: true, reasons: [] });

    // Diagnosis translates fast_smoke_render failures cleanly in Chinese
    const smokeFailDiag = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: ['Failed mandatory assertion "fast_smoke_render" on viewport "mobile"'],
      evidence: {
        ...mobileSmokeEvidence,
        promotable: false,
        verificationLevel: "failed",
        assertions: mobileSmokeEvidence.assertions.map((a) =>
          a.id === "fast_smoke_render" ? { ...a, passed: false, message: "Canvas blank" } : a,
        ),
      },
    });
    expect(smokeFailDiag.itemsZh.some((line) => line.includes("移动端画面渲染异常"))).toBe(true);
  });

  it("validates acp-cli settings, ExternalCliSnapshot, AcpDiscoveryStatus, and classifies Antigravity errors", () => {
    const parsed = AiSettingsSchema.parse({
      activeEngine: "acp-cli",
      acp: {
        activeAgentId: "antigravity",
        agents: {
          antigravity: {
            enabled: true,
            modelId: "gemini-4-neon",
            effort: "xhigh",
            permissionMode: "accept-edits",
            sandbox: true,
          },
        },
      },
    });
    expect(parsed.activeEngine).toBe("acp-cli");
    expect(parsed.acp?.agents?.antigravity).toMatchObject({
      enabled: true,
      modelId: "gemini-4-neon",
      effort: "xhigh",
      permissionMode: "accept-edits",
      sandbox: true,
    });

    const snap = SessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "acp-cli",
      provider: "antigravity-cli",
      modelId: "gemini-4-neon",
      restoreCapability: "full",
      cliSessionId: "agy-sess-1",
      payloadJson: JSON.stringify({ agentId: "antigravity", transcript: [] }),
      activeLeafId: "agy-sess-1",
      savedAt: "2026-12-05T00:00:00.000Z",
    });
    expect(snap.adapterKind).toBe("acp-cli");

    const status = AcpDiscoveryStatusSchema.parse({
      agentId: "antigravity",
      displayName: "Antigravity CLI",
      found: true,
      binaryPath: "/opt/homebrew/bin/agy",
      realPath: "/opt/homebrew/bin/agy",
      source: "path",
      version: "1.5.24",
      compatible: true,
      signedIn: true,
      authStatus: "signed-in",
      tierName: "Google AI Ultra",
      supportsHttpMcp: true,
      supportsFork: true,
      supportsImages: true,
      models: [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "medium", "high", "xhigh"] }],
      modes: ["auto", "accept-edits", "plan"],
      diagnostic: null,
      checkedAt: "2026-12-05T00:00:00.000Z",
    });
    expect(status.models[0]?.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);

    const cliDiag = classifyAiRequestError("本机未找到可用的 Antigravity CLI（agy）", {
      engine: "acp-cli",
      providerId: "antigravity-cli",
    });
    expect(cliDiag.category).toBe("cli_unavailable");
    expect(cliDiag.guidanceZh).toContain("Antigravity");

    const cliTimeoutDiag = classifyAiRequestError("Antigravity CLI 无响应超时（180s），已终止本次执行。", {
      engine: "acp-cli",
      providerId: "antigravity-cli",
    });
    expect(cliTimeoutDiag.category).toBe("network");
    expect(cliTimeoutDiag.suggestedSettingsTab).toBe("agent");
    expect(cliTimeoutDiag.titleZh).toContain("超时");

    const maxTurnDiag = classifyAiRequestError("Antigravity CLI 单轮执行超过最大时长限制（90 分钟），已中止。", {
      engine: "acp-cli",
    });
    expect(maxTurnDiag.category).toBe("network");
    expect(maxTurnDiag.suggestedSettingsTab).toBe("agent");

    const concurrencyDiag = classifyAiRequestError("Voxa3D returned no_more_concurrent_tasks", {
      providerId: "voxa3d",
    });
    expect(concurrencyDiag.category).toBe("rate_limit");

    const waitEv = RuntimeEventSchema.parse({
      type: "agent_wait_state",
      attemptId: "att-1",
      state: "extended",
      phase: "provider",
      silentForMs: 150_000,
      timestamp: "2026-12-05T00:00:00.000Z",
    });
    expect(waitEv.type).toBe("agent_wait_state");

    const interrupted = InterruptedTurnSummarySchema.parse({
      attemptId: "att-cancel-1",
      kind: "edit",
      status: "cancelled",
      baseRevision: 2,
      baseCasVersion: 5,
      baseSourceRev: "a".repeat(64),
      candidateSourceRev: "b".repeat(64),
      prompt: "继续完成关卡",
      startedAt: "2026-12-05T00:00:00.000Z",
    });
    expect(interrupted.candidateSourceRev).toBe("b".repeat(64));
  });
});
