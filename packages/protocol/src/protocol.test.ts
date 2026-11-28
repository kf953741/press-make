import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ArtifactManifestSchema,
  AssetCandidateSchema,
  AttemptRecordSchema,
  BuiltArtifactSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  MediaReferenceImageSchema,
  PlaytestEvidenceSchema,
  RevisionRecordSchema,
  SessionSnapshotSchema,
  TurnCommandSchema,
  assertSafeRelativePosixPath,
  base32DigestToHex,
  buildPlayOriginUrl,
  canonicalJson,
  decodeBase32Sha256,
  evaluatePromotionGate,
  hexToBase32Digest,
  isValidBase32Digest,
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
});
