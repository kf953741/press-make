import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MOBILE_PORTRAIT_VIEWPORT_PRESET,
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  type BuiltArtifact,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type EngineAdapter,
  type MediaProvider,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
  type TurnCommand,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Base32, sha256FileStreaming, sha256Hex } from "@pressmake/protocol/node";
import {
  AssetAdoptionError,
  CommandPayloadMismatchError,
  ImageProbeError,
  LedgerConflictError,
  LocalCasStore,
  LocalLedger,
  PromotionGateError,
  SandboxViolationError,
  TurnOrchestrator,
  adoptCandidateIntoSlot,
  assertLocalNonNetworkRootAsync,
  createRestrictedWorkspaceOps,
  extractEvidenceRetentionTopDir,
  generateCandidateAsset,
  probeImageBytes,
  pruneOrphanedExternalStaging,
  readPlaytestFailedFrames,
  readPlaytestScreenshotDataUrls,
  resolveWorkspacePath,
  sanitizeStagingPathsInChatText,
  createVisibleChatTurn,
  type PlaytestExecutor,
} from "./index.js";

function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "pressmake-core-test-"));
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** Builds a genuinely valid, CRC-32 verified, zlib-compressed RGBA PNG for real decoder tests! */
function makeRealValidPng(width: number, height: number, red = 240): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4] = red;
      raw[row + 1 + x * 4 + 1] = 190;
      raw[row + 1 + x * 4 + 2] = 95;
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeSession(initialLeaf = "leaf-v0"): CodingSession & {
  currentLeaf: string | null;
  restoreCalls: Array<string | null>;
  nextMutator?: (workspaceDir: string) => Promise<void>;
} {
  const session: CodingSession & {
    currentLeaf: string | null;
    restoreCalls: Array<string | null>;
    nextMutator?: (workspaceDir: string) => Promise<void>;
  } = {
    adapterKind: "mock",
    currentLeaf: initialLeaf,
    restoreCalls: [],
    async run(req: CodingRunRequest): Promise<CodingRunResult> {
      if (this.nextMutator) {
        await this.nextMutator(req.workspaceDir);
      }
      this.currentLeaf = `leaf-${req.command.commandId}`;
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: `Applied ${req.command.kind}`,
        inputTokens: 120,
        outputTokens: 60,
        costUsd: 0.02,
        provider: "mock",
        modelId: "mock-1",
        snapshot: await this.exportSnapshot(),
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot(): Promise<SessionSnapshot> {
      return {
        formatVersion: 1,
        adapterKind: "mock",
        provider: "mock",
        modelId: "mock-1",
        headerJson: JSON.stringify({ type: "session", id: "sess-1" }),
        entriesJson: JSON.stringify([{ id: this.currentLeaf }]),
        activeLeafId: this.currentLeaf,
        savedAt: new Date().toISOString(),
      };
    },
    async restore(snapshot: SessionSnapshot): Promise<void> {
      this.currentLeaf = snapshot.activeLeafId;
      this.restoreCalls.push(snapshot.activeLeafId);
    },
  };
  return session;
}

function makeFakeEngine(): EngineAdapter {
  return {
    id: "phaser-2d",
    displayName: "Phaser 2D",
    async scaffold(dir) {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(path.join(dir, "src", "main.ts"), "export const version = 0;\n");
      await writeFile(
        path.join(dir, "design-constraints.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            gameTitle: "Sunlit Cove",
            engineId: "phaser-2d",
            coreFantasy: "Sail through sunlit rings",
            coreLoop: "Steer -> boost -> upgrade -> reach lighthouse",
            keyChoices: ["Safe channel vs 2x headwind shortcut"],
            lockedRules: [
              {
                id: "rule-fixed-step",
                statement: "Keep fixed 60Hz deterministic simulation",
                lockedAtRevision: 0,
                category: "feel",
              },
            ],
            visualDirection: {
              palette: ["#121212", "#E8B97E"],
              camera: "Smooth top-down follow",
              readabilityHierarchy: ["Boat", "Rings", "Reefs"],
              uiSafeZones: "Top corners only",
            },
            audioDirection: { mood: "Warm maritime", eventCues: ["ring"] },
          },
          null,
          2,
        ),
      );
    },
    async validate(dir) {
      const txt = await readFile(path.join(dir, "src", "main.ts"), "utf8");
      if (txt.includes("SYNTAX_BROKEN")) {
        return {
          ok: false,
          issues: [{ severity: "error", code: "SYNTAX", message: "Broken syntax" }],
          durationMs: 2,
        };
      }
      return { ok: true, issues: [], durationMs: 2 };
    },
    async build(stagingDir, outDir): Promise<BuiltArtifact> {
      const code = await readFile(path.join(stagingDir, "src", "main.ts"), "utf8");
      const html = `<!doctype html><script>${code}</script>`;
      const htmlPath = path.join(outDir, "index.html");
      await writeFile(htmlPath, html, "utf8");
      const bytes = Buffer.byteLength(html, "utf8");
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes,
            sha256Hex: sha256Hex(html),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: bytes,
      });
      return {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir,
        durationMs: 5,
        warnings: [],
      };
    },
    playtestProfile(): PlaytestProfile {
      return {
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        bootTimeoutMs: 5000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        mandatoryAssertions: ["boot", "restart"],
        defaultSeed: 42,
        defaultSceneId: "cove-main",
      };
    },
    skillsDir() {
      return "/tmp/skills";
    },
  };
}

function makeEvidence(
  artifactDigestHex: string,
  promotable: boolean,
  suiteVersion = "1.0.0",
): PlaytestEvidence {
  return {
    evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
    artifactDigestHex,
    testSuiteVersion: suiteVersion,
    seed: 42,
    startSceneId: "cove-main",
    gameplayMode: "action",
    hookDetected: promotable,
    smokePromotionAuthorized: false,
    verificationLevel: promotable ? "gameplay_verified" : "failed",
    promotable,
    environments: [
      {
        browserName: "chromium",
        browserVersion: "136",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "desktop",
        viewportWidth: 1280,
        viewportHeight: 720,
      },
    ],
    assertions: [
      {
        id: "boot",
        viewportId: "desktop",
        name: "Boot clean",
        mandatory: true,
        passed: true,
        screenshotPath: "frames/desktop.png",
      },
      {
        id: "restart",
        viewportId: "desktop",
        name: "Restart resets state cleanly",
        mandatory: true,
        passed: promotable,
        ...(promotable ? {} : { message: "Health stayed at 0 after restart" }),
      },
    ],
    contactSheetPaths: ["frames/desktop.png"],
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 120,
    createdAt: new Date().toISOString(),
  };
}

it("seals visual craft promotion against the ledger policy and stored screenshot SHA-256", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-ledger-craft-"));
  const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
  try {
    const project: ProjectMeta = {
      projectId: "visual-craft", name: "Visual Craft", engineId: "three-3d",
      skeletonId: "blank", servingProfile: "standard-static", createdAt: new Date().toISOString(),
    };
    const digest = sha256Hex("visual artifact");
    const evidence = makeEvidence(digest, true);
    ledger.createProject(project);
    const profile = { ...makeFakeEngine().playtestProfile(project), engineId: project.engineId, lookPreset: "stylized-cel" as const };
    ledger.registerProjectPolicy(project.projectId, profile, evidence.testSuiteVersion);
    const epoch = ledger.bumpWorkerEpoch(project.projectId);
    const command = {
      commandId: "craft-command", projectId: project.projectId, kind: "create" as const, prompt: "Verify visual evidence",
      expectedRevision: 0 as const, expectedCasVersion: 0, workerEpoch: epoch,
      expiresAt: "2099-01-01T00:00:00.000Z", createdAt: new Date().toISOString(),
    };
    const { attempt } = ledger.beginOrReplayAttempt(command, "craft-attempt");
    const sourceRev = sha256Hex("visual source");
    ledger.recordAttemptBuildCandidate({
      projectId: project.projectId, attemptId: attempt.attemptId, expectedWorkerEpoch: epoch,
      sourceRev, artifactDigestHex: digest, seed: evidence.seed, startSceneId: evidence.startSceneId,
    });
    const commit = (ev: PlaytestEvidence) => ledger.commitVerifiedRevision({
      projectId: project.projectId, attemptId: attempt.attemptId, commandId: command.commandId,
      expectedRevision: 0, expectedCasVersion: 0, expectedWorkerEpoch: epoch, sourceRev,
      evidence: ev, artifactDigestHex: digest, artifactDigestLabel: sha256Base32("visual artifact"),
      sessionSnapshot: {
        formatVersion: 1, adapterKind: "mock", provider: "mock", modelId: "mock-v1",
        headerJson: "{}", entriesJson: "[]", activeLeafId: null, savedAt: evidence.createdAt,
      }, summary: "Craft check",
    });
    const check = (id: "visual_craft_pipeline" | "visual_non_graybox_variance", passed = true) => ({
      id, required: true, passed, score: Number(passed), name: id, detail: "Runtime frames",
    });
    const qualityAssessment = {
      schemaVersion: 1 as const, artifactDigestHex: digest, suiteVersion: evidence.testSuiteVersion,
      archetypeId: "custom-3d-runtime", renderBackend: "webgl2",
      score0to10: 10, tier: "deliverable" as const, createdAt: evidence.createdAt, rejectionReasons: [],
      checks: [check("visual_craft_pipeline"), check("visual_non_graybox_variance")],
    };
    expect(() => commit(evidence)).toThrow(/passing craft/);
    expect(() => commit({
      ...evidence,
      qualityAssessment: { ...qualityAssessment, tier: "graybox_rejected", score0to10: 5,
        checks: [check("visual_craft_pipeline", false), check("visual_non_graybox_variance")] },
    })).toThrow(/graybox/);

    const framesDir = path.join(root, "cas", "evidence", attempt.attemptId, "frames");
    await mkdir(framesDir, { recursive: true });
    const first = makeRealValidPng(10, 10), second = makeRealValidPng(10, 10, 40);
    await writeFile(path.join(framesDir, "playing.png"), first);
    await writeFile(path.join(framesDir, "action.png"), "tampered screenshot");
    const assessed: PlaytestEvidence = {
      ...evidence, qualityAssessment,
      visualAssessment: {
        schemaVersion: 1, artifactDigestHex: digest, rubricVersion: "visual-craft-v1",
        verdict: "ship", score0to100: 90, threshold0to100: 75, blockingIssues: [], createdAt: evidence.createdAt,
        subscores: { heroSilhouette: 90, worldComposition: 90, lightingMaterials: 90,
          artCohesion: 90, motionEffects: 90, gameplayReadability: 90 },
        viewportEvidence: [{
          viewportId: "desktop",
          playing: { path: `evidence/${attempt.attemptId}/frames/playing.png`, sha256Hex: sha256Hex(first), tick: 10 },
          action: { path: `evidence/${attempt.attemptId}/frames/action.png`, sha256Hex: sha256Hex(second), tick: 25 },
          telemetry: { lookPreset: "stylized-cel", postProcessActive: true, iblLoaded: true,
            heroAssetKind: "kitbash", foregroundBoxCityRatio: 0, renderCapabilityTier: "balanced-laptop" },
        }],
      },
    };
    expect(() => commit(assessed)).toThrow(/screenshot verification failed.*SHA-256/);
    await writeFile(path.join(framesDir, "action.png"), second);
    expect(commit(assessed).revision.revision).toBe(1);
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "win32")("queries fixed drives with the built native helper and rechecks a changed SUBST mapping", async () => {
  const exe = fileURLToPath(new URL("../dist/bin/pressmake-drive-type.exe", import.meta.url));
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const probe = (root: string) => execFileSync(exe, [root], {
    encoding: "utf8", env: { SystemRoot: systemRoot }, timeout: 5000, windowsHide: true,
  });
  expect(probe("C:\\")).toBe("3");
  await expect(assertLocalNonNetworkRootAsync("C:\\PressMake")).resolves.toBe("C:\\PressMake");
  const dType = probe("D:\\");
  if (dType === "3") {
    await expect(assertLocalNonNetworkRootAsync("D:\\PressMake")).resolves.toBe("D:\\PressMake");
  } else if (dType === "0" || dType === "1") {
    console.info(`Windows drive helper: D: unavailable (GetDriveTypeW=${dType}); C: fixed-drive check passed`);
    await expect(assertLocalNonNetworkRootAsync("D:\\PressMake")).rejects.toThrow(/unable to verify/i);
  } else {
    throw new Error(`Unexpected D: drive type: ${dType}`);
  }
  expect(() => probe("C:\\invalid")).toThrow();

  const unused = [..."ZYXWVUTSRQPONMLKJIHGFE"].find((letter) => /^[01]$/.test(probe(`${letter}:\\`)));
  expect(unused).toBeDefined();
  const volume = `${unused}:\\`;
  await expect(assertLocalNonNetworkRootAsync(volume)).rejects.toThrow(/unable to verify/i);
  await expect(assertLocalNonNetworkRootAsync("C:\\", { driveHelperPath: "pressmake-drive-type.exe" }))
    .rejects.toThrow(/unable to verify/i);
  await expect(assertLocalNonNetworkRootAsync("C:\\", { driveHelperPath: exe + ".missing" }))
    .rejects.toThrow(/unable to verify/i);

  const folder = await makeTempDir();
  const subst = (arg: string) => execFileSync(path.join(systemRoot, "System32", "subst.exe"), [
    `${unused}:`, arg,
  ], { timeout: 5000, windowsHide: true });
  try {
    subst(folder);
    try {
      expect(probe(volume)).toBe("3");
      await expect(assertLocalNonNetworkRootAsync(volume)).resolves.toBe(volume);
    } finally {
      subst("/D");
    }
    await expect(assertLocalNonNetworkRootAsync(volume)).rejects.toThrow(/unable to verify/i);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

describe("@pressmake/core — hardened sandbox security & serialized edits", () => {
  it("refuses stale hash-guarded file deletion and preserves newer bytes", async () => {
    const root = await makeTempDir();
    const ops = createRestrictedWorkspaceOps(root);
    try {
      await ops.writeText("asset.txt", "new user content");
      await expect(ops.deleteFile("asset.txt", sha256Hex("old content"))).rejects.toThrow("changed before deletion");
      expect(await ops.readText("asset.txt")).toBe("new user content");
      await ops.deleteFile("asset.txt", sha256Hex("new user content"));
      await expect(ops.readText("asset.txt")).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("preserves an out-of-process JSON edit during a locked manifest update", async () => {
    const root = await makeTempDir();
    const ops = createRestrictedWorkspaceOps(root);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const updateGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await ops.writeText("manifest.json", '{"slots":[]}');
      const pending = ops.updateJsonFile("manifest.json", async () => {
        entered();
        await updateGate;
        return { slots: ["optional artwork"] };
      });
      const conflict = expect(pending).rejects.toMatchObject({ name: "WorkspaceFileHashConflictError" });
      await started;
      await writeFile(path.join(root, "manifest.json"), '{"slots":["external edit"]}');
      release();
      await conflict;
      expect(await ops.readText("manifest.json")).toBe('{"slots":["external edit"]}');
    } finally {
      release();
      await rm(root, { recursive: true, force: true });
    }
  });

  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await makeTempDir();
    outside = await makeTempDir();
    await writeFile(path.join(outside, "secret.txt"), "TOP_SECRET");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("rejects non-DOS Windows paths before classifying any drive", async () => {
    const { assertLocalNonNetworkRoot } = await import("./index.js");
    for (const invalid of [
      "\\\\server\\share", "//server/share", "\\\\?\\UNC\\server\\share",
      "\\\\.\\pipe\\name", "\\\\?\\Volume{abc}\\file", "C:relative", "\\implicit-root",
    ]) {
      expect(() => assertLocalNonNetworkRoot(invalid, {
        platform: "win32",
        probeDriveType() { throw new Error("Drive probe must not run for this path"); },
      })).toThrow(SandboxViolationError);
    }
  });

  it("rejects SQLite ancestor junctions and CAS digest directories replaced after init", async () => {
    const outside = path.join(root, "outside");
    const junction = path.join(root, "junction");
    await mkdir(outside);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(outside, junction, linkType);
    expect(() => new LocalLedger(path.join(junction, "nested", "ledger.sqlite")))
      .toThrow(/symlink\/junction/i);

    const store = new LocalCasStore(path.join(root, "cas"));
    await store.init();
    const workspace = path.join(root, "input");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "index.html"), "<canvas></canvas>");
    const { sourceRev } = await store.snapshotSource(workspace);
    const artifact = await store.sealBuiltOutput({
      rawOutDir: workspace, engineId: "phaser-2d", entry: "index.html",
      servingProfile: "standard-static", durationMs: 0,
    });
    const source = path.join(store.sourcesDir, sourceRev);
    const movedSource = path.join(outside, "source");
    await rename(source, movedSource);
    await symlink(movedSource, source, linkType);
    await expect(store.verifySealedSource(sourceRev)).rejects.toThrow(/symlink\/junction/i);
    await expect(store.readSourceFile(sourceRev, "index.html")).rejects.toThrow(/symlink\/junction/i);

    const manifest = path.join(path.dirname(artifact.outDir), "manifest.json");
    const movedManifest = path.join(outside, "artifact-manifest.json");
    await rename(manifest, movedManifest);
    let linkedManifest = false;
    try {
      await symlink(movedManifest, manifest, "file");
      linkedManifest = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      console.info("Skipped Windows CAS manifest file symlink: EPERM; digest and file-directory junctions are required");
    }
    if (linkedManifest) {
      await expect(store.verifySealedArtifact(artifact.artifactDigestHex)).rejects.toThrow(/symlink\/junction/i);
      await rm(manifest);
    }
    await rename(movedManifest, manifest);

    const movedFiles = path.join(outside, "files");
    await rename(artifact.outDir, movedFiles);
    await symlink(movedFiles, artifact.outDir, linkType);
    await expect(store.verifySealedArtifact(artifact.artifactDigestHex)).rejects.toThrow(/symlink\/junction/i);
  });

  it("blocks traversal, case-folded .GIT/.PressMake, Windows reserved names, UNC paths, internal symlink/junction aliases, and external links", async () => {
    const { assertLocalNonNetworkRoot } = await import("./index.js");
    const ops = createRestrictedWorkspaceOps(root);
    await mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, ".git", "config"), "secret-git");
    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(path.join(root, ".git"), path.join(root, "git-alias"), dirLinkType);
    await symlink(outside, path.join(root, "escape-link"), dirLinkType);

    expect(() => assertLocalNonNetworkRoot("\\\\server\\share\\game")).toThrow(SandboxViolationError);
    expect(() => assertLocalNonNetworkRoot("//server/share/game")).toThrow(SandboxViolationError);

    await expect(resolveWorkspacePath(root, "../secret.txt")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, "assets/%2e%2e/secret.txt")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, ".git/config")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, ".GIT/config")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, ".PressMake/ledger.db")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, ".PressMake./ledger.sqlite")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, "NUL.txt")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, "foo.")).rejects.toThrow(SandboxViolationError);
    await expect(resolveWorkspacePath(root, "NODE_MODULES/pkg/index.js")).rejects.toThrow(SandboxViolationError);

    await expect(ops.readText("git-alias/config")).rejects.toThrow(SandboxViolationError);
    await expect(ops.writeText("git-alias/hooks", "pwn")).rejects.toThrow(SandboxViolationError);
    await expect(ops.readText("escape-link/secret.txt")).rejects.toThrow(SandboxViolationError);
    await expect(ops.writeText("escape-link/pwn.txt", "x")).rejects.toThrow(SandboxViolationError);

    await ops.writeText("src/ok.ts", "const x = 1;\nconst y = 1;\n");
    await expect(ops.editText("src/ok.ts", "= 1;", "= 2;")).rejects.toThrow(/Found 2 occurrences/);
    const res = await ops.editText("src/ok.ts", "= 1;", "= 2;", { replaceAll: true });
    expect(res.occurrences).toBe(2);

    await ops.writeText("src/state.json", JSON.stringify({ a: 0, b: 0 }));
    await Promise.all([
      ops.updateJsonFile("src/state.json", (cur) => ({ ...(cur as Record<string, number>), a: 1 })),
      ops.updateJsonFile("src/state.json", (cur) => ({ ...(cur as Record<string, number>), b: 2 })),
    ]);
    expect(JSON.parse(await ops.readText("src/state.json"))).toEqual({ a: 1, b: 2 });
  });
});

describe("@pressmake/core — fenced old-worker workspace isolation, DB-trusted policy, media concurrency & 3 SIGKILL boundaries", () => {
  let tempRoot: string;
  let workspaceDir: string;
  let ledger: LocalLedger;
  let store: LocalCasStore;
  const project: ProjectMeta = {
    projectId: "proj-sunlit",
    name: "Sunlit Cove",
    engineId: "phaser-2d",
    skeletonId: "sunlit-cove",
    servingProfile: "standard-static",
    createdAt: "2026-11-28T02:30:00.000Z",
  };
  const futureExpiry = "2099-01-01T00:00:00.000Z";
  const created = "2026-11-28T02:30:00.000Z";

  beforeEach(async () => {
    tempRoot = await makeTempDir();
    workspaceDir = path.join(tempRoot, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    ledger = new LocalLedger(path.join(tempRoot, "ledger.sqlite"));
    ledger.createProject(project);
    store = new LocalCasStore(path.join(tempRoot, "cas"));
    await store.init();
  });

  afterEach(async () => {
    ledger.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("keeps a new project leased until its durable baseline and session are registered together", async () => {
    const projectId = "initializing-project";
    const leaseId = "maint-init-test";
    ledger.createProject({ ...project, projectId }, undefined, leaseId);
    await writeFile(path.join(workspaceDir, "index.html"), "<html>Baseline</html>");
    const { sourceRev } = await store.snapshotSource(workspaceDir);
    const baseline = await makeFakeSession().exportSnapshot();
    const observer = new LocalLedger(path.join(tempRoot, "ledger.sqlite"));
    try {
      expect(() => observer.acquireMaintenanceLease(projectId)).toThrow(LedgerConflictError);
      expect(() => ledger.completeProjectInitialization(projectId, "stale-lease", sourceRev, baseline)).toThrow(LedgerConflictError);
      expect(observer.getProjectSyncState(projectId)).toMatchObject({
        activeAttemptId: leaseId, baselineSourceRev: null, baselineSessionSnapshot: null,
      });

      ledger.completeProjectInitialization(projectId, leaseId, sourceRev, baseline);
      expect(observer.getProjectSyncState(projectId)).toMatchObject({
        activeAttemptId: null, activeOwnerPid: null, baselineSourceRev: sourceRev, baselineSessionSnapshot: baseline,
      });
      expect(() => ledger.completeProjectInitialization(projectId, leaseId, sourceRev, baseline)).toThrow(LedgerConflictError);
    } finally {
      observer.close();
    }
  });

  it.each(["three-3d", "godot-4", "phaser-2d"] as const)("scopes model production to 3D-capable execution prompts (%s)", async (engineId) => {
    const meta: ProjectMeta = { ...project, engineId, projectId: "prompt-test", skeletonId: "blank" };
    ledger.createProject(meta);
    const engine = { ...makeFakeEngine(), id: engineId };
    await engine.scaffold(workspaceDir, meta.skeletonId, meta.name);
    const session = makeFakeSession();
    const run = vi.spyOn(session, "run").mockRejectedValueOnce(new Error("End after capturing the prompt"));
    const orch = new TurnOrchestrator({
      project: meta, workspaceDir, ledger, store, engine, session,
      playtest: { suiteVersion: "1.0.0", async run({ artifact }) { return makeEvidence(artifact.artifactDigestHex, true, "1.0.0"); } },
    });
    await orch.execute({
      commandId: "inspect-execution-prompt", projectId: meta.projectId, expectedRevision: 0,
      expectedCasVersion: 0, workerEpoch: 1, kind: "create", prompt: "Build a game",
      createdAt: created, expiresAt: futureExpiry,
    }, () => {});
    expect(run).toHaveBeenCalledOnce();
    const prompt = run.mock.calls[0]![0].systemPrompt;
    if (engineId === "phaser-2d") {
      expect(prompt).not.toContain("generate_3d_model");
    } else {
      expect(prompt).toMatch(
        /pressmake_asset \(action: "library_search"\)[\s\S]*pressmake_asset \(action: "generate_3d_model"\)[\s\S]*assets\.manifest\.json[\s\S]*pressmake_verify \(action: "playtest_candidate"\)/,
      );
    }
  });

  it("prevents fenced old worker from overwriting newer committed workspace (P0-1) & keeps lease safe when turn_started throws (P1-1)", async () => {
    const engine = makeFakeEngine();
    await engine.scaffold(workspaceDir, "sunlit-cove", "Sunlit Cove");
    const sessionA = makeFakeSession();
    const sessionB = makeFakeSession();
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run({ artifact }) {
        return makeEvidence(artifact.artifactDigestHex, true, "1.0.0");
      },
    };

    const orchA = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session: sessionA,
      playtest,
    });
    const orchB = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session: sessionB,
      playtest,
    });

    // Commit v1 first — even if turn_started listener throws, lease MUST NOT leak!
    sessionA.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const speed = 230;\n");
    };
    const r1 = await orchA.execute(
      {
        commandId: "cmd-v1",
        projectId: project.projectId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        prompt: "v1 speed 230",
        expiresAt: futureExpiry,
        createdAt: created,
      },
      (ev) => {
        if (ev.type === "turn_started") {
          throw new Error("Buggy UI listener crashed on turn_started!");
        }
      },
    );
    expect(r1.committed).toBe(true);
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("230");

    // Start old worker A on epoch 1 and pause it mid-agent
    let releaseOldWorker!: () => void;
    const oldGate = new Promise<void>((r) => {
      releaseOldWorker = r;
    });
    sessionA.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const speed = 111;\n");
      await oldGate;
    };
    const oldPromise = orchA.execute({
      commandId: "cmd-old-epoch1",
      projectId: project.projectId,
      expectedRevision: 1,
      expectedCasVersion: 1,
      workerEpoch: 1,
      kind: "edit",
      prompt: "Slow old worker",
      expiresAt: futureExpiry,
      createdAt: created,
    });

    await new Promise((r) => setTimeout(r, 20));

    // New worker B takes over via bumpWorkerEpoch (epoch 1 -> 2) and commits v2 with speed = 260!
    const epoch2 = ledger.bumpWorkerEpoch(project.projectId);
    expect(epoch2).toBe(2);

    sessionB.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const speed = 260;\n");
    };
    const r2 = await orchB.execute({
      commandId: "cmd-new-epoch2",
      projectId: project.projectId,
      expectedRevision: 1,
      expectedCasVersion: 1,
      workerEpoch: 2,
      kind: "edit",
      prompt: "New worker v2 speed 260",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    expect(r2.committed).toBe(true);
    expect(r2.revision?.revision).toBe(2);
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("260");

    // Release fenced old worker A — it MUST fail cleanly AND MUST NOT overwrite live workspace back to 230 or 111!
    releaseOldWorker();
    const oldRes = await oldPromise;
    expect(oldRes.committed).toBe(false);
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("260");
    expect(ledger.getProject(project.projectId)?.pointers.previewRev).toBe(2);
    expect(ledger.getProjectSyncState(project.projectId)?.syncedCasVersion).toBe(2);

    // P0-5: Instantiating a second TurnOrchestrator with a weaker adapter policy MUST throw PromotionGateError!
    const weakerEngine: EngineAdapter = {
      ...engine,
      playtestProfile() {
        return {
          engineId: "phaser-2d",
          viewports: [{ id: "desktop", width: 800, height: 600, isMobile: false, hasTouch: false }],
          bootTimeoutMs: 5000,
          requiresWebGL: false,
          requiresPressMakeHook: false,
          mandatoryAssertions: ["boot"],
          defaultSeed: 1,
          defaultSceneId: "other",
        };
      },
    };
    expect(
      () =>
        new TurnOrchestrator({
          project,
          workspaceDir,
          ledger,
          store,
          engine: weakerEngine,
          session: makeFakeSession(),
          playtest,
        }),
    ).toThrow(PromotionGateError);

    // P0-1: Pause old worker at `after_sql_commit`, let a new worker take over via forceTakeover + commit v4,
    // then release old worker -> lock + assertActiveLease MUST prevent overwriting v4 on disk!
    let releasePostCommitOld!: () => void;
    const postCommitGate = new Promise<void>((r) => {
      releasePostCommitOld = r;
    });
    const sessionC = makeFakeSession();
    const orchC = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session: sessionC,
      playtest,
      onPhaseHook: async (phase) => {
        if (phase === "after_sql_commit") {
          await postCommitGate;
        }
      },
    });
    sessionC.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const speed = 280;\n");
    };
    const pPaused = orchC.execute({
      commandId: "cmd-paused-post-sql",
      projectId: project.projectId,
      expectedRevision: 2,
      expectedCasVersion: 2,
      workerEpoch: 2,
      kind: "edit",
      prompt: "v3 paused before sync",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    await new Promise((r) => setTimeout(r, 30));

    await orchB.recoverAfterProcessRestart({ forceTakeover: true });
    const pAfterTakeover = ledger.getProject(project.projectId)!.pointers;
    sessionB.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const speed = 310;\n");
    };
    const r4 = await orchB.execute({
      commandId: "cmd-v4-after-takeover",
      projectId: project.projectId,
      expectedRevision: pAfterTakeover.previewRev!,
      expectedCasVersion: pAfterTakeover.casVersion,
      workerEpoch: pAfterTakeover.workerEpoch,
      kind: "edit",
      prompt: "v4 speed 310",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    expect(r4.committed).toBe(true);
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("310");

    releasePostCommitOld();
    await pPaused;
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("310");
  });

  it("enforces DB-trusted policy in commitVerifiedRevision (P0-5), locked rules, idempotent replay, ABA rollback & post-commit safety", async () => {
    const engine = makeFakeEngine();
    await engine.scaffold(workspaceDir, "sunlit-cove", "Sunlit Cove");
    const session = makeFakeSession();
    let shouldPassPlaytest = true;
    let throwAfterCommit = false;
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run({ artifact }) {
        return makeEvidence(artifact.artifactDigestHex, shouldPassPlaytest, "1.0.0");
      },
    };

    const orch = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session,
      playtest,
      onPhaseHook: (phase) => {
        if (phase === "after_commit" && throwAfterCommit) {
          throw new Error("Simulated UI hook crash AFTER SQLite commit");
        }
      },
    });

    // Wrong projectId rejected
    await expect(
      orch.execute({
        commandId: "cmd-wrong-proj",
        projectId: "other-project",
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        prompt: "Wrong project",
        expiresAt: futureExpiry,
        createdAt: created,
      }),
    ).rejects.toThrow(LedgerConflictError);

    // Direct ledger.commitVerifiedRevision without bound build candidate or wrong suite version MUST fail!
    const attDirect = ledger.beginAttempt(
      {
        commandId: "cmd-direct-bypass",
        projectId: project.projectId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        prompt: "direct",
        expiresAt: futureExpiry,
        createdAt: created,
      },
      "att-direct",
    );
    const fakeDigest = sha256Hex("fake");
    expect(() =>
      ledger.commitVerifiedRevision({
        projectId: project.projectId,
        attemptId: attDirect.attemptId,
        commandId: attDirect.commandId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        expectedWorkerEpoch: 1,
        sourceRev: sha256Hex("src"),
        artifactDigestHex: fakeDigest,
        artifactDigestLabel: sha256Base32("fake"),
        evidence: makeEvidence(fakeDigest, true, "1.0.0"),
        sessionSnapshot: {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "mock",
          modelId: "mock-1",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        },
        summary: "bypass attempt",
      }),
    ).toThrow(PromotionGateError);
    // Clean up direct attempt lease
    ledger.finishAttemptUnsuccessful({
      projectId: project.projectId,
      attemptId: attDirect.attemptId,
      commandId: attDirect.commandId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      expectedWorkerEpoch: 1,
      status: "failed",
      errorCode: "TEST_CLEANUP",
      errorMessage: "cleanup",
    });

    // Commit v1 & verify idempotent replay + payload mismatch
    session.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const version = 'v1-good';\n");
    };
    const r1 = await orch.execute({
      commandId: "cmd-1",
      projectId: project.projectId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      workerEpoch: 1,
      kind: "create",
      prompt: "Build Sunlit Cove",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    expect(r1.committed).toBe(true);
    expect(r1.revision?.revision).toBe(1);

    const replay = await orch.execute({
      commandId: "cmd-1",
      projectId: project.projectId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      workerEpoch: 1,
      kind: "create",
      prompt: "Build Sunlit Cove",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.committed).toBe(true);

    await expect(
      orch.execute({
        commandId: "cmd-1",
        projectId: project.projectId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        prompt: "Altered prompt!",
        expiresAt: futureExpiry,
        createdAt: created,
      }),
    ).rejects.toThrow(CommandPayloadMismatchError);

    // Locked rule violation blocks commit without mutating live workspace!
    session.nextMutator = async (dir) => {
      const dcPath = path.join(dir, "design-constraints.json");
      const dc = JSON.parse(await readFile(dcPath, "utf8")) as { lockedRules: unknown[] };
      dc.lockedRules = [];
      await writeFile(dcPath, JSON.stringify(dc, null, 2));
    };
    const lockedFail = await orch.execute({
      commandId: "cmd-break-lock",
      projectId: project.projectId,
      expectedRevision: 1,
      expectedCasVersion: 1,
      workerEpoch: 1,
      kind: "edit",
      prompt: "Delete locked rule",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    expect(lockedFail.committed).toBe(false);
    expect(lockedFail.errorCode).toBe("LOCKED_RULE_VIOLATION");

    // Post-commit hook throw MUST NOT undo v2!
    throwAfterCommit = true;
    session.nextMutator = async (dir) => {
      await writeFile(path.join(dir, "src", "main.ts"), "export const version = 'v2-awesome';\n");
    };
    const r2 = await orch.execute({
      commandId: "cmd-2-post-hook",
      projectId: project.projectId,
      expectedRevision: 1,
      expectedCasVersion: 1,
      workerEpoch: 1,
      kind: "edit",
      prompt: "Upgrade to v2",
      expiresAt: futureExpiry,
      createdAt: created,
    });
    throwAfterCommit = false;
    expect(r2.committed).toBe(true);
    expect(r2.revision?.revision).toBe(2);
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("v2-awesome");

    // Rollback v2 -> v1 + ABA guard
    const rb = await orch.execute({
      commandId: "cmd-3-rb",
      projectId: project.projectId,
      expectedRevision: 2,
      expectedCasVersion: 2,
      workerEpoch: 1,
      kind: "rollback",
      rollbackTargetRevision: 1,
      expiresAt: futureExpiry,
      createdAt: created,
    });
    expect(rb.committed).toBe(true);
    expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toContain("v1-good");

    await expect(
      orch.execute({
        commandId: "cmd-aba-stale",
        projectId: project.projectId,
        expectedRevision: 1,
        expectedCasVersion: 1,
        workerEpoch: 1,
        kind: "edit",
        prompt: "Stale ABA command",
        expiresAt: futureExpiry,
        createdAt: created,
      }),
    ).rejects.toThrow(LedgerConflictError);
  });

  it("validates real PNG CRC+zlib decoding, exclusive concurrent media fetch lease, and real-pixel adoption (P1-2 & P1-5)", async () => {
    const validPng = makeRealValidPng(64, 64);
    const badAspectPng = makeRealValidPng(64, 16);

    // Header-only stub with fake CRC MUST be rejected by probeImageBytes (P1-2)!
    const fakeHeaderOnly = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakeHeaderOnly, 0);
    fakeHeaderOnly.writeUInt32BE(13, 8);
    fakeHeaderOnly.write("IHDR", 12, "ascii");
    fakeHeaderOnly.writeUInt32BE(64, 16);
    fakeHeaderOnly.writeUInt32BE(64, 20);
    expect(() => probeImageBytes(fakeHeaderOnly)).toThrow(ImageProbeError);

    // PNG with valid CRC & valid zlib IDAT but ILLEGAL scanline filter byte (=9 > 4) MUST be rejected (P1-2)!
    const ihdrBad = Buffer.alloc(13);
    ihdrBad.writeUInt32BE(2, 0);
    ihdrBad.writeUInt32BE(2, 4);
    ihdrBad[8] = 8;
    ihdrBad[9] = 6;
    const rawBadFilter = Buffer.alloc((2 * 4 + 1) * 2);
    rawBadFilter[0] = 9;
    const badFilterPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdrBad),
      pngChunk("IDAT", deflateSync(rawBadFilter)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => probeImageBytes(badFilterPng)).toThrow(/Invalid PNG scanline filter type/);

    expect(probeImageBytes(validPng)).toMatchObject({
      mediaType: "image/png",
      extension: ".png",
      width: 64,
      height: 64,
    });

    let genCalls = 0;
    let fetchCalls = 0;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      releaseFetch = r;
    });

    const provider: MediaProvider = {
      id: "paid-img",
      displayName: "PaidImg",
      kind: "byok-http",
      guaranteesIdempotencyKeyDedup: false,
      async isAvailable() {
        return true;
      },
      async generateImage() {
        genCalls++;
        return {
          outcome: "completed",
          bytes: validPng,
          mediaType: "image/png",
          provider: "paid-img",
          model: "v1",
          providerJobId: "job-777",
          costUsd: 0.04,
        };
      },
      async fetchJobArtifact() {
        fetchCalls++;
        await fetchGate;
        return {
          bytes: validPng,
          mediaType: "image/png",
          providerJobId: "job-777",
          costUsd: 0.04,
        };
      },
    };

    const flakyStore = Object.create(store) as LocalCasStore;
    let failWriteOnce = true;
    flakyStore.writeCandidateAsset = async (cid, ext, bytes) => {
      if (failWriteOnce) {
        failWriteOnce = false;
        throw new Error("ENOSPC simulated local disk error");
      }
      return store.writeCandidateAsset(cid, ext, bytes);
    };

    const req = {
      idempotencyKey: "media-idem-concurrent-fetch",
      providerAccountId: "acct-1",
      slotId: "hero_boat",
      prompt: "Cozy yellow sailboat",
      aspectRatio: "1:1" as const,
      transparentBackground: true,
      references: [],
    };

    const first = await generateCandidateAsset({
      projectId: project.projectId,
      provider,
      modelName: "v1",
      request: req,
      ledger,
      store: flakyStore,
    });
    expect(first.remoteStatus).toBe("completed");
    expect(first.localState).toBe("write_failed");
    expect(genCalls).toBe(1);

    // Fire TWO concurrent recovery fetches — exclusive 'fetching' lease ensures ONLY ONE fetches
    // and the second does NOT clobber the active fetcher's version!
    const pFetch1 = generateCandidateAsset({
      projectId: project.projectId,
      provider,
      modelName: "v1",
      request: req,
      ledger,
      store: flakyStore,
    });
    await new Promise((r) => setTimeout(r, 10));
    const resConcurrent = await generateCandidateAsset({
      projectId: project.projectId,
      provider,
      modelName: "v1",
      request: req,
      ledger,
      store: flakyStore,
    });
    expect(resConcurrent.localState).toBe("fetching");
    expect(fetchCalls).toBe(1);

    releaseFetch();
    const resWinner = await pFetch1;
    expect(resWinner.status).toBe("ready");
    expect(resWinner.localState).toBe("persisted");
    expect(genCalls).toBe(1);
    expect(fetchCalls).toBe(1);

    // Spoofed reference MIME rejected
    await expect(
      generateCandidateAsset({
        projectId: project.projectId,
        provider,
        modelName: "v1",
        request: {
          ...req,
          idempotencyKey: "media-spoof-ref",
          references: [
            {
              mediaType: "image/jpeg",
              bytesBase64: validPng.toString("base64"),
              role: "style-reference",
            },
          ],
        },
        ledger,
        store,
      }),
    ).rejects.toThrow(AssetAdoptionError);

    // Adoption checks real decoded dimensions even if candidate omits width/height
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await writeFile(
      path.join(workspaceDir, "src", "assets.manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        slots: [
          {
            slotId: "hero_boat",
            kind: "sprite",
            label: "Boat",
            adoptedHash: sha256Hex("init"),
            adoptedPath: "assets/boat.png",
            expectedWidth: 64,
            expectedHeight: 64,
            maxAspectDelta: 0.15,
            provenance: { source: "procedural", license: "MIT" },
          },
        ],
      }),
    );
    const badStored = await store.writeCandidateAsset("bad-aspect", ".png", badAspectPng);
    await expect(
      adoptCandidateIntoSlot({
        projectId: project.projectId,
        workspaceDir,
        slotId: "hero_boat",
        candidate: {
          ...resWinner,
          candidateId: "bad-aspect",
          contentHash: badStored.contentHash,
          localPath: badStored.localPath,
          width: undefined,
          height: undefined,
        },
      }),
    ).rejects.toThrow(/Decoded candidate aspect ratio/);
  });

  it("recovers cleanly via unified recoverAfterProcessRestart across all 3 real SIGKILL crash boundaries (P1-1)", async () => {
    const engine = makeFakeEngine();
    await engine.scaffold(workspaceDir, "sunlit-cove", "Sunlit Cove");
    const dbPath = path.join(tempRoot, "ledger.sqlite");
    const casRoot = path.join(tempRoot, "cas");
    const coreDistUrl = new URL("../dist/index.js", import.meta.url).href;
    const protocolNodeUrl = new URL("../../protocol/dist/node-hash.js", import.meta.url).href;
    ledger.close();

    // Helper spawning real Node child that kills itself with SIGKILL at a chosen boundary
    const runCrashChild = (boundary: "mid_edit" | "after_disk_flush" | "after_sql_commit") => {
      const script = `
        import { writeFile } from "node:fs/promises";
        import path from "node:path";
        import { LocalLedger, LocalCasStore, TurnOrchestrator } from ${JSON.stringify(coreDistUrl)};
        import { normalizeAndHashManifest, sha256Hex } from ${JSON.stringify(protocolNodeUrl)};
        const ledger = new LocalLedger(${JSON.stringify(dbPath)});
        const store = new LocalCasStore(${JSON.stringify(casRoot)});
        await store.init();
        const project = ${JSON.stringify(project)};
        const engine = {
          id: "phaser-2d",
          displayName: "Phaser 2D",
          async scaffold() {},
          async validate() { return { ok: true, issues: [], durationMs: 1 }; },
          async build(staging, outDir) {
            const code = await (await import("node:fs/promises")).readFile(path.join(staging, "src/main.ts"), "utf8");
            const html = "<!doctype html><script>" + code + "</script>";
            await writeFile(path.join(outDir, "index.html"), html, "utf8");
            const bytes = Buffer.byteLength(html, "utf8");
            const h = normalizeAndHashManifest({
              schemaVersion: 1, engineId: "phaser-2d", entry: "index.html", servingProfile: "standard-static",
              files: [{ path: "index.html", bytes, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8" }],
              totalBytes: bytes,
            });
            return { manifest: h.canonicalManifest, artifactDigestHex: h.artifactDigestHex, artifactDigestLabel: h.artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
          },
          playtestProfile() {
            return {
              engineId: "phaser-2d",
              viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
              bootTimeoutMs: 5000, requiresWebGL: false, requiresPressMakeHook: true,
              mandatoryAssertions: ["boot", "restart"], defaultSeed: 42, defaultSceneId: "cove-main",
            };
          },
          skillsDir() { return "/tmp"; },
        };
        const session = {
          adapterKind: "mock",
          async run(req) {
            await writeFile(path.join(req.workspaceDir, "src/main.ts"), "export const version = '${boundary}';\\n");
            if (${JSON.stringify(boundary)} === "mid_edit") {
              process.kill(process.pid, "SIGKILL");
            }
            return {
              attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
              finalText: "ok", inputTokens: 1, outputTokens: 1, costUsd: 0, provider: "mock", modelId: "m",
              snapshot: await this.exportSnapshot(),
            };
          },
          async cancel() {}, async awaitSettled() {},
          async exportSnapshot() {
            return { formatVersion: 1, adapterKind: "mock", provider: "mock", modelId: "m", headerJson: "{}", entriesJson: "[]", activeLeafId: null, savedAt: new Date().toISOString() };
          },
          async restore() {},
        };
        const playtest = {
          suiteVersion: "1.0.0",
          async run({ artifact }) {
            return {
              evidenceId: "ev-" + ${JSON.stringify(boundary)},
              artifactDigestHex: artifact.artifactDigestHex,
              testSuiteVersion: "1.0.0", seed: 42, startSceneId: "cove-main", gameplayMode: "action",
              hookDetected: true, smokePromotionAuthorized: false, verificationLevel: "gameplay_verified", promotable: true,
              environments: [{ browserName: "chromium", browserVersion: "136", gpuBackend: "metal", renderMode: "hardware", webgl2Available: true, viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720 }],
              assertions: [
                { id: "boot", viewportId: "desktop", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/desktop.png" },
                { id: "restart", viewportId: "desktop", name: "Restart", mandatory: true, passed: true },
              ],
              contactSheetPaths: ["frames/desktop.png"], consoleErrors: [], waivedConsoleErrors: [], pageErrors: [], durationMs: 10, createdAt: new Date().toISOString(),
            };
          },
        };
        const orch = new TurnOrchestrator({
          project, workspaceDir: ${JSON.stringify(workspaceDir)}, ledger, store, engine, session, playtest,
          onPhaseHook(phase) {
            if (phase === ${JSON.stringify(boundary)}) {
              process.kill(process.pid, "SIGKILL");
            }
          },
        });
        const p = ledger.getProject(project.projectId).pointers;
        await orch.execute({
          commandId: "cmd-" + ${JSON.stringify(boundary)},
          projectId: project.projectId,
          expectedRevision: p.previewRev ?? 0,
          expectedCasVersion: p.casVersion,
          workerEpoch: p.workerEpoch,
          kind: p.previewRev === null ? "create" : "edit",
          prompt: "crash at " + ${JSON.stringify(boundary)},
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T02:30:00.000Z",
        });
      `;
      const proc = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        stdio: "pipe",
      });
      if (process.platform === "win32") {
        expect(proc.status).not.toBe(0);
      } else {
        expect(proc.signal).toBe("SIGKILL");
      }
    };

    const makeRecoveryOrch = () =>
      new TurnOrchestrator({
        project,
        workspaceDir,
        ledger,
        store,
        engine,
        session: makeFakeSession(),
        playtest: {
          suiteVersion: "1.0.0",
          async run({ artifact }) {
            return makeEvidence(artifact.artifactDigestHex, true, "1.0.0");
          },
        },
      });

    // Boundary 1: SIGKILL mid-edit -> live workspace untouched (version=0), previewRev still null!
    runCrashChild("mid_edit");
    ledger = new LocalLedger(dbPath);
    const rec1 = await makeRecoveryOrch().recoverAfterProcessRestart();
    expect(rec1.fencedDeadWorker).toBe(true);
    expect(ledger.getProject(project.projectId)?.pointers.previewRev).toBeNull();
    expect(await readFile(path.join(workspaceDir, "src/main.ts"), "utf8")).toContain("version = 0");
    ledger.close();

    // Boundary 2: SIGKILL after_disk_flush (before SQLite commit) -> previewRev still null, workspace still version=0!
    runCrashChild("after_disk_flush");
    ledger = new LocalLedger(dbPath);
    const rec2 = await makeRecoveryOrch().recoverAfterProcessRestart();
    expect(rec2.fencedDeadWorker).toBe(true);
    expect(ledger.getProject(project.projectId)?.pointers.previewRev).toBeNull();
    expect(await readFile(path.join(workspaceDir, "src/main.ts"), "utf8")).toContain("version = 0");
    ledger.close();

    // Boundary 3: SIGKILL after_sql_commit (BEFORE live workspace sync!) -> SQLite has v1 & pending_sync,
    // unified recoverAfterProcessRestart aligns live workspace to committed v1 ('after_sql_commit')!
    runCrashChild("after_sql_commit");
    ledger = new LocalLedger(dbPath);
    expect(ledger.getProject(project.projectId)?.pointers.previewRev).toBe(1);
    expect(await readFile(path.join(workspaceDir, "src/main.ts"), "utf8")).toContain("version = 0");
    const rec3 = await makeRecoveryOrch().recoverAfterProcessRestart();
    expect(rec3.fencedDeadWorker).toBe(true);
    expect(rec3.reconciled).toBe(true);
    expect(ledger.getAttemptByCommandId("cmd-after_sql_commit")?.status).toBe("committed");
    expect(await readFile(path.join(workspaceDir, "src/main.ts"), "utf8")).toContain(
      "after_sql_commit",
    );

    // P0-1 OS-kernel lock stress: kill holder via SIGKILL, launch 2 racing child processes simultaneously ->
    // ZERO overlapping critical section entries allowed!
    const { spawn } = await import("node:child_process");
    const logFile = path.join(tempRoot, "lock-race.log");
    const locksDir = path.join(tempRoot, "race-locks");
    const holderScript = `
      import { withExclusiveWorkspaceLock } from ${JSON.stringify(coreDistUrl)};
      await withExclusiveWorkspaceLock(${JSON.stringify(locksDir)}, ${JSON.stringify(workspaceDir)}, async () => {
        process.stdout.write("HELD\\n");
        await new Promise((r) => setTimeout(r, 10000));
      });
    `;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve) => {
      holder.stdout.on("data", (d: Buffer) => {
        if (d.toString().includes("HELD")) resolve();
      });
    });
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => holder.once("exit", () => resolve()));

    const racerScript = (id: string) => `
      import { appendFile } from "node:fs/promises";
      import { withExclusiveWorkspaceLock } from ${JSON.stringify(coreDistUrl)};
      await withExclusiveWorkspaceLock(${JSON.stringify(locksDir)}, ${JSON.stringify(workspaceDir)}, async () => {
        await appendFile(${JSON.stringify(logFile)}, "ENTER_${id}\\n");
        await new Promise((r) => setTimeout(r, 80));
        await appendFile(${JSON.stringify(logFile)}, "EXIT_${id}\\n");
      });
    `;
    const pA = spawn(process.execPath, ["--input-type=module", "-e", racerScript("A")], {
      stdio: "pipe",
    });
    const pB = spawn(process.execPath, ["--input-type=module", "-e", racerScript("B")], {
      stdio: "pipe",
    });
    await Promise.all([
      new Promise<void>((res, rej) => pA.once("exit", (c) => (c === 0 ? res() : rej(new Error(`A=${c}`))))),
      new Promise<void>((res, rej) => pB.once("exit", (c) => (c === 0 ? res() : rej(new Error(`B=${c}`))))),
    ]);
    const events = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(events).toHaveLength(4);
    // Must be strictly non-overlapping: [ENTER_X, EXIT_X, ENTER_Y, EXIT_Y]!
    expect(events[0]!.startsWith("ENTER_")).toBe(true);
    expect(events[1]).toBe(`EXIT_${events[0]!.slice("ENTER_".length)}`);
    expect(events[2]!.startsWith("ENTER_")).toBe(true);
    expect(events[3]).toBe(`EXIT_${events[2]!.slice("ENTER_".length)}`);
  });

  it("enforces builder-to-CAS digest binding (P0-3), post-commit sync exception recovery without deadlock (P1-1), exclusive media write lease (P1-3), and indexed PNG PLTE validation (P1-4)", async () => {
    const { deflateSync } = await import("node:zlib");
    const { probeImageBytes, generateCandidateAsset } = await import("./index.js");

    // 1. P1-4: Indexed-color PNG (colorType=3) missing PLTE MUST be rejected!
    const crc32 = (buf: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) {
        c ^= buf[i]!;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const mkChunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, "ascii");
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const ihdrIndexed = Buffer.alloc(13);
    ihdrIndexed.writeUInt32BE(1, 0);
    ihdrIndexed.writeUInt32BE(1, 4);
    ihdrIndexed[8] = 8; // bitDepth=8
    ihdrIndexed[9] = 3; // colorType=3 (indexed)
    const idatIndexed = deflateSync(Buffer.from([0, 0])); // filter=0, paletteIdx=0
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const indexedMissingPlte = Buffer.concat([
      pngSig,
      mkChunk("IHDR", ihdrIndexed),
      mkChunk("IDAT", idatIndexed),
      mkChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => probeImageBytes(indexedMissingPlte)).toThrow(/PLTE/);

    // Valid indexed PNG with 1-entry PLTE passes; out-of-range palette index 1 fails!
    const validIndexed = Buffer.concat([
      pngSig,
      mkChunk("IHDR", ihdrIndexed),
      mkChunk("PLTE", Buffer.from([255, 0, 0])),
      mkChunk("IDAT", idatIndexed),
      mkChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(probeImageBytes(validIndexed).width).toBe(1);
    const badIndexIndexed = Buffer.concat([
      pngSig,
      mkChunk("IHDR", ihdrIndexed),
      mkChunk("PLTE", Buffer.from([255, 0, 0])),
      mkChunk("IDAT", deflateSync(Buffer.from([0, 1]))),
      mkChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => probeImageBytes(badIndexIndexed)).toThrow(/palette index/);

    // P1-4: Unknown critical PNG chunk (uppercase first letter) MUST be rejected!
    const unknownCriticalPng = Buffer.concat([
      pngSig,
      mkChunk("IHDR", ihdrIndexed),
      mkChunk("PLTE", Buffer.from([255, 0, 0])),
      mkChunk("XXXX", Buffer.from([1, 2, 3])),
      mkChunk("IDAT", idatIndexed),
      mkChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => probeImageBytes(unknownCriticalPng)).toThrow(/Unknown critical PNG chunk/);

    // 2. P0-3 & P1-1: Setup project for builder-digest binding + post-commit sync failure self-heal
    const hardeningDbPath = path.join(tempRoot, "ledger.sqlite");
    const proj: ProjectMeta = {
      projectId: "proj-stage1-hardening",
      name: "Hardening",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: "2026-11-28T03:00:00.000Z",
    };
    const engine = makeFakeEngine();
    const policy = { profile: engine.playtestProfile(proj), expectedSuiteVersion: "1.0.0" };
    ledger.createProject(proj, policy);
    const store = new LocalCasStore(path.join(tempRoot, "cas-hardening"));
    await store.init();
    const ws = path.join(tempRoot, "ws-hardening");
    await engine.scaffold(ws, "sunlit-cove", "Hardening");

    // P0-3: Mutate rawOutDir right after builder computes digest -> sealBuiltOutput MUST reject!
    const tamperedEngine: EngineAdapter = {
      ...engine,
      async build(stagingDir, outDir, limits) {
        const built = await engine.build(stagingDir, outDir, limits);
        const origHtml = await readFile(path.join(outDir, "index.html"), "utf8");
        await writeFile(path.join(outDir, "index.html"), `${origHtml}<!-- post-build-edit -->`, "utf8");
        return built;
      },
    };
    const tamperOrch = new TurnOrchestrator({
      project: proj,
      workspaceDir: ws,
      ledger,
      store,
      engine: tamperedEngine,
      session: makeFakeSession(),
      playtest: {
        suiteVersion: "1.0.0",
        async run({ artifact }) {
          return makeEvidence(artifact.artifactDigestHex, true, "1.0.0");
        },
      },
    });
    const p0 = ledger.getProject(proj.projectId)!.pointers;
    expect(p0.casVersion).toBe(0);
    const tamperRes = await tamperOrch.execute({
      commandId: "cmd-p0-3-tamper",
      projectId: proj.projectId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      workerEpoch: p0.workerEpoch,
      kind: "create",
      prompt: "Create with post-build output modification",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-11-28T03:00:00.000Z",
    });
    expect(tamperRes.committed).toBe(false);
    expect(tamperRes.errorMessage).toMatch(/modified before CAS sealing|digest mismatch/);
    expect(ledger.getProject(proj.projectId)?.pointers.previewRev).toBeNull();

    // P1-1: Throw during `after_sql_commit` in live process -> returns committed=true AND releases
    // active lease (keeping pending_sync_source_rev), so next turn reconciles & commits v2 cleanly!
    let failOnce = true;
    const healOrch = new TurnOrchestrator({
      project: proj,
      workspaceDir: ws,
      ledger,
      store,
      engine,
      session: makeFakeSession(),
      playtest: {
        suiteVersion: "1.0.0",
        async run({ artifact }) {
          return makeEvidence(artifact.artifactDigestHex, true, "1.0.0");
        },
      },
      onPhaseHook(phase) {
        if (phase === "after_sql_commit" && failOnce) {
          failOnce = false;
          throw new Error("Simulated transient sync error after SQLite commit");
        }
      },
    });
    const p1 = ledger.getProject(proj.projectId)!.pointers;
    expect(p1.casVersion).toBe(0);
    const r1 = await healOrch.execute({
      commandId: "cmd-p1-1-v1",
      projectId: proj.projectId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      workerEpoch: p1.workerEpoch,
      kind: "create",
      prompt: "v1 with post-commit sync exception",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-11-28T03:01:00.000Z",
    });
    expect(r1.committed).toBe(true);
    expect(r1.revision?.revision).toBe(1);
    const syncAfterR1 = ledger.getProjectSyncState(proj.projectId)!;
    expect(syncAfterR1.activeAttemptId).toBeNull();
    expect(syncAfterR1.casVersion).toBe(1);
    expect(syncAfterR1.syncedCasVersion).toBe(0);
    expect(syncAfterR1.pendingSyncSourceRev).toBeTruthy();

    // Immediate next turn in the SAME live process MUST self-heal workspace & commit v2!
    const p2 = ledger.getProject(proj.projectId)!.pointers;
    const r2 = await healOrch.execute({
      commandId: "cmd-p1-1-v2",
      projectId: proj.projectId,
      expectedRevision: p2.previewRev!,
      expectedCasVersion: p2.casVersion,
      workerEpoch: p2.workerEpoch,
      kind: "edit",
      prompt: "v2 after post-commit sync recovery",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-11-28T03:02:00.000Z",
    });
    expect(r2.committed).toBe(true);
    expect(r2.revision?.revision).toBe(2);
    expect(ledger.getProjectSyncState(proj.projectId)!.syncedCasVersion).toBe(2);

    // 3. P1-3: Exclusive `localState='fetching'` held across disk write -> concurrent SQLite connection sees in_progress!
    let pauseWriteEntered!: () => void;
    const writeEntered = new Promise<void>((r) => {
      pauseWriteEntered = r;
    });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });
    let writeCalls = 0;
    const origWrite = store.writeCandidateAsset.bind(store);
    const gatedStore = Object.create(store) as LocalCasStore;
    gatedStore.writeCandidateAsset = async (cid, ext, bytes) => {
      writeCalls++;
      pauseWriteEntered();
      await writeGate;
      return origWrite(cid, ext, bytes);
    };

    let fetchCalls = 0;
    const mediaProvider = {
      id: "gated-media",
      displayName: "GatedMedia",
      kind: "local-library" as const,
      guaranteesIdempotencyKeyDedup: true,
      async isAvailable() {
        return true;
      },
      async generateImage() {
        fetchCalls++;
        return {
          outcome: "completed" as const,
          bytes: validIndexed,
          mediaType: "image/png" as const,
          provider: "gated-media",
          model: "m1",
          costUsd: 0.02,
        };
      },
      async fetchJobArtifact() {
        fetchCalls++;
        return {
          bytes: validIndexed,
          mediaType: "image/png" as const,
          costUsd: 0.02,
        };
      },
    };
    const req = {
      idempotencyKey: "media-exclusive-write-key",
      providerAccountId: "acct-1",
      slotId: "hero-boat",
      prompt: "Test exclusive write lease",
      aspectRatio: "1:1" as const,
      transparentBackground: false,
      references: [],
    };

    const call1 = generateCandidateAsset({
      projectId: proj.projectId,
      provider: mediaProvider,
      modelName: "m1",
      request: req,
      ledger,
      store: gatedStore,
    });
    await writeEntered;

    // Second SQLite connection retries while call1 is paused inside disk write!
    const secondLedger = new LocalLedger(hardeningDbPath);
    try {
      const call2 = await generateCandidateAsset({
        projectId: proj.projectId,
        provider: mediaProvider,
        modelName: "m1",
        request: req,
        ledger: secondLedger,
        store,
      });
      expect(call2.localState).toBe("fetching");
      expect(fetchCalls).toBe(1);
      expect(writeCalls).toBe(1);
    } finally {
      secondLedger.close();
    }

    releaseWrite();
    const call1Result = await call1;
    expect(call1Result.status).toBe("ready");
    expect(call1Result.localState).toBe("persisted");
    expect(fetchCalls).toBe(1);
    expect(writeCalls).toBe(1);

    // P1-3 Crash Recovery: If a process holding `local_state='fetching'` dies (dead PID),
    // retrying with the SAME idempotencyKey reclaims the lease and recovers via `fetchJobArtifact`!
    const crashReq = {
      ...req,
      idempotencyKey: "media-dead-pid-recovery-key",
    };
    const { DatabaseSync } = await import("node:sqlite");
    const claimedCrash = ledger.claimAssetCandidateSubmission({
      projectId: proj.projectId,
      slotId: crashReq.slotId,
      providerAccountId: crashReq.providerAccountId,
      idempotencyKey: crashReq.idempotencyKey,
      requestFingerprint: call1Result.requestFingerprint,
      provider: "gated-media",
      model: "m1",
      allowResubmit: true,
    });
    ledger.updateAssetCandidateVersioned(claimedCrash.candidate.candidateId, claimedCrash.candidate.version, {
      status: "pending",
      remoteStatus: "completed",
      localState: "fetching",
      providerJobId: "job-dead-pid",
      costUsd: 0.02,
      updatedAt: new Date().toISOString(),
    });
    // Stamp an unreachable dead PID on `fetch_owner_pid` to simulate SIGKILL mid-write
    const rawDb = new DatabaseSync(hardeningDbPath);
    try {
      rawDb
        .prepare(`UPDATE asset_candidates SET fetch_owner_pid = 99999999 WHERE candidate_id = ?`)
        .run(claimedCrash.candidate.candidateId);
    } finally {
      rawDb.close();
    }

    let recoveredViaFetch = 0;
    let reSubmitted = 0;
    const recoveryMedia = {
      ...mediaProvider,
      async generateImage() {
        reSubmitted++;
        return mediaProvider.generateImage();
      },
      async fetchJobArtifact() {
        recoveredViaFetch++;
        return { bytes: validIndexed, mediaType: "image/png" as const, costUsd: 0.02 };
      },
    };
    const recovered = await generateCandidateAsset({
      projectId: proj.projectId,
      provider: recoveryMedia,
      modelName: "m1",
      request: crashReq,
      ledger,
      store,
    });
    expect(recoveredViaFetch).toBe(1);
    expect(reSubmitted).toBe(0);
    expect(recovered.status).toBe("ready");
    expect(recovered.localState).toBe("persisted");

    // Stage 1.5 M0: Local image import + adoption writes `source: "user-upload"` (NOT `"generated"` or stale MIT!)
    const { assertLocalNonNetworkRoot, importLocalCandidateAsset } = await import("./index.js");
    const uploadWs = path.join(tempRoot, "ws-upload");
    await engine.scaffold(uploadWs, "sunlit-cove", "UploadCheck");
    await mkdir(path.join(uploadWs, "src"), { recursive: true });
    await writeFile(
      path.join(uploadWs, "src/assets.manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        slots: [
          {
            slotId: "hero-boat",
            kind: "sprite",
            label: "Boat",
            adoptedHash: sha256Hex("init"),
            adoptedPath: "assets/boat.png",
            expectedWidth: 64,
            expectedHeight: 64,
            maxAspectDelta: 0.15,
            provenance: { source: "procedural", license: "MIT" },
          },
        ],
      }),
    );
    const localPng = makeRealValidPng(64, 64);
    const localCand = await importLocalCandidateAsset({
      projectId: proj.projectId,
      slotId: "hero-boat",
      bytes: localPng,
      ledger,
      store,
    });
    const adoptedLocal = await adoptCandidateIntoSlot({
      projectId: proj.projectId,
      workspaceDir: uploadWs,
      slotId: "hero-boat",
      candidate: localCand,
    });
    const heroSlotAfter = adoptedLocal.manifest.slots.find((s) => s.slotId === "hero-boat")!;
    expect(heroSlotAfter.provenance.source).toBe("user-upload");
    expect(heroSlotAfter.provenance.license).toBe("user-supplied");
    expect(heroSlotAfter.provenance.provider).toBeUndefined();

    // Stage 1.5 M0: Pre-commit AbortSignal cancellation records status='cancelled' (NOT 'failed')!
    const abortCtrl = new AbortController();
    const cancelOrch = new TurnOrchestrator({
      project: proj,
      workspaceDir: ws,
      ledger,
      store,
      engine,
      session: makeFakeSession(),
      playtest: {
        suiteVersion: "1.0.0",
        async run({ signal }) {
          abortCtrl.abort();
          if (signal?.aborted) {
            const e = new Error("Playtest cancelled by AbortSignal");
            e.name = "AbortError";
            throw e;
          }
          return makeEvidence(sha256Hex("unused"), true, "1.0.0");
        },
      },
    });
    const pCancel = ledger.getProject(proj.projectId)!.pointers;
    const cancelRes = await cancelOrch.execute(
      {
        commandId: "cmd-m0-cancel",
        projectId: proj.projectId,
        expectedRevision: pCancel.previewRev!,
        expectedCasVersion: pCancel.casVersion,
        workerEpoch: pCancel.workerEpoch,
        kind: "edit",
        prompt: "Cancelled edit before commit",
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2026-11-28T03:03:00.000Z",
      },
      undefined,
      { signal: abortCtrl.signal },
    );
    expect(cancelRes.committed).toBe(false);
    expect(cancelRes.errorCode).toBe("TURN_CANCELLED");
    expect(ledger.getAttemptByCommandId("cmd-m0-cancel")?.status).toBe("cancelled");

    // Stage 1.5 M0 (P0-3): Aborting right before synchronous SQLite commit (during after_disk_flush)
    // MUST NOT commit into SQLite and MUST record status='cancelled'!
    const lateAbort = new AbortController();
    const lateCancelOrch = new TurnOrchestrator({
      project: proj,
      workspaceDir: ws,
      ledger,
      store,
      engine,
      session: makeFakeSession(),
      playtest: {
        suiteVersion: "1.0.0",
        async run({ artifact }) {
          return makeEvidence(artifact.artifactDigestHex, true, "1.0.0");
        },
      },
      onPhaseHook(phase) {
        if (phase === "after_disk_flush") {
          lateAbort.abort();
        }
      },
    });
    const pLate = ledger.getProject(proj.projectId)!.pointers;
    const lateRes = await lateCancelOrch.execute(
      {
        commandId: "cmd-m0-late-cancel",
        projectId: proj.projectId,
        expectedRevision: pLate.previewRev!,
        expectedCasVersion: pLate.casVersion,
        workerEpoch: pLate.workerEpoch,
        kind: "edit",
        prompt: "Cancelled right before SQLite commit",
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2026-11-28T03:04:00.000Z",
      },
      undefined,
      { signal: lateAbort.signal },
    );
    expect(lateRes.committed).toBe(false);
    expect(lateRes.errorCode).toBe("TURN_CANCELLED");
    expect(ledger.getAttemptByCommandId("cmd-m0-late-cancel")?.status).toBe("cancelled");
    expect(ledger.getProject(proj.projectId)!.pointers.previewRev).toBe(pLate.previewRev);

    // Stage 1.5 M0 (P1-2): Mapped Windows network drive AND unverifiable drive types fail closed!
    expect(() =>
      assertLocalNonNetworkRoot("Z:\\PressMake\\proj", {
        platform: "win32",
        probeDriveType: () => "remote",
      }),
    ).toThrow(/Mapped network drive/i);
    expect(() =>
      assertLocalNonNetworkRoot("Z:\\PressMake\\proj", {
        platform: "win32",
        probeDriveType: () => "unknown",
      }),
    ).toThrow(/Unable to verify local non-network drive type/i);
    expect(() =>
      assertLocalNonNetworkRoot("C:\\PressMake\\proj", {
        platform: "win32",
        probeDriveType: () => "local",
      }),
    ).not.toThrow();

    // Stage 1.5 M0 (P1-2): LocalCasStore.init() & LocalLedger MUST reject symlinks/junctions on CAS subdirs and SQLite WAL!
    const { mkdir: fsMkdir, symlink: fsSymlink } = await import("node:fs/promises");
    const symTestRoot = path.join(tempRoot, "symlink-cas-check");
    const outsideDir = path.join(tempRoot, "outside-target-dir");
    await fsMkdir(path.join(symTestRoot, "cas"), { recursive: true });
    await fsMkdir(outsideDir, { recursive: true });
    await fsSymlink(
      outsideDir,
      path.join(symTestRoot, "cas", "sources"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const badStore = new LocalCasStore(path.join(symTestRoot, "cas"));
    await expect(badStore.init()).rejects.toThrow(/symlink\/junction/i);

    const walSymDir = path.join(tempRoot, "symlink-wal-check");
    const outsideWal = path.join(tempRoot, "outside.wal");
    await fsMkdir(walSymDir, { recursive: true });
    await writeFile(outsideWal, "fake", "utf8");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sqlitePath = path.join(walSymDir, "ledger.sqlite");
      const link = sqlitePath + suffix;
      try {
        await fsSymlink(outsideWal, link, "file");
      } catch (err) {
        if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
        console.info(`Skipped Windows file symlink ${suffix}: EPERM; directory junction coverage remains required`);
        continue;
      }
      expect(() => new LocalLedger(sqlitePath)).toThrow(/symlink\/junction/i);
      await rm(link);
    }

    // Stage 1.5 M0 (P1-5): Rollback MUST verify target artifact integrity (not only source) before flipping pointer!
    // Remove BOTH the artifact copy and its backing CAS blob to test unrecoverable corruption.
    const v1Row = ledger.getRevision(proj.projectId, 1)!;
    const v1ArtIndex = path.join(store.artifactFilesDir(v1Row.artifactDigestHex), "index.html");
    const v1ArtBackup = await readFile(v1ArtIndex);
    const v1IndexHash = sha256Hex(v1ArtBackup);
    const v1IndexBlob = path.join(store.blobsDir, v1IndexHash.slice(0, 2), v1IndexHash);
    await rm(v1ArtIndex);
    await rm(v1IndexBlob, { force: true });
    try {
      const pBeforeCorruptRb = ledger.getProject(proj.projectId)!.pointers;
      // Ensure we are on rev >= 2 first, or test rollback target 1 from current rev
      if (pBeforeCorruptRb.previewRev && pBeforeCorruptRb.previewRev !== 1) {
        const corruptRbRes = await lateCancelOrch.execute({
          commandId: "cmd-m0-corrupt-rb",
          projectId: proj.projectId,
          expectedRevision: pBeforeCorruptRb.previewRev,
          expectedCasVersion: pBeforeCorruptRb.casVersion,
          workerEpoch: pBeforeCorruptRb.workerEpoch,
          kind: "rollback",
          rollbackTargetRevision: 1,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T03:05:00.000Z",
        });
        expect(corruptRbRes.committed).toBe(false);
        expect(ledger.getProject(proj.projectId)!.pointers.previewRev).toBe(pBeforeCorruptRb.previewRev);
      }
    } finally {
      await writeFile(v1IndexBlob, v1ArtBackup);
      await writeFile(v1ArtIndex, v1ArtBackup);
    }
  });

  it("supports M2 in-turn AI self-repair on build/playtest failure, structured violatedRuleIds, and aggregated cost summary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-m2-repair-"));
    try {
      const ws = path.join(root, "ws");
      const meta = path.join(ws, ".pressmake");
      await mkdir(ws, { recursive: true });
      const engine = makeFakeEngine();
      await engine.scaffold(ws, "sunlit-cove", "Repair Test");

      const store = new LocalCasStore(path.join(meta, "cas"));
      await store.init();
      const ledger = new LocalLedger(path.join(meta, "ledger.sqlite"));
      const project: ProjectMeta = {
        projectId: "proj-repair",
        name: "Repair Test",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: "2026-11-28T00:00:00.000Z",
      };
      ledger.createProject(project);

      let runCalls = 0;
      let snap: SessionSnapshot = {
        formatVersion: 1,
        adapterKind: "mock",
        provider: "openai",
        modelId: "gpt-4.1",
        headerJson: "{}",
        entriesJson: "[]",
        activeLeafId: null,
        savedAt: "2026-11-28T00:00:00.000Z",
      };
      const session: CodingSession = {
        adapterKind: "mock",
        async run(req) {
          runCalls++;
          if (req.command.kind === "edit" && req.command.prompt.includes("trigger-repair")) {
            if (!req.repairFeedback) {
              await writeFile(path.join(req.workspaceDir, "src", "main.ts"), "export const mode = 'SYNTAX_BROKEN';\n", "utf8");
            } else {
              expect(req.repairFeedback.stage).toBe("validation");
              expect(req.repairFeedback.round).toBe(1);
              await writeFile(path.join(req.workspaceDir, "src", "main.ts"), "export const mode = 'repaired-v2';\n", "utf8");
            }
          } else if (req.command.kind === "edit" && req.command.prompt.includes("delete-lock")) {
            const raw = JSON.parse(await readFile(path.join(req.workspaceDir, "design-constraints.json"), "utf8"));
            raw.lockedRules = [];
            await writeFile(path.join(req.workspaceDir, "design-constraints.json"), JSON.stringify(raw), "utf8");
          } else if (req.command.kind === "edit" && req.command.prompt.includes("add-unauth-lock")) {
            const raw = JSON.parse(await readFile(path.join(req.workspaceDir, "design-constraints.json"), "utf8"));
            raw.lockedRules.push({
              id: "ai-sneaky-rule",
              statement: "Unauthorized AI-injected lock",
              lockedAtRevision: 2,
              category: "rule",
            });
            await writeFile(path.join(req.workspaceDir, "design-constraints.json"), JSON.stringify(raw), "utf8");
          } else if (req.command.kind === "edit" && req.command.prompt.includes("always-broken")) {
            await writeFile(path.join(req.workspaceDir, "src", "main.ts"), "export const mode = 'SYNTAX_BROKEN';\n", "utf8");
          }
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: req.repairFeedback ? "Repaired syntax issue" : "Initial edit",
            inputTokens: 120,
            outputTokens: 60,
            costUsd: 0.003,
            provider: "openai",
            modelId: "gpt-4.1",
            snapshot: snap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return snap;
        },
        async restore(s) {
          snap = s;
        },
      };

      const orch = new TurnOrchestrator({
        project,
        workspaceDir: ws,
        ledger,
        store,
        engine,
        session,
        playtest: {
          suiteVersion: "1.0.0",
          async run({ artifact }) {
            return makeEvidence(artifact.artifactDigestHex, true);
          },
        },
      });

      const v1 = await orch.execute({
        commandId: "cmd-r-v1",
        projectId: project.projectId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        prompt: "Bootstrap v1",
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2026-11-28T00:00:01.000Z",
      });
      expect(v1.committed, v1.errorMessage).toBe(true);

      const events: string[] = [];
      const p1 = ledger.getProject(project.projectId)!.pointers;
      const v2 = await orch.execute(
        {
          commandId: "cmd-r-v2",
          projectId: project.projectId,
          expectedRevision: p1.previewRev!,
          expectedCasVersion: p1.casVersion,
          workerEpoch: p1.workerEpoch,
          kind: "edit",
          prompt: "trigger-repair",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T00:00:02.000Z",
        },
        (ev) => events.push(ev.type),
        { maxAiRepairRounds: 2 },
      );
      expect(v2.committed, v2.errorMessage).toBe(true);
      expect(v2.repairAttempts).toBe(1);
      expect(events).toContain("ai_repair_started");
      expect(v2.usage).toEqual({
        provider: "openai",
        modelId: "gpt-4.1",
        inputTokens: 240,
        outputTokens: 120,
        costUsd: 0.006,
      });
      expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toContain("repaired-v2");

      // Locked rules NEVER auto-repair and MUST return exact violatedRuleIds!
      const callsBeforeLock = runCalls;
      const p2 = ledger.getProject(project.projectId)!.pointers;
      const lockedFail = await orch.execute(
        {
          commandId: "cmd-r-lock",
          projectId: project.projectId,
          expectedRevision: p2.previewRev!,
          expectedCasVersion: p2.casVersion,
          workerEpoch: p2.workerEpoch,
          kind: "edit",
          prompt: "delete-lock",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T00:00:03.000Z",
        },
        undefined,
        { maxAiRepairRounds: 2 },
      );
      expect(lockedFail.committed).toBe(false);
      expect(lockedFail.errorCode).toBe("LOCKED_RULE_VIOLATION");
      expect(lockedFail.violatedRuleIds).toEqual(["rule-fixed-step"]);
      expect(runCalls).toBe(callsBeforeLock + 1);

      // AI attempting to silently ADD an unauthorized locked rule MUST ALSO be blocked!
      const p3 = ledger.getProject(project.projectId)!.pointers;
      const addLockFail = await orch.execute(
        {
          commandId: "cmd-r-add-lock",
          projectId: project.projectId,
          expectedRevision: p3.previewRev!,
          expectedCasVersion: p3.casVersion,
          workerEpoch: p3.workerEpoch,
          kind: "edit",
          prompt: "add-unauth-lock",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T00:00:04.000Z",
        },
        undefined,
        { maxAiRepairRounds: 2 },
      );
      expect(addLockFail.committed).toBe(false);
      expect(addLockFail.errorCode).toBe("LOCKED_RULE_VIOLATION");
      expect(addLockFail.violatedRuleIds).toEqual(["ai-sneaky-rule"]);

      // maxAiRepairRounds is hard-capped at 2 (so even passing 5 only invokes the model 1 + 2 = 3 times!)
      const callsBeforeCap = runCalls;
      const p4 = ledger.getProject(project.projectId)!.pointers;
      const cappedFail = await orch.execute(
        {
          commandId: "cmd-r-cap",
          projectId: project.projectId,
          expectedRevision: p4.previewRev!,
          expectedCasVersion: p4.casVersion,
          workerEpoch: p4.workerEpoch,
          kind: "edit",
          prompt: "always-broken",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T00:00:05.000Z",
        },
        undefined,
        { maxAiRepairRounds: 5 },
      );
      expect(cappedFail.committed).toBe(false);
      expect(runCalls).toBe(callsBeforeCap + 3);

      // Cross-project cost_ledger attribution MUST be rejected by composite FK / ownership check!
      ledger.createProject({ ...project, projectId: "proj-other", name: "Other Project" });
      expect(() =>
        ledger.recordCost({
          entryId: "cross-project-cost",
          projectId: "proj-other",
          attemptId: v2.attemptId,
          category: "llm",
          provider: "openai",
          model: "gpt-4.1",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0.001,
          succeeded: true,
          createdAt: "2026-11-28T00:00:06.000Z",
        }),
      ).toThrow(/does not belong|FOREIGN KEY/i);

      const costSummary = ledger.getProjectCostSummary(project.projectId);
      expect(costSummary.llmTurns).toBe(8);
      expect(costSummary.totalInputTokens).toBe(960);
      expect(costSummary.totalOutputTokens).toBe(480);
      ledger.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("M3.1: deduplicates unchanged large assets across 30 snapshots via CAS blobs, prunes cold/orphan objects safely, and supports project rename", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-m3-cas-gc-"));
    try {
      const ws = path.join(root, "ws");
      const casDir = path.join(root, "cas");
      await mkdir(path.join(ws, "assets"), { recursive: true });
      await mkdir(path.join(ws, "src"), { recursive: true });

      // Write a 256 KiB binary texture that stays unchanged across 30 code iterations!
      const bigAsset = Buffer.alloc(256 * 1024, 0x5a);
      await writeFile(path.join(ws, "assets", "big-texture.bin"), bigAsset);

      const store = new LocalCasStore(casDir);
      await store.init();
      const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
      const project: ProjectMeta = {
        projectId: "proj-cas-gc",
        name: "Before Rename",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: "2026-11-29T00:00:00.000Z",
      };
      ledger.createProject(project);

      const renamed = ledger.renameProject(project.projectId, "After Rename");
      expect(renamed.name).toBe("After Rename");
      expect(ledger.getProject(project.projectId)?.name).toBe("After Rename");

      const revs: string[] = [];
      for (let i = 1; i <= 30; i++) {
        await writeFile(path.join(ws, "src", "turn.ts"), `export const turn = ${i};\n`, "utf8");
        const snap = await store.snapshotSource(ws);
        revs.push(snap.sourceRev);
      }

      // Write 12 sealed artifacts sharing the same 256 KiB asset + 1 orphan source + 1 orphan evidence + 1 orphan candidate
      const artDigests: string[] = [];
      for (let i = 1; i <= 12; i++) {
        const outDir = path.join(root, `raw-out-${i}`);
        await mkdir(path.join(outDir, "assets"), { recursive: true });
        await writeFile(path.join(outDir, "index.html"), `<!doctype html><title>v${i}</title>`);
        await writeFile(path.join(outDir, "assets", "big-texture.bin"), bigAsset);
        const sealed = await store.sealBuiltOutput({
          rawOutDir: outDir,
          engineId: "phaser-2d",
          entry: "index.html",
          servingProfile: "standard-static",
          durationMs: 10,
        });
        artDigests.push(sealed.artifactDigestHex);
      }
      await writeFile(path.join(ws, "src", "orphan.ts"), "export const orphan = true;\n");
      const orphanSnap = await store.snapshotSource(ws);
      await store.saveEvidenceBundle(makeEvidence(artDigests[0]!, true));
      await store.writeCandidateAsset("cand-orphan", ".png", Buffer.alloc(4096, 0x33));

      const beforeUsage = await store.getStorageUsage();
      // 30 source snapshots + 12 artifacts sharing 256 KiB blob must stay WELL below 1.5 MiB (vs >10 MiB without dedup)!
      expect(beforeUsage.totalBytes).toBeLessThan(1_500_000);
      expect(beforeUsage.sourceSnapshotCount).toBe(31);
      expect(beforeUsage.artifactCount).toBe(12);

      // Prune keeping ALL 30 committed sources, ONLY the last 5 artifacts, and NO orphan evidence/candidates
      const policy = {
        protectedSourceRevs: new Set(revs),
        keepArtifactDigests: new Set(artDigests.slice(-5)),
        keepEvidenceIds: new Set<string>(),
        keepCandidateBasenames: new Set<string>(),
        minAgeMs: 0,
      };
      const usageWithPolicy = await store.getStorageUsage(policy);
      expect(usageWithPolicy.reclaimableBytes).toBeGreaterThan(0);

      const pruned = await store.pruneCache(policy);
      expect(pruned.removedSources).toBe(1);
      expect(pruned.removedArtifacts).toBe(7);
      expect(pruned.removedEvidence).toBe(1);
      expect(pruned.removedCandidates).toBe(1);
      expect(pruned.removedBlobs).toBeGreaterThanOrEqual(1);
      expect(await store.hasSealedArtifact(artDigests[0]!)).toBe(false);
      expect(await store.hasSealedArtifact(artDigests[11]!)).toBe(true);

      // Every single protected revision (including v1 and v30!) MUST still verify & restore cleanly!
      await store.verifySealedSource(revs[0]!);
      await store.verifySealedSource(revs[29]!);
      const restoreTarget = path.join(root, "restored-v1");
      await store.restoreSource(revs[0]!, restoreTarget);
      expect(await readFile(path.join(restoreTarget, "src", "turn.ts"), "utf8")).toBe("export const turn = 1;\n");
      expect((await readFile(path.join(restoreTarget, "assets", "big-texture.bin"))).equals(bigAsset)).toBe(true);
      await expect(store.verifySealedSource(orphanSnap.sourceRev)).rejects.toThrow();

      ledger.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("M3.1 regression: rejects/heals same-length corrupted CAS blobs on rebuild and fails closed when a surviving manifest is missing/corrupt during GC", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-m3-cas-integrity-"));
    try {
      const ws = path.join(root, "ws");
      const casDir = path.join(root, "cas");
      await mkdir(path.join(ws, "src"), { recursive: true });
      const store = new LocalCasStore(casDir);
      await store.init();

      await writeFile(path.join(ws, "src", "a.txt"), "hello-world-v1", "utf8");
      const snap1 = await store.snapshotSource(ws);
      await writeFile(path.join(ws, "src", "a.txt"), "hello-world-v2", "utf8");
      const snap2 = await store.snapshotSource(ws);

      // 1. Seal an artifact, prune it, corrupt the blob on disk with SAME-LENGTH garbage, then re-seal!
      const rawOut = path.join(root, "out");
      await mkdir(rawOut, { recursive: true });
      const htmlBytes = Buffer.from("<!doctype html><title>SameLenTest</title>", "utf8");
      const htmlDigest = sha256Hex(htmlBytes);
      await writeFile(path.join(rawOut, "index.html"), htmlBytes);
      const sealed1 = await store.sealBuiltOutput({
        rawOutDir: rawOut,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        durationMs: 5,
      });

      // Prune the artifact directory, then overwrite the blob with same-length garbage
      await rm(path.join(casDir, "artifacts", sealed1.artifactDigestHex), { recursive: true, force: true });
      const blobPath = path.join(casDir, "blobs", htmlDigest.slice(0, 2), htmlDigest);
      const garbageSameLen = Buffer.alloc(htmlBytes.byteLength, 0x78);
      expect(garbageSameLen.byteLength).toBe(htmlBytes.byteLength);
      await writeFile(blobPath, garbageSameLen);

      // Re-sealing MUST NOT accept the same-length corrupted blob; it must self-heal and verify clean!
      const sealed2 = await store.sealBuiltOutput({
        rawOutDir: rawOut,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        durationMs: 5,
        expectedArtifactDigestHex: sealed1.artifactDigestHex,
      });
      await store.verifySealedArtifact(sealed2.artifactDigestHex);
      expect((await readFile(path.join(sealed2.outDir, "index.html"))).equals(htmlBytes)).toBe(true);
      expect((await readFile(blobPath)).equals(htmlBytes)).toBe(true);

      // 2. Fail-closed GC: delete one surviving source-manifest.json and verify pruneCache deletes ZERO blobs
      //    so still-recoverable source blobs for snap1 stay intact!
      await rm(path.join(casDir, "sources", snap2.sourceRev, "source-manifest.json"), { force: true });
      const orphanBlobDigest = sha256Hex("orphan-blob-bytes");
      const orphanBlobPath = path.join(casDir, "blobs", orphanBlobDigest.slice(0, 2), orphanBlobDigest);
      await mkdir(path.dirname(orphanBlobPath), { recursive: true });
      await writeFile(orphanBlobPath, "orphan-blob-bytes", "utf8");

      const gc = await store.pruneCache({
        protectedSourceRevs: new Set([snap1.sourceRev, snap2.sourceRev]),
        keepArtifactDigests: new Set([sealed2.artifactDigestHex]),
        keepEvidenceIds: new Set<string>(),
        minAgeMs: 0,
      });
      expect(gc.removedBlobs).toBe(0);
      // Both snap1's blobs and snap2's blobs remain untouched on disk!
      await store.verifySealedSource(snap1.sourceRev);
      expect(await readFile(orphanBlobPath, "utf8")).toBe("orphan-blob-bytes");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("M3.1 Round 2 regressions: cross-process maintenance lease (P0-1), symlinked blob shard containment (P0-2), evidence attemptId frame retention (P1-1), self-healing existing snapshots & Godot artifact pinning (P1-2)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-m3-r2-core-"));
    const openLedgers: LocalLedger[] = [];
    try {
      const ws = path.join(root, "ws");
      const casDir = path.join(root, "cas");
      const dbPath = path.join(root, "ledger.sqlite");
      await mkdir(path.join(ws, "src"), { recursive: true });
      const store = new LocalCasStore(casDir);
      await store.init();

      const ledgerA = new LocalLedger(dbPath);
      const ledgerB = new LocalLedger(dbPath);
      openLedgers.push(ledgerA, ledgerB);
      const now = new Date().toISOString();
      const projectMeta: ProjectMeta = {
        projectId: "proj-r2-core",
        name: "R2 Core",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: now,
      };
      ledgerA.createProject(projectMeta);
      const epochA = ledgerA.bumpWorkerEpoch(projectMeta.projectId);

      // 1. P0-1: Maintenance lease held by ledgerA blocks concurrent attempt/maintenance/bumpWorkerEpoch on ledgerB!
      const lease = ledgerA.acquireMaintenanceLease(projectMeta.projectId, { expectedWorkerEpoch: epochA });
      expect(() =>
        ledgerB.acquireMaintenanceLease(projectMeta.projectId),
      ).toThrow(LedgerConflictError);
      expect(() =>
        ledgerB.bumpWorkerEpoch(projectMeta.projectId),
      ).toThrow(LedgerConflictError);
      expect(() =>
        ledgerB.beginOrReplayAttempt(
          {
            commandId: "cmd-blocked-during-maint",
            projectId: projectMeta.projectId,
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: epochA,
            kind: "create",
            prompt: "Blocked during GC",
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: now,
          },
          "att-blocked",
        ),
      ).toThrow(LedgerConflictError);
      expect(ledgerA.releaseMaintenanceLease(projectMeta.projectId, lease.leaseId)).toBe(true);
      // Stale workerEpoch is rejected after another worker bumps epoch
      const epochB = ledgerB.bumpWorkerEpoch(projectMeta.projectId);
      expect(() =>
        ledgerA.acquireMaintenanceLease(projectMeta.projectId, { expectedWorkerEpoch: epochA }),
      ).toThrow(LedgerConflictError);
      const leaseB = ledgerB.acquireMaintenanceLease(projectMeta.projectId, { expectedWorkerEpoch: epochB });
      expect(ledgerB.releaseMaintenanceLease(projectMeta.projectId, leaseB.leaseId)).toBe(true);

      // 2. P1-1: Evidence frame PNGs saved under `evidence/<attemptId>/` MUST survive pruneCache!
      await writeFile(path.join(ws, "src", "main.ts"), "export const v = 1;\n", "utf8");
      const snap1 = await store.snapshotSource(ws);
      const rawOut = path.join(root, "raw-out");
      await mkdir(rawOut, { recursive: true });
      const htmlBuf = Buffer.from("<!doctype html><title>R2</title>", "utf8");
      await writeFile(path.join(rawOut, "index.html"), htmlBuf);
      const sealed1 = await store.sealBuiltOutput({
        rawOutDir: rawOut,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        durationMs: 2,
      });

      const attId = "att-v1-frames";
      const frameDir = path.join(casDir, "evidence", attId);
      await mkdir(frameDir, { recursive: true });
      const framePath = path.join(frameDir, "01-desktop-menu.png");
      await writeFile(framePath, makeRealValidPng(4, 4));
      const baseEv = makeEvidence(sealed1.artifactDigestHex, true, "playtest-suite@1.0.0");
      const ev: PlaytestEvidence = {
        ...baseEv,
        assertions: baseEv.assertions.map((a, idx) => (idx === 0 ? { ...a, screenshotPath: framePath } : a)),
        contactSheetPaths: [framePath],
      };
      await store.saveEvidenceBundle(ev);

      const engine = makeFakeEngine();
      const session = makeFakeSession();
      ledgerB.registerProjectPolicy(projectMeta.projectId, engine.playtestProfile(projectMeta), "playtest-suite@1.0.0");
      ledgerB.beginOrReplayAttempt(
        {
          commandId: "cmd-v1-frames",
          projectId: projectMeta.projectId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: epochB,
          kind: "create",
          prompt: "v1",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: now,
        },
        attId,
      );
      ledgerB.recordAttemptBuildCandidate({
        projectId: projectMeta.projectId,
        attemptId: attId,
        expectedWorkerEpoch: epochB,
        sourceRev: snap1.sourceRev,
        artifactDigestHex: sealed1.artifactDigestHex,
        seed: ev.seed,
        startSceneId: ev.startSceneId,
      });
      ledgerB.commitVerifiedRevision({
        projectId: projectMeta.projectId,
        attemptId: attId,
        commandId: "cmd-v1-frames",
        expectedRevision: 0,
        expectedWorkerEpoch: epochB,
        expectedCasVersion: 0,
        sourceRev: snap1.sourceRev,
        artifactDigestHex: sealed1.artifactDigestHex,
        artifactDigestLabel: sealed1.artifactDigestLabel,
        summary: "v1",
        evidence: ev,
        sessionSnapshot: await session.exportSnapshot(),
      });
      ledgerB.completeWorkspaceSync({
        projectId: projectMeta.projectId,
        attemptId: attId,
        expectedWorkerEpoch: epochB,
        expectedCasVersion: 1,
      });

      const refs = ledgerB.collectCasRetentionRefs(projectMeta.projectId, 1);
      expect(refs.keepEvidenceIds.has(ev.evidenceId)).toBe(true);
      expect(refs.keepEvidenceIds.has(attId)).toBe(true);
      await store.pruneCache({ ...refs, minAgeMs: 0 });
      expect((await readFile(framePath)).byteLength).toBeGreaterThan(0);

      // 3. P1-2: Self-healing corrupted blobs on EXISTING snapshotSource & EXISTING sealBuiltOutput!
      const mainBytes = Buffer.from("export const v = 1;\n", "utf8");
      const mainDigest = sha256Hex(mainBytes);
      const mainBlobPath = path.join(casDir, "blobs", mainDigest.slice(0, 2), mainDigest);
      await writeFile(mainBlobPath, Buffer.alloc(mainBytes.byteLength, 0x58));
      const rehealedSnap = await store.snapshotSource(ws);
      expect(rehealedSnap.sourceRev).toBe(snap1.sourceRev);
      await store.verifySealedSource(snap1.sourceRev);
      expect((await readFile(mainBlobPath)).equals(mainBytes)).toBe(true);

      // Corrupt existing sealed artifact file directly and verify sealBuiltOutput atomically replaces it
      const sealedHtmlPath = path.join(sealed1.outDir, "index.html");
      await writeFile(sealedHtmlPath, Buffer.alloc(htmlBuf.byteLength, 0x59));
      const rehealedArt = await store.sealBuiltOutput({
        rawOutDir: rawOut,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        durationMs: 2,
        expectedArtifactDigestHex: sealed1.artifactDigestHex,
      });
      await store.verifySealedArtifact(rehealedArt.artifactDigestHex);
      expect((await readFile(path.join(rehealedArt.outDir, "index.html"))).equals(htmlBuf)).toBe(true);

      // 4. P1-2 (Godot pinning): godot-4 projects pin ALL committed revision artifacts!
      const godotDb = new LocalLedger(path.join(root, "godot-ledger.sqlite"));
      openLedgers.push(godotDb);
      const godotMeta: ProjectMeta = {
        ...projectMeta,
        projectId: "proj-godot-pin",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
      };
      godotDb.createProject(godotMeta);
      const gEpoch = godotDb.bumpWorkerEpoch(godotMeta.projectId);
      godotDb.registerProjectPolicy(godotMeta.projectId, engine.playtestProfile(godotMeta), "playtest-suite@1.0.0");
      for (let r = 1; r <= 3; r++) {
        const gRaw = path.join(root, `g-raw-${r}`);
        await mkdir(gRaw, { recursive: true });
        await writeFile(path.join(gRaw, "index.html"), `<!doctype html><title>G${r}</title>`, "utf8");
        const gArt = await store.sealBuiltOutput({
          rawOutDir: gRaw,
          engineId: "godot-4",
          entry: "index.html",
          servingProfile: "standard-static",
          durationMs: 1,
        });
        const gBaseEv = makeEvidence(gArt.artifactDigestHex, true, "playtest-suite@1.0.0");
        const gEv: PlaytestEvidence = {
          ...gBaseEv,
          assertions: gBaseEv.assertions.map((a, idx) => (idx === 0 ? { ...a, screenshotPath: framePath } : a)),
          contactSheetPaths: [framePath],
        };
        await store.saveEvidenceBundle(gEv);
        const gAtt = `att-g-${r}`;
        const gCmd: TurnCommand =
          r === 1
            ? {
                commandId: `cmd-g-${r}`,
                projectId: godotMeta.projectId,
                expectedRevision: 0,
                expectedCasVersion: 0,
                workerEpoch: gEpoch,
                kind: "create",
                prompt: `g${r}`,
                expiresAt: "2099-01-01T00:00:00.000Z",
                createdAt: now,
              }
            : {
                commandId: `cmd-g-${r}`,
                projectId: godotMeta.projectId,
                expectedRevision: r - 1,
                expectedCasVersion: r - 1,
                workerEpoch: gEpoch,
                kind: "edit",
                prompt: `g${r}`,
                expiresAt: "2099-01-01T00:00:00.000Z",
                createdAt: now,
              };
        godotDb.beginOrReplayAttempt(gCmd, gAtt);
        godotDb.recordAttemptBuildCandidate({
          projectId: godotMeta.projectId,
          attemptId: gAtt,
          expectedWorkerEpoch: gEpoch,
          sourceRev: snap1.sourceRev,
          artifactDigestHex: gArt.artifactDigestHex,
          seed: gEv.seed,
          startSceneId: gEv.startSceneId,
        });
        godotDb.commitVerifiedRevision({
          projectId: godotMeta.projectId,
          attemptId: gAtt,
          commandId: `cmd-g-${r}`,
          expectedRevision: r - 1,
          expectedWorkerEpoch: gEpoch,
          expectedCasVersion: r - 1,
          sourceRev: snap1.sourceRev,
          artifactDigestHex: gArt.artifactDigestHex,
          artifactDigestLabel: gArt.artifactDigestLabel,
          summary: `g${r}`,
          evidence: gEv,
          sessionSnapshot: await session.exportSnapshot(),
        });
        godotDb.completeWorkspaceSync({
          projectId: godotMeta.projectId,
          attemptId: gAtt,
          expectedWorkerEpoch: gEpoch,
          expectedCasVersion: r,
        });
      }
      const godotRefs = godotDb.collectCasRetentionRefs(godotMeta.projectId, 1);
      expect(godotRefs.keepArtifactDigests.size).toBe(3);
      godotDb.close();

      // 5. P0-2: Symlink/junction blob shard pointing outside CAS MUST abort pruneCache without touching external files!
      const externalDir = path.join(root, "sibling-outside");
      await mkdir(externalDir, { recursive: true });
      const victimFile = path.join(externalDir, "0000000000000000000000000000000000000000000000000000000000000000");
      await writeFile(victimFile, "DO-NOT-DELETE", "utf8");
      const evilShard = path.join(casDir, "blobs", "zz");
      await symlink(externalDir, evilShard, process.platform === "win32" ? "junction" : "dir");

      await expect(store.pruneCache({ ...refs, minAgeMs: 0 })).rejects.toThrow(SandboxViolationError);
      expect(await readFile(victimFile, "utf8")).toBe("DO-NOT-DELETE");
      await rm(evilShard, { recursive: true, force: true });

      // 6. P1-1: Nested symlink inside a KEPT evidence directory aborts pruneCache BEFORE deleting other orphan evidence!
      const orphanEvDir = path.join(casDir, "evidence", "orphan-must-survive-on-abort");
      await mkdir(orphanEvDir, { recursive: true });
      await writeFile(path.join(orphanEvDir, "evidence.json"), "{}", "utf8");
      const nestedLinkParent = path.join(frameDir, "nested");
      await mkdir(nestedLinkParent, { recursive: true });
      await symlink(
        externalDir,
        path.join(nestedLinkParent, "evil-nested"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await expect(store.pruneCache({ ...refs, minAgeMs: 0 })).rejects.toThrow(SandboxViolationError);
      expect(await readFile(path.join(orphanEvDir, "evidence.json"), "utf8")).toBe("{}");
      await rm(nestedLinkParent, { recursive: true, force: true });

      // 7. P1-2: Relative `evidence/<dir>/frame.png` extracts `<dir>` (NOT "evidence") so GC preserves migrated frames!
      expect(extractEvidenceRetentionTopDir("evidence/migrated-frames-1/01-desktop.png")).toBe("migrated-frames-1");
      expect(extractEvidenceRetentionTopDir("/moved/proj/.pressmake/cas/evidence/att-legacy/02.png")).toBe("att-legacy");

      // 8. P1-3: repairSealedArtifactFromBlobs atomically heals corrupted sealed file when blobs remain intact!
      // Unlink first so overwriting the sealed file does NOT mutate the shared hardlinked CAS blob inode.
      const sealedFilePath = path.join(rehealedArt.outDir, "index.html");
      await rm(sealedFilePath);
      await writeFile(sealedFilePath, Buffer.from("CORRUPT", "utf8"));
      await expect(store.verifySealedArtifact(rehealedArt.artifactDigestHex)).rejects.toThrow();
      const healedFromBlob = await store.repairSealedArtifactFromBlobs(rehealedArt.artifactDigestHex);
      expect((await readFile(path.join(healedFromBlob.filesDir, "index.html"))).equals(htmlBuf)).toBe(true);

      // The legacy profile can only change via the lease-bound upgrade transaction.
      const legacyDb = new LocalLedger(path.join(root, "legacy-godot-policy.sqlite"));
      openLedgers.push(legacyDb);
      const legacyMeta: ProjectMeta = {
        ...projectMeta,
        projectId: "proj-legacy-godot",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
      };
      const legacyProfile: PlaytestProfile = {
        engineId: "godot-4",
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        bootTimeoutMs: 25_000,
        requiresWebGL: false,
        requiresPressMakeHook: false,
        allowSmokePromotion: true,
        mandatoryAssertions: ["boot_no_errors", "no_horizontal_overflow"],
        defaultSeed: 42,
        defaultSceneId: "main",
      };
      const strictProfile: PlaytestProfile = {
        ...legacyProfile,
        requiresWebGL: true,
        requiresPressMakeHook: true,
        allowSmokePromotion: false,
        mandatoryAssertions: [...legacyProfile.mandatoryAssertions, "real_input_moves_player"],
        defaultSceneId: "lantern-main",
      };
      const expectedSuiteVersion = "1.0.0";
      legacyDb.createProject(legacyMeta, { profile: legacyProfile, expectedSuiteVersion });
      legacyDb.setProjectBaseline(legacyMeta.projectId, snap1.sourceRev, await session.exportSnapshot());
      expect(() =>
        legacyDb.registerProjectPolicy(legacyMeta.projectId, strictProfile, expectedSuiteVersion),
      ).toThrow(PromotionGateError);

      const migrationLease = legacyDb.acquireMaintenanceLease(legacyMeta.projectId);
      try {
        const upgrade = (profile: PlaytestProfile, baselineSourceRev?: string, suite = expectedSuiteVersion) =>
          legacyDb.upgradeLegacyGodotPolicy({
            projectId: legacyMeta.projectId,
            policy: { profile, expectedSuiteVersion: suite },
            lease: migrationLease,
            ...(baselineSourceRev ? { baselineSourceRev } : {}),
          });
        const mobile = strictProfile.viewports[1]!;
        const weakened: PlaytestProfile[] = [
          { ...strictProfile, waivedConsolePatterns: ["Script error"] },
          { ...strictProfile, viewports: [{ ...mobile, isMobile: false }, strictProfile.viewports[0]!] },
          { ...strictProfile, viewports: [{ ...mobile, hasTouch: false }, strictProfile.viewports[0]!] },
          { ...strictProfile, viewports: [{ ...mobile, width: 320 }, strictProfile.viewports[0]!] },
          { ...strictProfile, viewports: [strictProfile.viewports[0]!] },
          { ...strictProfile, mandatoryAssertions: ["boot_no_errors", "boot_no_errors", "real_input_moves_player"] },
          { ...strictProfile, bootTimeoutMs: 30_000 },
        ];
        for (const profile of weakened) {
          expect(() => upgrade(profile, snap1.sourceRev)).toThrow(PromotionGateError);
        }
        expect(() => upgrade(strictProfile, snap1.sourceRev, "2.0.0")).toThrow(PromotionGateError);
        expect(() => upgrade(strictProfile)).toThrow(LedgerConflictError);
        expect(legacyDb.getProjectPolicy(legacyMeta.projectId)?.profile).toEqual({ ...legacyProfile, gameplayMode: "action" });
        expect(legacyDb.getProjectSyncState(legacyMeta.projectId)?.baselineSourceRev).toBe(snap1.sourceRev);

        await writeFile(path.join(ws, "src", "main.ts"), "export const migrated = true;");
        const migrated = await store.snapshotSource(ws);
        upgrade(strictProfile, migrated.sourceRev);
        expect(legacyDb.getProjectPolicy(legacyMeta.projectId)?.profile).toEqual({ ...strictProfile, gameplayMode: "action" });
        expect(legacyDb.getProjectSyncState(legacyMeta.projectId)?.baselineSourceRev).toBe(migrated.sourceRev);
        expect(() => upgrade(legacyProfile, snap1.sourceRev)).toThrow(PromotionGateError);
      } finally {
        legacyDb.releaseMaintenanceLease(legacyMeta.projectId, migrationLease.leaseId);
      }
    } finally {
      for (const db of openLedgers) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preflights every restored file before changing the workspace and cleans failed external staging", async () => {
    const root = await makeTempDir();
    const source = path.join(root, "source");
    const workspace = path.join(root, "workspace");
    const external = path.join(root, "candidate-staging");
    const store = new LocalCasStore(path.join(root, "cas"));
    try {
      await mkdir(path.join(source, "src", "..art"), { recursive: true });
      await mkdir(path.join(workspace, "src", ".git"), { recursive: true });
      await writeFile(path.join(source, "..sprite.txt"), "snapshot sprite");
      await writeFile(path.join(source, "src", "..art", "title.txt"), "snapshot art");
      await writeFile(path.join(source, "zzz-second.txt"), "second file");
      await writeFile(path.join(workspace, "keep-original.txt"), "old user edit");
      await writeFile(path.join(workspace, "src", ".git", "keep"), "ignored nested data");
      await store.init();
      const { sourceRev } = await store.snapshotSource(source);
      await expect(store.assertSourceRecoverable(sourceRev)).resolves.toBeUndefined();
      const verified = await store.verifySealedSource(sourceRev);
      const entry = verified.files.find((file) => file.path === "zzz-second.txt")!;
      const blob = path.join(store.blobsDir, entry.sha256Hex.slice(0, 2), entry.sha256Hex);
      const temporaryBlob = path.join(root, "away.blob");
      const realVerify = store.verifySealedSource.bind(store);
      const withMissingBlob = async (operation: () => Promise<unknown>) => {
        const spy = vi.spyOn(store, "verifySealedSource").mockImplementationOnce(async (revision) => {
          const manifest = await realVerify(revision);
          await rename(blob, temporaryBlob);
          return manifest;
        });
        try {
          await expect(operation()).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          spy.mockRestore();
          await rename(temporaryBlob, blob);
        }
      };
      await withMissingBlob(() => store.restoreSource(sourceRev, workspace));
      expect((await readdir(workspace)).sort()).toEqual(["keep-original.txt", "src"]);
      expect(await readFile(path.join(workspace, "keep-original.txt"), "utf8")).toBe("old user edit");

      await withMissingBlob(() => store.createIsolatedStagingFromSourceRev(sourceRev, { externalBaseDir: external }));
      expect(await readdir(external)).toEqual([]);

      const bad = path.join(workspace, "zzz-symlink");
      await symlink(source, bad, process.platform === "win32" ? "junction" : "dir");
      await expect(store.restoreSource(sourceRev, workspace)).rejects.toThrow(/symlink/i);
      expect(await readFile(path.join(workspace, "keep-original.txt"), "utf8")).toBe("old user edit");
      await rm(bad, { force: true });
      await store.restoreSource(sourceRev, workspace);
      await expect(store.verifyWorkspaceMatchesSourceRev(workspace, sourceRev)).resolves.toBeUndefined();
      expect(await createRestrictedWorkspaceOps(workspace).readText("..sprite.txt")).toBe("snapshot sprite");
      expect(await createRestrictedWorkspaceOps(workspace).readText("src/..art/title.txt")).toBe("snapshot art");
      expect(await readFile(path.join(workspace, "src", ".git", "keep"), "utf8")).toBe("ignored nested data");
      await expect(resolveWorkspacePath(workspace, "src/../secret")).rejects.toThrow(SandboxViolationError);

      const live = await store.createIsolatedStagingFromSourceRev(sourceRev, { externalBaseDir: external });
      const legacy = path.join(external, "run-stale");
      const fresh = path.join(external, "run-fresh");
      const other = path.join(external, "unrelated");
      await Promise.all([mkdir(legacy), mkdir(fresh), mkdir(other)]);
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await Promise.all([legacy, other, path.dirname(live.stagingWorkspace)].map((dir) => utimes(dir, old, old)));
      await pruneOrphanedExternalStaging(external);
      await expect(lstat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(fresh)).resolves.toBeDefined();
      await expect(lstat(other)).resolves.toBeDefined();
      await expect(lstat(live.stagingWorkspace)).resolves.toBeDefined();
      await live.cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads bounded screenshots from both evidence path formats and refuses linked or sibling evidence", async () => {
    const root = await makeTempDir();
    try {
      const current = path.join(root, "evidence", "attempt");
      const sibling = path.join(root, "evidence", "other");
      await mkdir(path.join(current, "frames"), { recursive: true });
      await mkdir(sibling, { recursive: true });
      const desktop = makeRealValidPng(16, 16);
      const mobile = makeRealValidPng(8, 8);
      await writeFile(path.join(sibling, "other.png"), desktop);
      await symlink(sibling, path.join(current, "alias"), process.platform === "win32" ? "junction" : "dir");
      await writeFile(path.join(current, "oversize.png"), desktop);
      await truncate(path.join(current, "oversize.png"), 1_500_001);
      await writeFile(path.join(current, "frames", "desktop.png"), desktop);
      await writeFile(path.join(current, "frames", "mobile.png"), mobile);
      const evidence = makeEvidence("a".repeat(64), false);
      evidence.contactSheetPaths = [
        "alias/other.png", "evidence/other/other.png", "oversize.png",
        "frames/desktop.png", "evidence/attempt/frames/mobile.png",
      ];
      expect(await readPlaytestScreenshotDataUrls(evidence, current, root)).toEqual(
        [desktop, mobile].map((buffer) => `data:image/png;base64,${buffer.toString("base64")}`),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attaches gameplay from both viewports and puts a failed assertion screenshot first", async () => {
    const root = await makeTempDir();
    try {
      const evidence = makeEvidence("a".repeat(64), true);
      const sizes = ["desktop", "mobile"].flatMap(viewport => ["menu", "playing", "action", "restart"].map(phase => viewport + "-" + phase + ".png"));
      const bytes = sizes.map((_, i) => makeRealValidPng(10+i, 12));
      await Promise.all(sizes.map((name,i) => writeFile(path.join(root, name), bytes[i]!)));
      evidence.assertions = [];
      evidence.contactSheetPaths = sizes;
      const urls = bytes.map(frame => "data:image/png;base64," + frame.toString("base64"));
      expect(new Set(await readPlaytestScreenshotDataUrls(evidence,root))).toEqual(new Set([urls[1],urls[2],urls[5],urls[6]]));
      evidence.assertions.push({ id:"restart", name:"Reset", mandatory:true, passed:false, viewportId:"mobile", screenshotPath:sizes[7]! });
      const failure = await readPlaytestScreenshotDataUrls(evidence, root);
      expect(failure[0]).toBe(urls[7]);
      expect(failure).toContain(urls[1]);
      expect(failure).toHaveLength(4);
    } finally { await rm(root, { recursive:true, force:true }); }
  });

  it("M3.3: streams >64 MiB binary assets with O(1) CAS, APFS CoW staging, cache filtering, and multimodal repair feedback", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "ws-large");
    const casDir = path.join(root, "cas");
    const externalBase = path.join(root, "external-staging");
    const restoreDir = path.join(root, "restored");
    try {
      await mkdir(path.join(ws, "assets"), { recursive: true });
      await mkdir(path.join(ws, "src"), { recursive: true });
      await mkdir(path.join(ws, ".godot", "imported"), { recursive: true });
      await mkdir(path.join(ws, "Library"), { recursive: true });
      await mkdir(path.join(ws, "Temp"), { recursive: true });
      await mkdir(path.join(ws, "src", "Obj"), { recursive: true });
      await mkdir(path.join(ws, "src", "Library"), { recursive: true });
      await mkdir(path.join(ws, "Logs"), { recursive: true });

      // 68 MiB synthetic GLB (> old 64 MiB binary restore cap!) + .uid/.meta preserved + engine caches excluded
      const bigGlbPath = path.join(ws, "assets", "boss.glb");
      const chunk = Buffer.alloc(1024 * 1024, 0x42);
      chunk.write("glTF", 0, "ascii");
      const bigParts: Buffer[] = [];
      for (let i = 0; i < 68; i++) {
        const b = Buffer.from(chunk);
        b[16] = i & 0xff;
        bigParts.push(b);
      }
      await writeFile(bigGlbPath, Buffer.concat(bigParts));
      const expectedGlbHash = await sha256FileStreaming(bigGlbPath);

      await writeFile(path.join(ws, "assets", "boss.glb.uid"), "uid://boss_model_01\n", "utf8");
      await writeFile(path.join(ws, "assets", "boss.glb.meta"), "guid: abc123\n", "utf8");
      await writeFile(path.join(ws, "src", "main.ts"), "export const v = 1;\n", "utf8");
      await writeFile(path.join(ws, ".godot", "imported", "cached.scn"), "cache", "utf8");
      await writeFile(path.join(ws, "Library", "artifact.bin"), "unity-cache", "utf8");
      await writeFile(path.join(ws, "Temp", "scratch.dat"), "temp", "utf8");
      await writeFile(path.join(ws, "src", "Obj", "enemy.txt"), "game object asset", "utf8");
      await writeFile(path.join(ws, "src", "Library", "game.ts"), "export const game = true;", "utf8");
      await writeFile(path.join(ws, "Logs", "run.log"), "log", "utf8");

      const store = new LocalCasStore(casDir);
      await store.init();
      const snap = await store.snapshotSource(ws);
      const manifest = await store.verifySealedSource(snap.sourceRev);
      const byPath = new Map(manifest.files.map((f) => [f.path, f]));

      expect(byPath.get("assets/boss.glb")?.bytes).toBe(68 * 1024 * 1024);
      expect(byPath.get("assets/boss.glb")?.sha256Hex).toBe(expectedGlbHash.sha256Hex);
      expect(byPath.get("assets/boss.glb.uid")).toBeDefined();
      expect(byPath.get("assets/boss.glb.meta")).toBeDefined();
      expect(manifest.files.some((f) => f.path.startsWith(".godot/"))).toBe(false);
      expect(byPath.has("Library/artifact.bin")).toBe(true);
      expect(byPath.has("Temp/scratch.dat")).toBe(true);
      expect(byPath.has("src/Obj/enemy.txt")).toBe(true);
      expect(byPath.has("src/Library/game.ts")).toBe(true);
      expect(byPath.has("Logs/run.log")).toBe(true);

      // Verify & restore >64 MiB binary cleanly!
      await store.verifySealedSource(snap.sourceRev);
      await store.assertSourceRecoverable(snap.sourceRev);
      await store.restoreSource(snap.sourceRev, restoreDir);
      expect((await sha256FileStreaming(path.join(restoreDir, "assets", "boss.glb"))).sha256Hex).toBe(
        expectedGlbHash.sha256Hex,
      );

      // Single-materialize external staging + APFS CoW isolation check!
      const staging = await store.createIsolatedStagingFromSourceRev(snap.sourceRev, {
        externalBaseDir: externalBase,
      });
      try {
        const realExternalBase = await realpath(externalBase);
        expect(staging.stagingWorkspace.startsWith(realExternalBase)).toBe(true);
        expect(staging.privateTmpDir.startsWith(realExternalBase)).toBe(true);
        if (process.platform === "darwin") {
          expect(staging.materializationMode).toBe("cow");
        }
        // Mutating staged file MUST NOT mutate CAS blob!
        await writeFile(path.join(staging.stagingWorkspace, "assets", "boss.glb"), "mutated-candidate", "utf8");
        await store.verifySealedSource(snap.sourceRev);
      } finally {
        await staging.cleanup();
      }

      // Multimodal repairFeedback: failed Playtest attaches keyframe PNG data URL + seed + startSceneId!
      const projDir = path.join(root, "proj-mm");
      await mkdir(path.join(projDir, ".pressmake"), { recursive: true });
      const engine = makeFakeEngine();
      await engine.scaffold(projDir, "sunlit-cove", "Multimodal Repair");
      const pStore = new LocalCasStore(path.join(projDir, ".pressmake", "cas"));
      await pStore.init();
      const ledger = new LocalLedger(path.join(projDir, ".pressmake", "ledger.sqlite"));
      const meta: ProjectMeta = {
        projectId: "proj-mm-repair",
        name: "Multimodal Repair",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      };
      const profile = engine.playtestProfile(meta);
      ledger.createProject(meta, { profile, expectedSuiteVersion: "1.0.0" });
      const baseSnap = await pStore.snapshotSource(projDir);
      const fakePng = makeRealValidPng(16, 16);

      const receivedFeedbacks: CodingRunRequest["repairFeedback"][] = [];
      const nextRevisions: Array<number | undefined> = [];
      const repairSession: CodingSession = {
        adapterKind: "codex-cli",
        async run(req) {
          if (req.command.kind === "edit") {
            nextRevisions.push(req.nextRevision);
            receivedFeedbacks.push(req.repairFeedback);
            await writeFile(
              path.join(req.workspaceDir, "src", "main.ts"),
              `export const ok = ${req.repairFeedback ? "true" : "false"};\n`,
              "utf8",
            );
          }
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: req.repairFeedback ? "Fixed using screenshot" : "First try",
            provider: "fake",
            modelId: "fake-v1",
            inputTokens: 100,
            cachedInputTokens: 60,
            outputTokens: 30,
            costUsd: 0.001,
            snapshot: {
              formatVersion: 1,
              adapterKind: "codex-cli",
              provider: "fake",
              modelId: "fake-v1",
              cliSessionId: "fake-thread",
              restoreCapability: "full",
              payloadJson: JSON.stringify({ revision: (req.baseRevision ?? 0) + 1 }),
              activeLeafId: null,
              savedAt: new Date().toISOString(),
            },
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async restore() {},
        async exportSnapshot() {
          return {
            formatVersion: 1,
            adapterKind: "mock",
            provider: "fake",
            modelId: "fake-v1",
            headerJson: "{}",
            entriesJson: "[]",
            activeLeafId: null,
            savedAt: new Date().toISOString(),
          };
        },
      };
      ledger.setProjectBaseline(meta.projectId, baseSnap.sourceRev, await repairSession.exportSnapshot());

      let editPtCalls = 0;
      const playtest: PlaytestExecutor = {
        suiteVersion: "1.0.0",
        async run(opts) {
          await mkdir(path.join(opts.evidenceOutputDir, "frames"), { recursive: true });
          const frame = path.join(opts.evidenceOutputDir, "frames", "desktop.png");
          const shotRel = path.relative(opts.evidenceBaseDir!, frame).split(path.sep).join("/");
          await writeFile(frame, fakePng);
          const isFailEdit = editPtCalls === 1;
          const ev = makeEvidence(opts.artifact.artifactDigestHex, !isFailEdit);
          ev.contactSheetPaths = [shotRel];
          ev.assertions = ev.assertions.map((assertion) => ({ ...assertion, screenshotPath: shotRel }));
          if (isFailEdit) {
            ev.assertions = [
              {
                id: "real_input_moves_player",
                viewportId: "desktop",
                name: "real_input_moves_player",
                mandatory: true,
                passed: false,
                message: "Player stuck at wall",
                screenshotPath: shotRel,
              },
            ];
          }
          editPtCalls++;
          return ev;
        },
      };

      const orch = new TurnOrchestrator({
        project: meta,
        workspaceDir: projDir,
        ledger,
        store: pStore,
        engine,
        playtest,
        session: repairSession,
        externalStagingBaseDir: externalBase,
      });
      const v1 = await orch.execute({
        commandId: "cmd-mm-v1",
        projectId: meta.projectId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: 1,
        kind: "create",
        prompt: "Bootstrap v1",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(v1.committed, v1.errorMessage).toBe(true);
      const p1 = ledger.getProject(meta.projectId)!.pointers;
      const turnRes = await orch.execute(
        {
          commandId: "cmd-mm-1",
          projectId: meta.projectId,
          expectedRevision: p1.previewRev!,
          expectedCasVersion: p1.casVersion,
          workerEpoch: p1.workerEpoch,
          kind: "edit",
          prompt: "Fix player collision",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        undefined,
        { maxAiRepairRounds: 1 },
      );
      expect(turnRes.committed, turnRes.errorMessage).toBe(true);
      expect(turnRes.repairAttempts).toBe(1);
      expect(receivedFeedbacks.length).toBe(2);
      expect(receivedFeedbacks[1]?.stage).toBe("playtest");
      expect(receivedFeedbacks[1]?.screenshotDataUrls?.length).toBe(1);
      const commandFields = (id: string) => {
        const pointers = ledger.getProject(meta.projectId)!.pointers;
        return {
          commandId: id, projectId: meta.projectId, expectedRevision: pointers.previewRev!,
          expectedCasVersion: pointers.casVersion, workerEpoch: pointers.workerEpoch,
          createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      };
      try {
        for (const revision of [3, 4]) {
          const committed = await orch.execute({
            ...commandFields(`commit-${revision}`), kind: "edit", prompt: `Edit v${revision}`,
          });
          expect(committed.revision?.revision).toBe(revision);
        }
        const rolledBack = await orch.execute({
          ...commandFields("rollback-to-2"), kind: "rollback", rollbackTargetRevision: 2,
        });
        expect(rolledBack.revision?.revision).toBe(2);
        const committed = await orch.execute({ ...commandFields("commit-5"), kind: "edit", prompt: "Edit after rollback" });
        expect(committed.revision).toMatchObject({ revision: 5, parentRevision: 2 });
        expect(nextRevisions.at(-1)).toBe(5);
        const snapshot = ledger.getSessionSnapshot(meta.projectId, 5);
        expect(snapshot?.adapterKind === "codex-cli" && JSON.parse(snapshot.payloadJson).revision).toBe(5);
        const sqlite = new DatabaseSync(path.join(projDir, ".pressmake", "ledger.sqlite"), { readOnly: true });
        try {
          const row = sqlite.prepare("SELECT snapshot_json FROM session_snapshots WHERE project_id = ? AND revision = 5")
            .get(meta.projectId) as { snapshot_json: string };
          expect(JSON.parse(JSON.parse(row.snapshot_json).payloadJson).revision).toBe(5);
        } finally {
          sqlite.close();
        }
      } finally {
        ledger.close();
      }

      expect(receivedFeedbacks[1]?.screenshotDataUrls?.[0]?.startsWith("data:image/png;base64,")).toBe(true);
      expect(receivedFeedbacks[1]?.seed).toBe(profile.defaultSeed);
      expect(receivedFeedbacks[1]?.startSceneId).toBe(profile.defaultSceneId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("M5: readPlaytestFailedFrames prioritizes desktop and mobile frames (up to 4) and enforces sandbox bounds", async () => {
    const root = await makeTempDir();
    try {
      const current = path.join(root, "evidence", "attempt-m5");
      const sibling = path.join(root, "evidence", "other");
      await mkdir(path.join(current, "frames"), { recursive: true });
      await mkdir(sibling, { recursive: true });

      const desktop1 = makeRealValidPng(16, 16);
      const desktop2 = makeRealValidPng(14, 14);
      const desktop3 = makeRealValidPng(12, 12);
      const mobile1 = makeRealValidPng(8, 16);
      const extra = makeRealValidPng(10, 10);

      await writeFile(path.join(sibling, "escape.png"), desktop1);
      await symlink(sibling, path.join(current, "sym"), process.platform === "win32" ? "junction" : "dir");
      await writeFile(path.join(current, "frames", "desktop-1.png"), desktop1);
      await writeFile(path.join(current, "frames", "desktop-2.png"), desktop2);
      await writeFile(path.join(current, "frames", "desktop-3.png"), desktop3);
      await writeFile(path.join(current, "frames", "mobile-1.png"), mobile1);
      await writeFile(path.join(current, "frames", "extra.png"), extra);

      const evidence = makeEvidence("b".repeat(64), false);
      evidence.assertions = [
        {
          id: "a1", viewportId: "desktop", name: "Desktop Fail 1", mandatory: true, passed: false,
          screenshotPath: "frames/desktop-1.png", message: "player did not move",
        },
        {
          id: "a2", viewportId: "desktop", name: "Desktop Fail 2", mandatory: true, passed: false,
          screenshotPath: "frames/desktop-2.png",
        },
        {
          id: "a3", viewportId: "desktop", name: "Desktop Fail 3", mandatory: true, passed: false,
          screenshotPath: "frames/desktop-3.png",
        },
        {
          id: "m1", viewportId: "mobile", name: "Mobile Pass", mandatory: true, passed: true,
          screenshotPath: "evidence/attempt-m5/frames/mobile-1.png",
        },
      ];
      evidence.contactSheetPaths = [
        "sym/escape.png",
        "frames/desktop-1.png",
        "frames/desktop-2.png",
        "frames/desktop-3.png",
        "evidence/attempt-m5/frames/mobile-1.png",
        "frames/extra.png",
      ];

      const frames = await readPlaytestFailedFrames(evidence, current, root);
      expect(frames).toHaveLength(4);
      expect(frames.some((f) => f.viewportId === "desktop")).toBe(true);
      expect(frames.some((f) => f.viewportId === "mobile")).toBe(true);
      expect(frames[0]).toMatchObject({ name: "desktop-1.png", viewportId: "desktop" });
      expect(frames[1]).toMatchObject({ name: "mobile-1.png", viewportId: "mobile" });
      expect(frames.every((f) => f.dataUrl.startsWith("data:image/png;base64,"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("M5: produces failedDiagnosis on validation/build/playtest failure and resumes directly from CAS candidate snapshot without committing drafts", async () => {
    const root = await makeTempDir();
    try {
      const projDir = path.join(root, "proj-m5-resume");
      await mkdir(path.join(projDir, "src"), { recursive: true });
      await writeFile(path.join(projDir, "src", "main.ts"), "export const v = 'baseline';\n", "utf8");
      await writeFile(
        path.join(projDir, "design-constraints.json"),
        JSON.stringify({
          schemaVersion: 1,
          gameTitle: "Resume Test",
          engineId: "phaser-2d",
          coreFantasy: "Test",
          coreLoop: "Loop",
          keyChoices: ["Move"],
          lockedRules: [
            { id: "rule-lock", statement: "Keep core jump", lockedAtRevision: 1, category: "rule" },
          ],
          visualDirection: { palette: ["#111", "#eee"], camera: "fixed", readabilityHierarchy: ["player"], uiSafeZones: "16px" },
          audioDirection: { mood: "calm", eventCues: [] },
        }, null, 2),
        "utf8",
      );

      const ledger = new LocalLedger(path.join(projDir, ".pressmake", "ledger.sqlite"));
      const store = new LocalCasStore(path.join(projDir, ".pressmake", "cas"));
      await store.init();

      const meta: ProjectMeta = {
        projectId: "proj-m5-resume",
        name: "Resume Test",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      };
      ledger.createProject(meta);

      const profile: PlaytestProfile = {
        engineId: "phaser-2d",
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        bootTimeoutMs: 5000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        allowSmokePromotion: false,
        mandatoryAssertions: ["boot_no_errors", "real_input_moves_player"],
        defaultSeed: 7,
        defaultSceneId: "main",
      };

      let validateMode: "ok" | "fail" = "ok";
      let buildMode: "ok" | "fail" = "ok";
      const engine: EngineAdapter = {
        id: "phaser-2d",
        displayName: "Phaser 2D",
        async scaffold() {},
        async validate() {
          if (validateMode === "fail") {
            return {
              ok: false,
              issues: [{ severity: "error", code: "SYNTAX_ERR", message: "Broken config syntax" }],
              durationMs: 1,
            };
          }
          return { ok: true, issues: [], durationMs: 1 };
        },
        async build(workDir, outDir) {
          if (buildMode === "fail") {
            throw new Error("esbuild failed: unexpected token");
          }
          await mkdir(outDir, { recursive: true });
          const srcText = await readFile(path.join(workDir, "src", "main.ts"), "utf8");
          const html = Buffer.from(`<!doctype html><html><body>${srcText}</body></html>`, "utf8");
          await writeFile(path.join(outDir, "index.html"), html);
          const hashed = normalizeAndHashManifest({
            schemaVersion: 1,
            engineId: "phaser-2d",
            entry: "index.html",
            servingProfile: "standard-static",
            files: [{ path: "index.html", bytes: html.byteLength, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8" }],
            totalBytes: html.byteLength,
          });
          return {
            manifest: hashed.canonicalManifest,
            artifactDigestHex: hashed.artifactDigestHex,
            artifactDigestLabel: hashed.artifactDigestLabel,
            outDir,
            durationMs: 4,
            warnings: [],
          };
        },
        playtestProfile: () => profile,
        skillsDir: () => root,
      };

      let playtestShouldPass = true;
      const playtest: PlaytestExecutor = {
        suiteVersion: "1.0.0",
        async run(params) {
          await mkdir(path.join(params.evidenceOutputDir, "frames"), { recursive: true });
          await writeFile(path.join(params.evidenceOutputDir, "frames", "desktop.png"), makeRealValidPng(16, 16));
          await writeFile(path.join(params.evidenceOutputDir, "frames", "mobile.png"), makeRealValidPng(8, 16));
          const ev = makeEvidence(params.artifact.artifactDigestHex, playtestShouldPass);
          ev.seed = params.seed;
          ev.startSceneId = params.startSceneId;
          ev.environments = [
            {
              browserName: "chromium",
              browserVersion: "136",
              gpuBackend: "angle-metal",
              renderMode: "hardware",
              webgl2Available: true,
              viewportId: "desktop",
              viewportWidth: 1280,
              viewportHeight: 720,
            },
            {
              browserName: "chromium",
              browserVersion: "136",
              gpuBackend: "angle-metal",
              renderMode: "hardware",
              webgl2Available: true,
              viewportId: "mobile",
              viewportWidth: 390,
              viewportHeight: 844,
            },
          ];
          ev.contactSheetPaths = ["frames/desktop.png", "frames/mobile.png"];
          ev.assertions = [
            {
              id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true,
              screenshotPath: "frames/desktop.png",
            },
            {
              id: "real_input_moves_player", viewportId: "desktop", name: "Move", mandatory: true, passed: playtestShouldPass,
              screenshotPath: "frames/desktop.png",
              ...(playtestShouldPass ? {} : { message: "playerX unchanged" }),
            },
            {
              id: "boot_no_errors", viewportId: "mobile", name: "Boot Mobile", mandatory: true, passed: true,
              screenshotPath: "frames/mobile.png",
            },
            {
              id: "real_input_moves_player", viewportId: "mobile", name: "Move Mobile", mandatory: true, passed: playtestShouldPass,
              screenshotPath: "frames/mobile.png",
              ...(playtestShouldPass ? {} : { message: "touch controls unbound" }),
            },
          ];
          return ev;
        },
      };

      const seenRequests: CodingRunRequest[] = [];
      let seenWorkspaceContent = "";
      let onRunWorkspace: ((dir: string) => Promise<void>) | null = null;
      const session: CodingSession = {
        adapterKind: "mock",
        async run(req) {
          seenRequests.push(req);
          seenWorkspaceContent = await readFile(path.join(req.workspaceDir, "src", "main.ts"), "utf8");
          if (onRunWorkspace) await onRunWorkspace(req.workspaceDir);
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Updated game",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0.001,
            provider: "mock",
            modelId: "mock-v1",
            snapshot: {
              formatVersion: 1,
              adapterKind: "mock",
              provider: "mock",
              modelId: "mock-v1",
              headerJson: "{}",
              entriesJson: "[]",
              activeLeafId: null,
              savedAt: new Date().toISOString(),
            },
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return {
            formatVersion: 1,
            adapterKind: "mock",
            provider: "mock",
            modelId: "mock-v1",
            headerJson: "{}",
            entriesJson: "[]",
            activeLeafId: null,
            savedAt: new Date().toISOString(),
          };
        },
        async restore() {},
      };

      const orch = new TurnOrchestrator({
        project: meta,
        workspaceDir: projDir,
        ledger,
        store,
        engine,
        playtest,
        session,
      });

      try {
        // Bootstrap v1 cleanly
        const v1 = await orch.execute({
          commandId: "m5-v1",
          projectId: meta.projectId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: 1,
          kind: "create",
          prompt: "Bootstrap v1",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(v1.committed).toBe(true);

        // 1. Validation failure attaches failedDiagnosis with candidateSourceRev and never commits
        validateMode = "fail";
        const valFail = await orch.execute({
          commandId: "m5-val-fail",
          projectId: meta.projectId,
          expectedRevision: 1,
          expectedCasVersion: ledger.getProject(meta.projectId)!.pointers.casVersion,
          workerEpoch: 1,
          kind: "edit",
          prompt: "Trigger validation fail",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(valFail.committed).toBe(false);
        expect(valFail.failedDiagnosis?.stage).toBe("validation");
        expect(valFail.failedDiagnosis?.candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
        expect(ledger.getProject(meta.projectId)!.pointers.previewRev).toBe(1);
        validateMode = "ok";

        // 2. Build failure attaches failedDiagnosis with candidateSourceRev and never commits
        buildMode = "fail";
        const buildFail = await orch.execute({
          commandId: "m5-build-fail",
          projectId: meta.projectId,
          expectedRevision: 1,
          expectedCasVersion: ledger.getProject(meta.projectId)!.pointers.casVersion,
          workerEpoch: 1,
          kind: "edit",
          prompt: "Trigger build fail",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(buildFail.committed).toBe(false);
        expect(buildFail.failedDiagnosis?.stage).toBe("build");
        expect(buildFail.failedDiagnosis?.candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
        expect(ledger.getProject(meta.projectId)!.pointers.previewRev).toBe(1);
        buildMode = "ok";

        // 3. Playtest failure writes candidate code (NEVER committed to workspace/ledger) and returns desktop+mobile frames + candidateSourceRev
        playtestShouldPass = false;
        onRunWorkspace = async (dir) => {
          await writeFile(path.join(dir, "src", "main.ts"), "export const v = 'candidate-with-bug';\n", "utf8");
        };
        const ptFail = await orch.execute({
          commandId: "m5-pt-fail",
          projectId: meta.projectId,
          expectedRevision: 1,
          expectedCasVersion: ledger.getProject(meta.projectId)!.pointers.casVersion,
          workerEpoch: 1,
          kind: "edit",
          prompt: "Add boss fight",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(ptFail.committed).toBe(false);
        expect(ptFail.errorCode).toBe("PLAYTEST_REJECTED");
        expect(ptFail.failedDiagnosis?.stage).toBe("playtest");
        expect(ptFail.failedDiagnosis?.candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
        expect(ptFail.failedDiagnosis?.candidateDigestHex).toMatch(/^[0-9a-f]{64}$/);
        expect(ptFail.failedDiagnosis?.frames.some((f) => f.viewportId === "desktop")).toBe(true);
        expect(ptFail.failedDiagnosis?.frames.some((f) => f.viewportId === "mobile")).toBe(true);
        // Live workspace MUST still contain v1 baseline!
        expect(await readFile(path.join(projDir, "src", "main.ts"), "utf8")).toBe("export const v = 'baseline';\n");
        expect(ledger.getProject(meta.projectId)!.pointers.previewRev).toBe(1);

        // A digest without a matching failed attempt and baseline cannot select a candidate.
        const missingResume = await orch.execute(
          {
            commandId: "m5-missing-resume",
            projectId: meta.projectId,
            expectedRevision: 1,
            expectedCasVersion: ledger.getProject(meta.projectId)!.pointers.casVersion,
            workerEpoch: 1,
            kind: "edit",
            prompt: "Resume missing",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          undefined,
          { resumeFromCandidateSourceRev: "f".repeat(64) },
        );
        expect(missingResume.committed).toBe(false);
        expect(missingResume.errorCode).toBe("STALE_FAILURE_CANDIDATE");

        // 5. Targeted resume from failed candidate CAS snapshot materializes candidate files & forwards attachments + repairFeedback
        const candidateRev = ptFail.failedDiagnosis!.candidateSourceRev!;
        playtestShouldPass = true;
        onRunWorkspace = async (dir) => {
          const prev = await readFile(path.join(dir, "src", "main.ts"), "utf8");
          await writeFile(path.join(dir, "src", "main.ts"), prev.replace("candidate-with-bug", "candidate-repaired"), "utf8");
        };
        const pngDataUrl = `data:image/png;base64,${makeRealValidPng(4, 4).toString("base64")}`;
        const resumed = await orch.execute(
          {
            commandId: "m5-resumed-fix",
            projectId: meta.projectId,
            expectedRevision: 1,
            expectedCasVersion: ledger.getProject(meta.projectId)!.pointers.casVersion,
            workerEpoch: 1,
            kind: "edit",
            prompt: "Repair mobile controls on top of failed candidate",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          undefined,
          {
            resumeFromCandidateSourceRev: candidateRev,
            resumeCandidateBaseline: ptFail.failedDiagnosis!.baseline!,
            resumeFailureContext: {
              stage: "playtest",
              summary: ptFail.failedDiagnosis!.summaryZh,
              details: ptFail.failedDiagnosis!.itemsZh,
              screenshotDataUrls: ptFail.failedDiagnosis!.frames.map((f) => f.dataUrl),
            },
            userAttachments: [
              { id: "att-1", name: "ref.png", mediaType: "image/png", dataUrl: pngDataUrl },
            ],
          },
        );
        expect(resumed.committed, resumed.errorMessage).toBe(true);
        expect(resumed.revision?.revision).toBe(2);
        // Workspace materialized from failed candidate (NOT v1 baseline!)
        expect(seenWorkspaceContent).toBe("export const v = 'candidate-with-bug';\n");
        expect(await readFile(path.join(projDir, "src", "main.ts"), "utf8")).toBe("export const v = 'candidate-repaired';\n");
        const lastReq = seenRequests.at(-1)!;
        expect(lastReq.resumeFromCandidateSourceRev).toBe(candidateRev);
        expect(lastReq.userAttachments).toHaveLength(1);
        expect(lastReq.repairFeedback?.stage).toBe("playtest");
        expect(lastReq.repairFeedback?.screenshotDataUrls?.length).toBeGreaterThanOrEqual(2);

        // 6. LocalLedger.updateSessionSnapshot works for both revision=0 and revision>0 without touching casVersion
        const casBefore = ledger.getProject(meta.projectId)!.pointers.casVersion;
        const customSnap: SessionSnapshot = {
          formatVersion: 1,
          adapterKind: "codex-cli",
          provider: "codex-cli",
          modelId: "gpt-5.4",
          restoreCapability: "transcript-only",
          cliSessionId: null,
          payloadJson: JSON.stringify({ summary: "compacted" }),
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        };
        ledger.updateSessionSnapshot(meta.projectId, 0, customSnap);
        expect(ledger.getProjectSyncState(meta.projectId)?.baselineSessionSnapshot?.adapterKind).toBe("codex-cli");
        ledger.updateSessionSnapshot(meta.projectId, 2, customSnap);
        const updatedRev2Snap = ledger.getSessionSnapshot(meta.projectId, 2);
        expect(updatedRev2Snap?.adapterKind).toBe("codex-cli");
        expect(ledger.getProject(meta.projectId)!.pointers.casVersion).toBe(casBefore);
        // Nonexistent project with revision=0 is a safe no-op
        expect(() => ledger.updateSessionSnapshot("missing-project", 0, customSnap)).not.toThrow();
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("M5: updates candidate provider/model from actual generation outcome so Gemini provenance persists into assets.manifest.json", async () => {
    const root = await makeTempDir();
    try {
      const projDir = path.join(root, "proj-gemini-prov");
      await mkdir(path.join(projDir, "src"), { recursive: true });
      await mkdir(path.join(projDir, "assets"), { recursive: true });
      const origPng = makeRealValidPng(64, 64);
      const genPng = makeRealValidPng(64, 64);
      await writeFile(path.join(projDir, "assets", "hero.png"), origPng);
      await writeFile(
        path.join(projDir, "src", "assets.manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          slots: [
            {
              slotId: "hero_boat",
              kind: "sprite",
              label: "Hero Boat",
              adoptedHash: sha256Hex(origPng),
              adoptedPath: "assets/hero.png",
              expectedWidth: 64,
              expectedHeight: 64,
              maxAspectDelta: 0.15,
              provenance: { source: "procedural", license: "mit" },
            },
          ],
        }, null, 2),
        "utf8",
      );

      const ledger = new LocalLedger(path.join(projDir, ".pressmake", "ledger.sqlite"));
      const store = new LocalCasStore(path.join(projDir, ".pressmake", "cas"));
      await store.init();
      const projectId = "proj-gemini-prov";
      ledger.createProject({
        projectId,
        name: "Gemini Prov",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      });

      const routerProvider: MediaProvider = {
        id: "media-router",
        displayName: "Media Image Generator",
        kind: "byok-http",
        guaranteesIdempotencyKeyDedup: false,
        async isAvailable() { return true; },
        async generateImage() {
          return {
            outcome: "completed",
            bytes: genPng,
            mediaType: "image/png",
            provider: "google",
            model: "gemini-2.5-flash-image",
            providerJobId: "gem-job-1",
            costUsd: 0.039,
          };
        },
      };

      try {
        const candidate = await generateCandidateAsset({
          projectId,
          provider: routerProvider,
          modelName: "auto-image",
          request: {
            idempotencyKey: "gem-prov-key-1",
            providerAccountId: "media-default",
            slotId: "hero_boat",
            prompt: "Sunlit wooden sailboat sprite",
            aspectRatio: "1:1",
            transparentBackground: true,
            references: [],
          },
          ledger,
          store,
        });
        expect(candidate.status).toBe("ready");
        expect(candidate.provider).toBe("google");
        expect(candidate.model).toBe("gemini-2.5-flash-image");

        const adopted = await adoptCandidateIntoSlot({
          projectId,
          workspaceDir: projDir,
          slotId: "hero_boat",
          candidate,
        });
        const slot = adopted.manifest.slots.find((s) => s.slotId === "hero_boat");
        expect(slot?.provenance).toMatchObject({
          source: "generated",
          provider: "google",
          model: "gemini-2.5-flash-image",
        });
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("persists prompt on attempts and reports the latest interrupted turn until a newer revision commits", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-interrupted-turn-"));
    try {
      const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
      const projectId = "proj-interrupted";
      ledger.createProject({
        projectId,
        name: "Interrupted Demo",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
        servingProfile: "cross-origin-isolated",
        createdAt: new Date().toISOString(),
      });
      try {
        const epoch = ledger.bumpWorkerEpoch(projectId);
        expect(ledger.getLatestInterruptedTurn(projectId)).toBeNull();
        const att1 = ledger.beginOrReplayAttempt(
          {
            commandId: "cmd-int-1",
            projectId,
            kind: "create",
            prompt: "把小镇石墙做成曲线自由拖拽建造，并加上藤蔓与烟囱炊烟",
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: epoch,
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
          "att-int-1",
        );
        expect(att1.replayed).toBe(false);
        expect(att1.attempt.prompt).toBe("把小镇石墙做成曲线自由拖拽建造，并加上藤蔓与烟囱炊烟");

        ledger.finishAttemptUnsuccessful({
          projectId,
          attemptId: att1.attempt.attemptId,
          commandId: att1.attempt.commandId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          expectedWorkerEpoch: epoch,
          status: "cancelled",
          errorCode: "TURN_CANCELLED",
          errorMessage: "用户在长任务运行期间取消了本次修改",
        });

        const latest = ledger.getLatestInterruptedTurn(projectId);
        expect(latest).toMatchObject({
          attemptId: att1.attempt.attemptId,
          kind: "create",
          status: "cancelled",
          baseRevision: 0,
          prompt: "把小镇石墙做成曲线自由拖拽建造，并加上藤蔓与烟囱炊烟",
          errorCode: "TURN_CANCELLED",
        });

        // Once a subsequent attempt finishes as a normal non-interrupted rejection, it is no longer an interrupted turn
        const att2 = ledger.beginOrReplayAttempt(
          {
            commandId: "cmd-int-2",
            projectId,
            kind: "create",
            prompt: "重试构建",
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: epoch,
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: "2026-12-01T00:01:00.000Z",
          },
          "att-int-2",
        );
        ledger.finishAttemptUnsuccessful({
          projectId,
          attemptId: att2.attempt.attemptId,
          commandId: att2.attempt.commandId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          expectedWorkerEpoch: epoch,
          status: "rejected",
          errorCode: "PLAYTEST_FAILED",
          errorMessage: "playtest rejected",
        });
        expect(ledger.getLatestInterruptedTurn(projectId)).toBeNull();
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces trusted playtest gameplayMode policy binding against src/config.json downgrades while allowing authorized sandbox-pointer projects", async () => {
    const root = await makeTempDir();
    try {
      const makeConfig = (playtestMode?: "action" | "sandbox-pointer" | "generic-interactive") =>
        JSON.stringify(
          {
            schemaVersion: 1,
            specs: [
              {
                key: "speed",
                label: "Speed",
                type: "number",
                min: 100,
                max: 400,
                step: 10,
                defaultValue: 200,
                category: "feel",
              },
            ],
            values: { speed: 200 },
            ...(playtestMode ? { playtestMode } : {}),
          },
          null,
          2,
        );

      const emptySnapshot = (): SessionSnapshot => ({
        formatVersion: 1,
        adapterKind: "mock",
        provider: "mock",
        modelId: "mock-v1",
        headerJson: "{}",
        entriesJson: "[]",
        activeLeafId: null,
        savedAt: new Date().toISOString(),
      });

      const createSession = (onWorkspaceEdit: (workspaceDir: string) => Promise<void>): CodingSession => ({
        adapterKind: "mock",
        async run(req) {
          await onWorkspaceEdit(req.workspaceDir);
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Edited candidate",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0.001,
            provider: "mock",
            modelId: "mock-v1",
            snapshot: emptySnapshot(),
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return emptySnapshot();
        },
        async restore() {},
      });

      // Part 1: Action project rejects rogue src/config.json downgrade to sandbox-pointer / generic-interactive
      const actionDir = path.join(root, "action-proj");
      await mkdir(actionDir, { recursive: true });
      const actionEngine = makeFakeEngine();
      await actionEngine.scaffold(actionDir, "sunlit-cove", "Action Game");
      await writeFile(path.join(actionDir, "src", "config.json"), makeConfig(), "utf8");

      const actionStore = new LocalCasStore(path.join(actionDir, ".pressmake", "cas"));
      await actionStore.init();
      const actionLedger = new LocalLedger(path.join(actionDir, ".pressmake", "ledger.sqlite"));
      const actionMeta: ProjectMeta = {
        projectId: "proj-action-policy",
        name: "Action Game",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      };
      actionLedger.createProject(actionMeta);

      const observedActionModes: Array<PlaytestProfile["gameplayMode"]> = [];
      const actionPlaytest: PlaytestExecutor = {
        suiteVersion: "1.0.0",
        async run(params) {
          observedActionModes.push(params.profile.gameplayMode);
          return makeEvidence(params.artifact.artifactDigestHex, true, "1.0.0");
        },
      };

      let nextActionEdit: (dir: string) => Promise<void> = async (dir) => {
        await writeFile(path.join(dir, "src", "main.ts"), "export const version = 1;\n", "utf8");
      };
      const actionOrch = new TurnOrchestrator({
        project: actionMeta,
        workspaceDir: actionDir,
        store: actionStore,
        ledger: actionLedger,
        engine: actionEngine,
        playtest: actionPlaytest,
        session: createSession((dir) => nextActionEdit(dir)),
      });

      try {
        const epoch = actionLedger.bumpWorkerEpoch(actionMeta.projectId);
        const v1 = await actionOrch.execute({
          commandId: "cmd-action-v1",
          projectId: actionMeta.projectId,
          kind: "create",
          prompt: "Initial action game",
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
        });
        expect(v1.committed).toBe(true);
        expect(v1.revision?.revision).toBe(1);
        expect(v1.evidence?.gameplayMode).toBe("action");
        expect(observedActionModes).toEqual(["action"]);
        expect(actionLedger.getEvidence(v1.revision!.evidenceId)?.gameplayMode).toBe("action");

        // Rogue candidate edit attempts to downgrade playtestMode to sandbox-pointer in src/config.json
        nextActionEdit = async (dir) => {
          await writeFile(path.join(dir, "src", "main.ts"), "export const version = 2;\n", "utf8");
          await writeFile(path.join(dir, "src", "config.json"), makeConfig("sandbox-pointer"), "utf8");
        };
        const ptrAfterV1 = actionLedger.getProject(actionMeta.projectId)!.pointers;
        const rogueSandbox = await actionOrch.execute({
          commandId: "cmd-action-rogue-sandbox",
          projectId: actionMeta.projectId,
          kind: "edit",
          prompt: "Downgrade playtestMode to bypass action assertions",
          expectedRevision: ptrAfterV1.previewRev!,
          expectedCasVersion: ptrAfterV1.casVersion,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:01:00.000Z",
        });
        expect(rogueSandbox.committed).toBe(false);
        expect(rogueSandbox.errorCode).toBe("PROMOTION_GATE_FAILED");
        expect(rogueSandbox.errorMessage).toMatch(/Unauthorized playtestMode change/i);
        expect(observedActionModes).toEqual(["action"]);
        expect(actionLedger.getProject(actionMeta.projectId)!.pointers.previewRev).toBe(1);
        expect(await readFile(path.join(actionDir, "src", "config.json"), "utf8")).not.toContain("sandbox-pointer");

        // Rogue candidate edit attempting generic-interactive is also blocked
        nextActionEdit = async (dir) => {
          await writeFile(path.join(dir, "src", "config.json"), makeConfig("generic-interactive"), "utf8");
        };
        const rogueGeneric = await actionOrch.execute({
          commandId: "cmd-action-rogue-generic",
          projectId: actionMeta.projectId,
          kind: "edit",
          prompt: "Downgrade playtestMode to generic-interactive",
          expectedRevision: ptrAfterV1.previewRev!,
          expectedCasVersion: ptrAfterV1.casVersion,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:02:00.000Z",
        });
        expect(rogueGeneric.committed).toBe(false);
        expect(rogueGeneric.errorCode).toBe("PROMOTION_GATE_FAILED");
        expect(observedActionModes).toEqual(["action"]);

        // Direct ledger.commitVerifiedRevision with unauthorized non-action evidence MUST throw PromotionGateError
        // Recreate the legacy DB shape with no explicit mode.
        const conn = new DatabaseSync(path.join(actionDir, ".pressmake", "ledger.sqlite"));
        try {
          conn.prepare("UPDATE projects SET playtest_profile_json = json_remove(playtest_profile_json, '$.gameplayMode') WHERE project_id = ?")
            .run(actionMeta.projectId);
        } finally {
          conn.close();
        }
        const directBegin = actionLedger.beginOrReplayAttempt(
          {
            commandId: "cmd-direct-unauth-mode",
            projectId: actionMeta.projectId,
            kind: "edit",
            prompt: "Direct ledger bypass",
            expectedRevision: ptrAfterV1.previewRev!,
            expectedCasVersion: ptrAfterV1.casVersion,
            workerEpoch: epoch,
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: "2026-12-01T00:03:00.000Z",
          },
          "att-direct-unauth-mode",
        );
        const v1Rev = actionLedger.getRevision(actionMeta.projectId, 1)!;
        actionLedger.recordAttemptBuildCandidate({
          projectId: actionMeta.projectId,
          attemptId: directBegin.attempt.attemptId,
          expectedWorkerEpoch: epoch,
          sourceRev: v1Rev.sourceRev,
          artifactDigestHex: v1Rev.artifactDigestHex,
          seed: 42,
          startSceneId: "cove-main",
        });
        const forgedSandboxEv: PlaytestEvidence = {
          ...makeEvidence(v1Rev.artifactDigestHex, true, "1.0.0"),
          gameplayMode: "sandbox-pointer",
        };
        const callerOverride = { authorizedGameplayMode: "sandbox-pointer" };
        expect(() =>
          actionLedger.commitVerifiedRevision({
            ...callerOverride,
            projectId: actionMeta.projectId,
            attemptId: directBegin.attempt.attemptId,
            commandId: directBegin.attempt.commandId,
            expectedRevision: ptrAfterV1.previewRev!,
            expectedCasVersion: ptrAfterV1.casVersion,
            expectedWorkerEpoch: epoch,
            sourceRev: v1Rev.sourceRev,
            artifactDigestHex: v1Rev.artifactDigestHex,
            artifactDigestLabel: v1Rev.artifactDigestLabel,
            evidence: forgedSandboxEv,
            sessionSnapshot: emptySnapshot(),
            summary: "Forged sandbox evidence",
            expectedTestSuiteVersion: "1.0.0",
          }),
        ).toThrow(PromotionGateError);
        actionLedger.finishAttemptUnsuccessful({
          projectId: actionMeta.projectId,
          attemptId: directBegin.attempt.attemptId,
          commandId: directBegin.attempt.commandId,
          expectedRevision: ptrAfterV1.previewRev!,
          expectedCasVersion: ptrAfterV1.casVersion,
          expectedWorkerEpoch: epoch,
          status: "rejected",
          errorCode: "PROMOTION_GATE_FAILED",
          errorMessage: "Rejected forged mode",
        });
      } finally {
        actionLedger.close();
      }

      // Part 2: An explicit action policy rejects non-action and ambiguous evidence.
      const pinnedLedger = new LocalLedger(path.join(root, "pinned.sqlite"));
      try {
        const pinnedMeta: ProjectMeta = {
          projectId: "proj-pinned-action",
          name: "Pinned Action",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          servingProfile: "standard-static",
          createdAt: new Date().toISOString(),
        };
        pinnedLedger.createProject(pinnedMeta);
        pinnedLedger.registerProjectPolicy(
          pinnedMeta.projectId,
          { ...actionEngine.playtestProfile(pinnedMeta), gameplayMode: "action" },
          "1.0.0",
        );
        const pinnedEpoch = pinnedLedger.bumpWorkerEpoch(pinnedMeta.projectId);
        const pinnedBegin = pinnedLedger.beginOrReplayAttempt(
          {
            commandId: "cmd-pinned-bypass",
            projectId: pinnedMeta.projectId,
            kind: "create",
            prompt: "Pinned bypass",
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: pinnedEpoch,
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: "2026-12-01T00:04:00.000Z",
          },
          "att-pinned-bypass",
        );
        const digest = sha256Hex("pinned-artifact");
        const srcRev = sha256Hex("pinned-source");
        pinnedLedger.recordAttemptBuildCandidate({
          projectId: pinnedMeta.projectId,
          attemptId: pinnedBegin.attempt.attemptId,
          expectedWorkerEpoch: pinnedEpoch,
          sourceRev: srcRev,
          artifactDigestHex: digest,
          seed: 42,
          startSceneId: "cove-main",
        });
        expect(() =>
          pinnedLedger.commitVerifiedRevision({
            projectId: pinnedMeta.projectId,
            attemptId: pinnedBegin.attempt.attemptId,
            commandId: pinnedBegin.attempt.commandId,
            expectedRevision: 0,
            expectedCasVersion: 0,
            expectedWorkerEpoch: pinnedEpoch,
            sourceRev: srcRev,
            artifactDigestHex: digest,
            artifactDigestLabel: sha256Base32("pinned-artifact"),
            evidence: { ...makeEvidence(digest, true, "1.0.0"), gameplayMode: "sandbox-pointer" },
            sessionSnapshot: emptySnapshot(),
            summary: "Pinned bypass attempt",
            expectedTestSuiteVersion: "1.0.0",
          }),
        ).toThrow(PromotionGateError);

        // Historical evidence remains readable but cannot authorize a new promotion.
        const { gameplayMode: _mode, ...withoutMode } = makeEvidence(digest, true, "1.0.0");
        const legacyEvidence = PlaytestEvidenceSchema.parse(withoutMode);
        expect(legacyEvidence.gameplayMode).toBeUndefined();
        const commit = {
          projectId: pinnedMeta.projectId,
          attemptId: pinnedBegin.attempt.attemptId,
          commandId: pinnedBegin.attempt.commandId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          expectedWorkerEpoch: pinnedEpoch,
          sourceRev: srcRev,
          artifactDigestHex: digest,
          artifactDigestLabel: sha256Base32("pinned-artifact"),
          evidence: legacyEvidence,
          sessionSnapshot: emptySnapshot(),
          summary: "Revalidated action evidence",
          expectedTestSuiteVersion: "1.0.0",
        };
        expect(() => pinnedLedger.commitVerifiedRevision(commit)).toThrow(/does not identify the gameplay mode/);
        const revalidated = pinnedLedger.commitVerifiedRevision({
          ...commit,
          evidence: { ...legacyEvidence, gameplayMode: "action" },
        });
        expect(revalidated.revision.revision).toBe(1);
      } finally {
        pinnedLedger.close();
      }

      // Part 3: Authorized sandbox-pointer template commits cleanly with evidence.gameplayMode === "sandbox-pointer"
      const sandboxDir = path.join(root, "sandbox-proj");
      await mkdir(sandboxDir, { recursive: true });
      const baseEngine = makeFakeEngine();
      const sandboxEngine: EngineAdapter = {
        ...baseEngine,
        playtestProfile: project => ({ ...baseEngine.playtestProfile(project), gameplayMode: "sandbox-pointer" }),
      };
      await sandboxEngine.scaffold(sandboxDir, "cozy-garden", "Cozy Garden");
      await writeFile(path.join(sandboxDir, "src", "config.json"), makeConfig("sandbox-pointer"), "utf8");

      const sandboxStore = new LocalCasStore(path.join(sandboxDir, ".pressmake", "cas"));
      await sandboxStore.init();
      const sandboxLedger = new LocalLedger(path.join(sandboxDir, ".pressmake", "ledger.sqlite"));
      const sandboxMeta: ProjectMeta = {
        projectId: "proj-sandbox-authorized",
        name: "Cozy Garden",
        engineId: "phaser-2d",
        skeletonId: "cozy-garden",
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      };
      sandboxLedger.createProject(sandboxMeta);

      const observedSandboxModes: Array<PlaytestProfile["gameplayMode"]> = [];
      const sandboxPlaytest: PlaytestExecutor = {
        suiteVersion: "1.0.0",
        async run(params) {
          observedSandboxModes.push(params.profile.gameplayMode);
          const readOnly = new DatabaseSync(path.join(sandboxDir, ".pressmake", "ledger.sqlite"), { readOnly: true });
          try {
            expect(readOnly.prepare("SELECT expected_gameplay_mode FROM attempts WHERE status = 'playtesting'").get())
              .toMatchObject({ expected_gameplay_mode: "sandbox-pointer" });
          } finally {
            readOnly.close();
          }
          return { ...makeEvidence(params.artifact.artifactDigestHex, true, "1.0.0"), gameplayMode: "sandbox-pointer" };
        },
      };

      let nextSandboxEdit: (dir: string) => Promise<void> = async (dir) => {
        await writeFile(path.join(dir, "src", "main.ts"), "export const garden = 1;\n", "utf8");
      };
      const sandboxOrch = new TurnOrchestrator({
        project: sandboxMeta,
        workspaceDir: sandboxDir,
        store: sandboxStore,
        ledger: sandboxLedger,
        engine: sandboxEngine,
        playtest: sandboxPlaytest,
        session: createSession((dir) => nextSandboxEdit(dir)),
      });

      try {
        const epoch = sandboxLedger.bumpWorkerEpoch(sandboxMeta.projectId);
        const v1 = await sandboxOrch.execute({
          commandId: "cmd-sandbox-v1",
          projectId: sandboxMeta.projectId,
          kind: "create",
          prompt: "Build cozy garden",
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:05:00.000Z",
        });
        expect(v1.committed).toBe(true);
        expect(v1.revision?.revision).toBe(1);
        expect(v1.evidence?.gameplayMode).toBe("sandbox-pointer");
        expect(observedSandboxModes).toEqual(["sandbox-pointer"]);
        expect(sandboxLedger.getEvidence(v1.revision!.evidenceId)?.gameplayMode).toBe("sandbox-pointer");

        const ptrV1 = sandboxLedger.getProject(sandboxMeta.projectId)!.pointers;
        nextSandboxEdit = async (dir) => {
          await writeFile(path.join(dir, "src", "main.ts"), "export const garden = 2;\n", "utf8");
        };
        const v2 = await sandboxOrch.execute({
          commandId: "cmd-sandbox-v2",
          projectId: sandboxMeta.projectId,
          kind: "edit",
          prompt: "Add flowers",
          expectedRevision: ptrV1.previewRev!,
          expectedCasVersion: ptrV1.casVersion,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:06:00.000Z",
        });
        expect(v2.committed).toBe(true);
        expect(v2.revision?.revision).toBe(2);
        expect(v2.evidence?.gameplayMode).toBe("sandbox-pointer");
        expect(observedSandboxModes).toEqual(["sandbox-pointer", "sandbox-pointer"]);

        // Switching from authorized sandbox-pointer to unauthorized generic-interactive is blocked
        const ptrV2 = sandboxLedger.getProject(sandboxMeta.projectId)!.pointers;
        nextSandboxEdit = async (dir) => {
          await writeFile(path.join(dir, "src", "config.json"), makeConfig("generic-interactive"), "utf8");
        };
        const unauthorizedSwitch = await sandboxOrch.execute({
          commandId: "cmd-sandbox-rogue-switch",
          projectId: sandboxMeta.projectId,
          kind: "edit",
          prompt: "Switch mode to generic-interactive",
          expectedRevision: ptrV2.previewRev!,
          expectedCasVersion: ptrV2.casVersion,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:07:00.000Z",
        });
        expect(unauthorizedSwitch.committed).toBe(false);
        expect(unauthorizedSwitch.errorCode).toBe("PROMOTION_GATE_FAILED");
      } finally {
        sandboxLedger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("seals partial candidate progress on user cancel and resumes cleanly from saved files, rejecting stale baselines", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-cancel-resume-"));
    try {
      const wsDir = path.join(root, "proj");
      await mkdir(wsDir, { recursive: true });
      const engine = makeFakeEngine();
      await engine.scaffold(wsDir, "sunlit-cove", "Cancel Resume Demo");

      const store = new LocalCasStore(path.join(wsDir, ".pressmake", "cas"));
      await store.init();
      const ledger = new LocalLedger(path.join(wsDir, ".pressmake", "ledger.sqlite"));
      const meta: ProjectMeta = {
        projectId: "proj-cancel-resume",
        name: "Cancel Resume Demo",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      };
      ledger.createProject(meta);
      const epoch = ledger.bumpWorkerEpoch(meta.projectId);

      let mode: "cancel-no-write" | "cancel-after-write" | "resume-finish" = "cancel-no-write";
      let observedResumeFile = "";
      let observedResumePrompt = "";
      const makeSnap = (): SessionSnapshot => ({
        formatVersion: 1,
        adapterKind: "mock",
        provider: "mock",
        modelId: "mock-v1",
        headerJson: "{}",
        entriesJson: "[]",
        activeLeafId: null,
        savedAt: new Date().toISOString(),
      });
      const session: CodingSession = {
        adapterKind: "mock",
        async run(req) {
          if (mode === "cancel-no-write") {
            return {
              attemptId: req.attemptId,
              disposition: "cancelled",
              settled: false,
              cancelled: true,
              finalText: "",
              inputTokens: 1,
              outputTokens: 0,
              costUsd: 0,
              provider: "mock",
              modelId: "mock",
              snapshot: makeSnap(),
            };
          }
          if (mode === "cancel-after-write") {
            await writeFile(path.join(req.workspaceDir, "src", "partial-progress.ts"), "export const partialStep = 42;\n", "utf8");
            return {
              attemptId: req.attemptId,
              disposition: "cancelled",
              settled: false,
              cancelled: true,
              finalText: "",
              inputTokens: 10,
              outputTokens: 20,
              costUsd: 0,
              provider: "mock",
              modelId: "mock",
              snapshot: makeSnap(),
            };
          }
          observedResumePrompt = req.userPrompt;
          observedResumeFile = await readFile(path.join(req.workspaceDir, "src", "partial-progress.ts"), "utf8");
          await writeFile(path.join(req.workspaceDir, "src", "main.ts"), "export const resumed = 1;\n", "utf8");
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Finished from resumed draft",
            inputTokens: 12,
            outputTokens: 18,
            costUsd: 0,
            provider: "mock",
            modelId: "mock",
            snapshot: makeSnap(),
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() { return makeSnap(); },
        async restore() {},
      };

      const playtest: PlaytestExecutor = {
        suiteVersion: "1.0.0",
        async run(params) {
          return makeEvidence(params.artifact.artifactDigestHex, true, "1.0.0");
        },
      };

      const orch = new TurnOrchestrator({ project: meta, workspaceDir: wsDir, ledger, store, engine, session, playtest });
      try {
        // 1. Cancel before writing any file -> no resumableCandidate
        const emptyCancel = await orch.execute({
          commandId: "cmd-cancel-empty",
          projectId: meta.projectId,
          kind: "create",
          prompt: "先取消一下",
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-05T00:00:00.000Z",
        });
        expect(emptyCancel.committed).toBe(false);
        expect(emptyCancel.errorCode).toBe("CANCELLED");
        expect(emptyCancel.resumableCandidate).toBeUndefined();
        expect(ledger.getLatestInterruptedTurn(meta.projectId)?.candidateSourceRev).toBeUndefined();

        // 2. Cancel AFTER writing partial progress -> sealed into CAS & discoverable in ledger
        mode = "cancel-after-write";
        const savedCancel = await orch.execute({
          commandId: "cmd-cancel-saved",
          projectId: meta.projectId,
          kind: "create",
          prompt: "做一个完整射击关卡",
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: epoch,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-05T00:01:00.000Z",
        });
        expect(savedCancel.committed).toBe(false);
        expect(savedCancel.errorCode).toBe("CANCELLED");
        expect(savedCancel.resumableCandidate?.candidateSourceRev).toBeTruthy();
        const interrupted = ledger.getLatestInterruptedTurn(meta.projectId);
        expect(interrupted?.candidateSourceRev).toBe(savedCancel.resumableCandidate?.candidateSourceRev);
        expect(interrupted?.baseCasVersion).toBe(0);
        expect(ledger.listRecentResumableCandidateSourceRevs(meta.projectId)).toContain(
          savedCancel.resumableCandidate!.candidateSourceRev,
        );

        // 3. Resume from saved candidate -> starts with partial-progress.ts already on disk and commits v1!
        mode = "resume-finish";
        const { candidateSourceRev, ...baseline } = savedCancel.resumableCandidate!;
        const resumed = await orch.execute(
          {
            commandId: "cmd-resume-finish",
            projectId: meta.projectId,
            kind: "create",
            prompt: "做一个完整射击关卡",
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: epoch,
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: "2026-12-05T00:02:00.000Z",
          },
          undefined,
          {
            resumeFromCandidateSourceRev: candidateSourceRev,
            resumeCandidateBaseline: baseline,
          },
        );
        expect(resumed.committed).toBe(true);
        expect(resumed.revision?.revision).toBe(1);
        expect(observedResumeFile).toBe("export const partialStep = 42;\n");
        expect(observedResumePrompt).toContain("Resumed Interrupted Progress");

        // 4. Attempting to reuse that old candidate after v1 committed is rejected as stale
        const ptrV1 = ledger.getProject(meta.projectId)!.pointers;
        const staleRes = await orch.execute(
          {
            commandId: "cmd-resume-stale",
            projectId: meta.projectId,
            kind: "edit",
            prompt: "重复恢复旧草稿",
            expectedRevision: ptrV1.previewRev!,
            expectedCasVersion: ptrV1.casVersion,
            workerEpoch: epoch,
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: "2026-12-05T00:03:00.000Z",
          },
          undefined,
          {
            resumeFromCandidateSourceRev: candidateSourceRev,
            resumeCandidateBaseline: baseline,
          },
        );
        expect(staleRes.committed).toBe(false);
        expect(staleRes.errorCode).toBe("STALE_FAILURE_CANDIDATE");
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("P2-2: sanitizes ephemeral staging file:// and bare filesystem links before persisting visible_chat_entries", async () => {
    // 1. Direct unit coverage across macOS, Linux, Windows, spaces, Markdown links, autolinks, and non-staging URLs
    const rawReply = [
      "已更新 [src/main.ts](file:///private/var/folders/ab/cd/T/pressmake-staging/run-42-abcd1234/work/src/main.ts) 与 [`arena.ts`](file:///private/var/folders/ab/cd/T/pressmake-staging/run-42-abcd1234/work/src/game/arena.ts#L10-L35)。",
      "同时调整了 [物理系统](file:///Users/alice/.pressmake-runtime/candidate-staging/run-99-ef01/work/src/game/physics.ts#L50) 和 <file:///Users/alice/Game/.pressmake/staging/build-777/work/index.html>。",
      "裸链接：file:///private/var/folders/ab/cd/T/pressmake-staging/run-42-abcd1234/work/assets/hero%20pup.glb。",
      "裸路径：/private/var/folders/ab/cd/T/pressmake-staging/run-42-abcd1234/work/src/config.json 和 /Users/alice/Library/Application Support/PressMake/candidate-staging/run-42-abcd1234/work/src/style.css。",
      "Windows 路径：C:\\Users\\alice\\AppData\\Local\\PressMake\\candidate-staging\\run-42-abcd1234\\work\\src\\game\\fighter.ts。",
      "保留非临时路径：/usr/local/bin/node、https://example.com/docs、[notes](file:///Users/alice/notes.md)。",
    ].join("\n");

    const sanitized = sanitizeStagingPathsInChatText(rawReply);
    expect(sanitized).toContain("已更新 src/main.ts 与 `src/game/arena.ts#L10-L35`。");
    expect(sanitized).toContain("同时调整了 物理系统 (src/game/physics.ts#L50) 和 index.html。");
    expect(sanitized).toContain("裸链接：assets/hero pup.glb。");
    expect(sanitized).toContain("裸路径：src/config.json 和 src/style.css。");
    expect(sanitized).toContain("Windows 路径：src/game/fighter.ts。");
    expect(sanitized).toContain("保留非临时路径：/usr/local/bin/node、https://example.com/docs、[notes](file:///Users/alice/notes.md)。");
    expect(sanitized).not.toContain("pressmake-staging");
    expect(sanitized).not.toContain("candidate-staging");
    expect(sanitized).not.toContain(".pressmake/staging");

    const windowsPath = String.raw`C:\Users\Alice\PressMake\pressmake-staging\run-123-a\work\src\main.ts`;
    expect(sanitizeStagingPathsInChatText(`查看 ${windowsPath}。`)).toBe("查看 src/main.ts。");
    expect(sanitizeStagingPathsInChatText(`[Main](${windowsPath})`)).toBe("Main (src/main.ts)");
    expect(sanitizeStagingPathsInChatText(
      "[Main](<file:///C:/Users/Alice/App Data/PressMake/PressMake-Staging/run-123-a/work/src/main.ts#L10> \"Open\")",
    )).toBe("Main (src/main.ts#L10)");
    expect(sanitizeStagingPathsInChatText(
      "file:///private/var/%70ressmake-staging/run-123-a/work/src/main.ts",
    )).toBe("src/main.ts");
    const unrelated = "Read [docs](https://example.com/pressmake-staging/run-123-a/work/src/main.ts) " +
      "or the relative path fixtures/pressmake-staging/run-123-a/work/src/main.ts. " +
      "Leave the similarly named file /tmp/pressmake-staging/run-123-a/work.md alone.";
    expect(sanitizeStagingPathsInChatText(unrelated)).toBe(unrelated);

    // 2. Persisted SQLite visible_chat_entries MUST store the sanitized text (never dead staging links)
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-p2-2-chat-"));
    try {
      const ledgerPath = path.join(root, "ledger.sqlite");
      const ledger = new LocalLedger(ledgerPath);
      try {
        const meta: ProjectMeta = {
          projectId: "proj-p2-2-chat",
          name: "Staging Link Sanitizer",
          engineId: "three-3d",
          skeletonId: "skyward-drift",
          servingProfile: "standard-static",
          createdAt: "2026-12-06T00:00:00.000Z",
        };
        ledger.createProject(meta);
        ledger.appendVisibleChat(
          meta.projectId,
          0,
          0,
          createVisibleChatTurn(
            "检查主循环",
            "修改了 [主入口](file:///private/var/folders/ab/cd/T/pressmake-staging/run-55-deadbeef/work/src/main.ts#L12) 以及 /private/var/folders/ab/cd/T/pressmake-staging/run-55-deadbeef/work/src/config.json",
            "codex-cli",
          ),
        );
        const visible = ledger.getVisibleChat(meta.projectId);
        expect(visible).toHaveLength(2);
        expect(visible?.[1]?.text).toBe("修改了 主入口 (src/main.ts#L12) 以及 src/config.json");

        // Verify raw SQLite row itself contains ZERO dead staging paths
        const rawDb = new DatabaseSync(ledgerPath);
        try {
          const rows = rawDb.prepare("SELECT items_json FROM visible_chat_entries").all() as Array<{ items_json: string }>;
          expect(rows.length).toBeGreaterThan(0);
          for (const row of rows) {
            expect(row.items_json).not.toContain("pressmake-staging");
            expect(row.items_json).not.toContain("file://");
          }
        } finally {
          rawDb.close();
        }
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves an explicit fighting binding through the first prompt's blank-project policy upgrade", () => {
    const ledger = new LocalLedger(":memory:");
    const project: ProjectMeta = {
      projectId: "proj-fighting-blank",
      name: "Blank arena",
      engineId: "three-3d",
      skeletonId: "blank",
      servingProfile: "standard-static",
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    const adapter = makeFakeEngine().playtestProfile(project);
    const profile: PlaytestProfile = {
      ...adapter,
      engineId: project.engineId,
      skeletonId: project.skeletonId,
      viewports: [...adapter.viewports, MOBILE_PORTRAIT_VIEWPORT_PRESET],
    };
    const suite = "2.0.0";
    const binding = { fighterIds: ["hero", "rival"] as const, defenderHudId: "p2", defenderHpMetric: "hp" };
    const projectPatch = { lookPreset: "stylized-cel" as const };
    try {
      ledger.createProject(project);
      const lease = ledger.acquireMaintenanceLease(project.projectId);
      try {
        const injected = { ...profile, ...projectPatch, uiCraftProfile: "fighting-ui-v1" as const, fighterUiEvidence: binding };
        expect(() => ledger.registerProjectPolicy(project.projectId, injected, suite)).toThrow(PromotionGateError);
        expect(() => ledger.bindInitialBlankProjectPolicy({
          projectId: project.projectId, projectPatch, policy: { profile: injected, expectedSuiteVersion: suite }, lease,
        })).toThrow(PromotionGateError);
        ledger.registerProjectPolicy(project.projectId, profile, suite);
        ledger.bindFightingUiCraftProfile({ projectId: project.projectId, binding, expectedRevision: 0, expectedCasVersion: 0, lease });
        const nextProfile = { ...profile, ...projectPatch };
        ledger.bindInitialBlankProjectPolicy({
          projectId: project.projectId, projectPatch, policy: { profile: nextProfile, expectedSuiteVersion: suite }, lease,
        });
        expect(() => ledger.registerProjectPolicy(project.projectId, nextProfile, suite)).not.toThrow();
        const trusted = ledger.getProjectPolicy(project.projectId);
        expect(trusted?.profile).toMatchObject({ ...projectPatch, uiCraftProfile: "fighting-ui-v1", fighterUiEvidence: binding });
        expect(trusted?.profile.viewports.map(({ id }) => id)).toEqual(["desktop", "mobile", "mobile-landscape"]);
      } finally {
        ledger.releaseMaintenanceLease(project.projectId, lease.leaseId);
      }
    } finally {
      ledger.close();
    }
  });

  it("Round 3 Lane C: bindFightingUiCraftProfile upgrades trusted policy one-way under lease/CAS, preserves history, accepts exact original adapter in registerProjectPolicy, and blocks smoke/tampered PNGs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-r3c-fighting-bind-"));
    try {
      const ledgerPath = path.join(root, "ledger.sqlite");
      const casDir = path.join(root, "cas");
      const ledger = new LocalLedger(ledgerPath);
      const engine = makeFakeEngine();
      const meta: ProjectMeta = {
        projectId: "proj-r3c-fighter",
        name: "Blade Arena",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: "2026-12-09T00:00:00.000Z",
      };
      const engineBase = engine.playtestProfile(meta);
      const baseProfile: PlaytestProfile = {
        ...engineBase,
        viewports: [...engineBase.viewports, MOBILE_PORTRAIT_VIEWPORT_PRESET],
      };
      const suiteVersion = "2.0.0";

      try {
        ledger.createProject(meta, { profile: baseProfile, expectedSuiteVersion: suiteVersion });
        const beforePointers = ledger.getProject(meta.projectId)!.pointers;
        expect(ledger.getProjectPolicy(meta.projectId)?.profile.uiCraftProfile).toBeUndefined();
        expect(ledger.getProjectPolicy(meta.projectId)?.profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile"]);

        const binding = { fighterIds: ["hero", "rival"] as const, defenderHudId: "p2", defenderHpMetric: "defenderHp" };
        const activeTurn = ledger.beginOrReplayAttempt(
          {
            commandId: "cmd-r3c-normal-turn",
            projectId: meta.projectId,
            kind: "create",
            prompt: "Fighting arena v1",
            expectedRevision: 0,
            expectedCasVersion: beforePointers.casVersion,
            workerEpoch: beforePointers.workerEpoch,
            createdAt: "2026-12-09T00:00:00.000Z",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
          "att-r3c-normal-turn",
        );
        expect(() => ledger.bindFightingUiCraftProfile({
          projectId: meta.projectId,
          binding,
          expectedRevision: 0,
          expectedCasVersion: beforePointers.casVersion,
          lease: { leaseId: activeTurn.attempt.attemptId, workerEpoch: beforePointers.workerEpoch },
        })).toThrow(/maintenance lease/);
        ledger.bumpWorkerEpoch(meta.projectId);

        const lease1 = ledger.acquireMaintenanceLease(meta.projectId);
        // Active write blocks a second maintenance lease
        expect(() => ledger.acquireMaintenanceLease(meta.projectId)).toThrow(LedgerConflictError);

        // Wrong expectedRevision rejected
        expect(() =>
          ledger.bindFightingUiCraftProfile({
            projectId: meta.projectId,
            binding: { fighterIds: ["hero", "rival"], defenderHudId: "p2", defenderHpMetric: "defenderHp" },
            expectedRevision: 99,
            expectedCasVersion: beforePointers.casVersion,
            lease: lease1,
          }),
        ).toThrow(LedgerConflictError);

        // Duplicate fighter IDs rejected
        expect(() =>
          ledger.bindFightingUiCraftProfile({
            projectId: meta.projectId,
            binding: { fighterIds: ["hero", "hero"], defenderHudId: "p2", defenderHpMetric: "defenderHp" },
            expectedRevision: 0,
            expectedCasVersion: beforePointers.casVersion,
            lease: lease1,
          }),
        ).toThrow(PromotionGateError);

        // Valid one-way bind attaches fighting-ui-v1, explicit actor/HUD/HP bindings, and mobile-landscape!
        const bound = ledger.bindFightingUiCraftProfile({
          projectId: meta.projectId,
          binding: { fighterIds: ["hero", "rival"], defenderHudId: "p2", defenderHpMetric: "defenderHp" },
          expectedRevision: 0,
          expectedCasVersion: beforePointers.casVersion,
          lease: lease1,
        });
        expect(bound.profile.uiCraftProfile).toBe("fighting-ui-v1");
        expect(bound.profile.fighterUiEvidence).toEqual({
          fighterIds: ["hero", "rival"],
          defenderHudId: "p2",
          defenderHpMetric: "defenderHp",
        });
        expect(bound.profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile", "mobile-landscape"]);
        expect(bound.profile.viewports[2]).toEqual({
          id: "mobile-landscape",
          width: 844,
          height: 390,
          isMobile: true,
          hasTouch: true,
        });
        // Preserves previewRev, casVersion, published pointers, workerEpoch, and expectedSuiteVersion!
        expect(ledger.getProject(meta.projectId)!.pointers).toEqual({
          ...beforePointers,
          workerEpoch: lease1.workerEpoch,
          updatedAt: expect.any(String),
        });
        expect(bound.expectedSuiteVersion).toBe(suiteVersion);

        // Idempotent on identical binding
        const repeat = ledger.bindFightingUiCraftProfile({
          projectId: meta.projectId,
          binding: { fighterIds: ["hero", "rival"], defenderHudId: "p2", defenderHpMetric: "defenderHp" },
          expectedRevision: 0,
          expectedCasVersion: beforePointers.casVersion,
          lease: lease1,
        });
        expect(repeat.profile).toEqual(bound.profile);
        expect(() => ledger.bindFightingUiCraftProfile({
          projectId: meta.projectId,
          binding,
          expectedRevision: 0,
          expectedCasVersion: beforePointers.casVersion + 1,
          lease: lease1,
        })).toThrow(/Monotonic CAS conflict/);

        // Conflict error on mismatched binding
        expect(() =>
          ledger.bindFightingUiCraftProfile({
            projectId: meta.projectId,
            binding: { fighterIds: ["hero", "boss"], defenderHudId: "p2", defenderHpMetric: "defenderHp" },
            expectedRevision: 0,
            expectedCasVersion: beforePointers.casVersion,
            lease: lease1,
          }),
        ).toThrow(LedgerConflictError);

        ledger.releaseMaintenanceLease(meta.projectId, lease1.leaseId);

        // registerProjectPolicy accepts exact original adapter profile (read-only equality!) without downgrading!
        expect(() => ledger.registerProjectPolicy(meta.projectId, baseProfile, suiteVersion)).not.toThrow();
        expect(() => ledger.registerProjectPolicy(meta.projectId, { ...baseProfile, uiCraftProfile: "advisory" }, suiteVersion))
          .not.toThrow();
        expect(ledger.getProjectPolicy(meta.projectId)?.profile.uiCraftProfile).toBe("fighting-ui-v1");
        expect(ledger.getProjectPolicy(meta.projectId)?.profile.viewports.map((v) => v.id)).toEqual([
          "desktop",
          "mobile",
          "mobile-landscape",
        ]);

        // registerProjectPolicy STILL rejects weakened adapter profile or changed suite version!
        expect(() =>
          ledger.registerProjectPolicy(meta.projectId, { ...baseProfile, bootTimeoutMs: baseProfile.bootTimeoutMs + 5000 }, suiteVersion),
        ).toThrow(PromotionGateError);
        expect(() => ledger.registerProjectPolicy(meta.projectId, baseProfile, "9.9.9")).toThrow(PromotionGateError);
        expect(() =>
          ledger.registerProjectPolicy(
            meta.projectId,
            { ...bound.profile, fighterUiEvidence: { fighterIds: ["a", "b"], defenderHudId: "p2", defenderHpMetric: "hp" } },
            suiteVersion,
          ),
        ).toThrow(PromotionGateError);

        // Tampered uiCraft PNG on disk is rejected inside commitVerifiedRevision!
        const epoch = ledger.bumpWorkerEpoch(meta.projectId);
        const begin = ledger.beginOrReplayAttempt(
          {
            commandId: "cmd-r3c-tamper",
            projectId: meta.projectId,
            kind: "create",
            prompt: "Fighting arena v1",
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: epoch,
            createdAt: "2026-12-09T00:00:00.000Z",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
          "att-r3c-tamper",
        );
        const digest = sha256Hex("fighter-artifact-1");
        const srcRev = sha256Hex("fighter-source-1");
        ledger.recordAttemptBuildCandidate({
          projectId: meta.projectId,
          attemptId: begin.attempt.attemptId,
          expectedWorkerEpoch: epoch,
          sourceRev: srcRev,
          artifactDigestHex: digest,
          seed: baseProfile.defaultSeed,
          startSceneId: baseProfile.defaultSceneId,
        });
        const evFramesDir = path.join(casDir, "evidence", begin.attempt.attemptId, "frames");
        await mkdir(evFramesDir, { recursive: true });
        const pngBytes = makeRealValidPng(4, 4, 180);
        const pngSha = sha256Hex(pngBytes);
        const noTimerPng = makeRealValidPng(4, 4, 80);
        const uiCraftViewports = [];
        for (const vpId of ["desktop", "mobile", "mobile-landscape"] as const) {
          const writeFrame = async (role: string, bytes = pngBytes) => {
            const rel = `evidence/${begin.attempt.attemptId}/frames/ui-craft-${vpId}-${role}.png`;
            await writeFile(path.join(casDir, rel), bytes);
            return rel;
          };
          const titlePath = await writeFrame("title");
          const worldPath = await writeFrame("title-world");
          const beforePath = await writeFrame("before-hit");
          const noTimerPath = vpId === "desktop" ? await writeFrame("before-hit-no-timer", noTimerPng) : undefined;
          const holdPath = await writeFrame("hold");
          const settledPath = await writeFrame("settled");
          const measurements =
            vpId === "desktop"
              ? [{ id: "desktop_round_timer_center" as const, status: "pass" as const, measuredValue: 0, threshold: 19.2, contentWidthCss: 1280, tick: 10, screenshotRef: beforePath, screenshotSha256Hex: pngSha }]
              : vpId === "mobile"
                ? [
                    { id: "mobile_portrait_fighter_height" as const, status: "pass" as const, actorId: "hero", measuredValue: 0.25, threshold: 0.2, tick: 10, screenshotRef: beforePath, screenshotSha256Hex: pngSha },
                    { id: "first_action_hint_non_overlap" as const, status: "pass" as const, measuredValue: 0, threshold: 0, tick: 10, screenshotRef: beforePath, screenshotSha256Hex: pngSha },
                  ]
                : [{ id: "first_action_hint_non_overlap" as const, status: "pass" as const, measuredValue: 0, threshold: 0, tick: 10, screenshotRef: beforePath, screenshotSha256Hex: pngSha }];
          uiCraftViewports.push(
            {
              viewportId: vpId,
              phase: "menu",
              status: "measured" as const,
              findings: [],
              frames: [
                { role: "title" as const, path: titlePath, sha256Hex: pngSha, tick: 10, seed: baseProfile.defaultSeed, sceneId: baseProfile.defaultSceneId },
                { role: "title-world" as const, path: worldPath, sha256Hex: pngSha, tick: 10, seed: baseProfile.defaultSeed, sceneId: baseProfile.defaultSceneId },
              ],
            },
            {
              viewportId: vpId,
              phase: "playing",
              status: "measured" as const,
              findings: [],
              frames: [
                { role: "before-hit" as const, path: beforePath, sha256Hex: pngSha, tick: 10, seed: baseProfile.defaultSeed, sceneId: baseProfile.defaultSceneId },
                ...(noTimerPath ? [{ role: "before-hit-no-timer" as const, path: noTimerPath, sha256Hex: sha256Hex(noTimerPng), tick: 10, seed: baseProfile.defaultSeed, sceneId: baseProfile.defaultSceneId }] : []),
                { role: "hold" as const, path: holdPath, sha256Hex: pngSha, tick: 16, seed: baseProfile.defaultSeed, sceneId: baseProfile.defaultSceneId },
                { role: "settled" as const, path: settledPath, sha256Hex: pngSha, tick: 30, seed: baseProfile.defaultSeed, sceneId: baseProfile.defaultSceneId },
              ],
              measurements,
            },
          );
        }
        const fullEvidence = PlaytestEvidenceSchema.parse({
          evidenceId: "ev-r3c-fighter-1",
          artifactDigestHex: digest,
          testSuiteVersion: suiteVersion,
          seed: baseProfile.defaultSeed,
          startSceneId: baseProfile.defaultSceneId,
          gameplayMode: "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: bound.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: bound.profile.viewports.flatMap((vp) =>
            bound.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: `evidence/${begin.attempt.attemptId}/${vp.id}.png`,
            })),
          ),
          contactSheetPaths: bound.profile.viewports.map((vp) => `evidence/${begin.attempt.attemptId}/${vp.id}.png`),
          uiCraft: {
            policyVersion: "ui-craft-v2",
            profile: "fighting-ui-v1",
            status: "measured",
            verdict: "pass",
            artifactDigestHex: digest,
            viewports: uiCraftViewports,
            findings: [],
          },
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 120,
          createdAt: "2026-12-09T00:00:00.000Z",
        });

        const testSnapshot = {
          formatVersion: 1 as const,
          adapterKind: "mock" as const,
          provider: "mock",
          modelId: "mock-v1",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: "2026-12-09T00:00:00.000Z",
        };
        // Tamper with mobile-landscape before-hit PNG -> commit MUST reject!
        const tamperedFile = path.join(evFramesDir, "ui-craft-mobile-landscape-before-hit.png");
        await writeFile(tamperedFile, Buffer.from("tampered-bytes"));
        expect(() =>
          ledger.commitVerifiedRevision({
            projectId: meta.projectId,
            attemptId: begin.attempt.attemptId,
            commandId: begin.attempt.commandId,
            expectedRevision: 0,
            expectedCasVersion: 0,
            expectedWorkerEpoch: epoch,
            sourceRev: srcRev,
            artifactDigestHex: digest,
            artifactDigestLabel: sha256Base32("fighter-artifact-1"),
            evidence: fullEvidence,
            sessionSnapshot: testSnapshot,
            summary: "Tampered PNG commit",
            expectedTestSuiteVersion: suiteVersion,
          }),
        ).toThrow(PromotionGateError);
        expect(ledger.getProject(meta.projectId)?.pointers.previewRev).toBeNull();

        // Restore valid PNG bytes -> commit succeeds cleanly!
        await writeFile(tamperedFile, pngBytes);
        const committed = ledger.commitVerifiedRevision({
          projectId: meta.projectId,
          attemptId: begin.attempt.attemptId,
          commandId: begin.attempt.commandId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          expectedWorkerEpoch: epoch,
          sourceRev: srcRev,
          artifactDigestHex: digest,
          artifactDigestLabel: sha256Base32("fighter-artifact-1"),
          evidence: fullEvidence,
          sessionSnapshot: testSnapshot,
          summary: "Clean 3-viewport fighting commit",
          expectedTestSuiteVersion: suiteVersion,
        });
        expect(committed.revision.revision).toBe(1);
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Item 99: safely upgrades existing 1.0.0 project policy to 1.1.0, preserves historical 1.0.0 evidence, rejects stale 1.0.0 promotion/fast-track, and enforces CAS finite terminalPlaytest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-suite-upgrade-110-"));
    try {
      const dbPath = path.join(root, "ledger.sqlite");
      const casDir = path.join(root, "cas");
      const wsDir = path.join(root, "ws");
      await mkdir(wsDir, { recursive: true });
      const store = new LocalCasStore(casDir);
      await store.init();
      const ledger = new LocalLedger(dbPath);
      try {
        const meta: ProjectMeta = {
          projectId: "proj-suite-upgrade-110",
          name: "Legacy 1.0.0 Project",
          engineId: "three-3d",
          skeletonId: "blank",
          servingProfile: "standard-static",
          createdAt: "2026-12-01T00:00:00.000Z",
        };
        const baseProfile: PlaytestProfile = {
          engineId: "three-3d",
          skeletonId: "blank",
          gameplayMode: "action",
          viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
          bootTimeoutMs: 8_000,
          requiresWebGL: false,
          requiresPressMakeHook: true,
          allowSmokePromotion: false,
          mandatoryAssertions: ["boot_no_errors"],
          defaultSeed: 42,
          defaultSceneId: "circuit",
        };

        ledger.createProject(meta, { profile: baseProfile, expectedSuiteVersion: "1.0.0" });
        await writeFile(path.join(wsDir, "src.txt"), "v1", "utf8");
        const snap1 = await store.snapshotSource(wsDir);
        const digest1 = sha256Hex("artifact-v1-100");
        const epoch1 = ledger.bumpWorkerEpoch(meta.projectId);
        const att1 = ledger.beginOrReplayAttempt(
          {
            commandId: "cmd-legacy-v1",
            projectId: meta.projectId,
            kind: "create",
            prompt: "v1 under 1.0.0",
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: epoch1,
            createdAt: "2026-12-01T00:00:00.000Z",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
          "att-legacy-v1",
        );
        ledger.recordAttemptBuildCandidate({
          projectId: meta.projectId,
          attemptId: att1.attempt.attemptId,
          expectedWorkerEpoch: epoch1,
          sourceRev: snap1.sourceRev,
          artifactDigestHex: digest1,
          seed: 42,
          startSceneId: "circuit",
        });
        const ev100: PlaytestEvidence = PlaytestEvidenceSchema.parse({
          evidenceId: "ev-legacy-100",
          artifactDigestHex: digest1,
          testSuiteVersion: "1.0.0",
          seed: 42,
          startSceneId: "circuit",
          gameplayMode: "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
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
          assertions: [{
            id: "boot_no_errors",
            viewportId: "desktop",
            name: "boot",
            mandatory: true,
            passed: true,
            screenshotPath: "evidence/01-desktop-menu.png",
          }],
          contactSheetPaths: ["evidence/01-desktop-menu.png"],
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: "2026-12-01T00:00:01.000Z",
        });
        const sessionSnap: SessionSnapshot = {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "mock",
          modelId: "mock-v1",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: "2026-12-01T00:00:01.000Z",
        };
        const rev1 = ledger.commitVerifiedRevision({
          projectId: meta.projectId,
          attemptId: att1.attempt.attemptId,
          commandId: att1.attempt.commandId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          expectedWorkerEpoch: epoch1,
          sourceRev: snap1.sourceRev,
          artifactDigestHex: digest1,
          artifactDigestLabel: sha256Base32("artifact-v1-100"),
          evidence: ev100,
          sessionSnapshot: sessionSnap,
          summary: "Legacy v1",
          expectedTestSuiteVersion: "1.0.0",
        });
        expect(rev1.revision.revision).toBe(1);
        expect(ledger.getFastTrackDriftStatus(meta.projectId, 1).hasVerifiedAncestor).toBe(true);

        // Safe forward policy upgrade 1.0.0 -> 1.1.0 succeeds without mutating profile or dropping history.
        expect(() => ledger.registerProjectPolicy(meta.projectId, baseProfile, PLAYTEST_SUITE_VERSION)).not.toThrow();
        expect(ledger.getProjectPolicy(meta.projectId)?.expectedSuiteVersion).toBe(PLAYTEST_SUITE_VERSION);
        expect(ledger.getEvidence("ev-legacy-100")?.testSuiteVersion).toBe("1.0.0");

        // Downgrade 1.1.0 -> 1.0.0 and arbitrary suite changes MUST STILL be rejected.
        expect(() => ledger.registerProjectPolicy(meta.projectId, baseProfile, "1.0.0")).toThrow(PromotionGateError);
        expect(() => ledger.registerProjectPolicy(meta.projectId, baseProfile, "9.9.9")).toThrow(PromotionGateError);

        // After upgrading to 1.1.0, stale 1.0.0 ancestor CANNOT authorize fast-track smoke!
        expect(ledger.getFastTrackDriftStatus(meta.projectId, 1).hasVerifiedAncestor).toBe(false);

        // Candidate commit with finite terminalPlaytest in design-constraints.json rejects stale 1.0.0 AND missing terminalEvidence!
        await writeFile(
          path.join(wsDir, "design-constraints.json"),
          JSON.stringify({
            schemaVersion: 1,
            gameTitle: "Grand Prix",
            engineId: "three-3d",
            coreFantasy: "Race to checkered flag",
            coreLoop: "Drive 3 laps",
            keyChoices: ["Late braking"],
            lockedRules: [],
            visualDirection: {
              palette: ["#ef4444", "#0f172a"],
              camera: "Chase camera",
              readabilityHierarchy: ["Hero car", "Circuit"],
              uiSafeZones: "Keep center clear",
              referenceAssetHashes: [],
            },
            audioDirection: {
              mood: "High-rev F1",
              eventCues: ["engine", "finish"],
            },
            terminalPlaytest: {
              kind: "finite",
              outcomes: [
                {
                  outcome: "cleared",
                  action: "Cross finish line",
                  expected: "Checkered flag dialog",
                  desktop: [{ type: "key", code: "KeyW", holdMs: 300 }],
                  mobile: [{ type: "tap", at: { target: "throttle" }, holdMs: 300 }],
                  metric: { name: "ringsPassed", equals: 3 },
                },
              ],
            },
          }),
          "utf8",
        );
        const snap2 = await store.snapshotSource(wsDir);
        const epoch2 = ledger.bumpWorkerEpoch(meta.projectId);
        const p1 = ledger.getProject(meta.projectId)!.pointers;
        const att2 = ledger.beginOrReplayAttempt(
          {
            commandId: "cmd-upgrade-v2",
            projectId: meta.projectId,
            kind: "edit",
            prompt: "Add finite terminal contract",
            expectedRevision: p1.previewRev!,
            expectedCasVersion: p1.casVersion,
            workerEpoch: epoch2,
            createdAt: "2026-12-09T00:00:00.000Z",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
          "att-upgrade-v2",
        );
        ledger.recordAttemptBuildCandidate({
          projectId: meta.projectId,
          attemptId: att2.attempt.attemptId,
          expectedWorkerEpoch: epoch2,
          sourceRev: snap2.sourceRev,
          artifactDigestHex: digest1,
          seed: 42,
          startSceneId: "circuit",
        });

        // Stale 1.0.0 receipt reuse is rejected!
        expect(() =>
          ledger.commitVerifiedRevision({
            projectId: meta.projectId,
            attemptId: att2.attempt.attemptId,
            commandId: att2.attempt.commandId,
            expectedRevision: p1.previewRev!,
            expectedCasVersion: p1.casVersion,
            expectedWorkerEpoch: epoch2,
            sourceRev: snap2.sourceRev,
            artifactDigestHex: digest1,
            artifactDigestLabel: sha256Base32("artifact-v1-100"),
            evidence: ev100,
            reuseParentEvidence: true,
            sessionSnapshot: sessionSnap,
            summary: "Stale 1.0.0 reuse",
            expectedTestSuiteVersion: PLAYTEST_SUITE_VERSION,
          }),
        ).toThrow(PromotionGateError);

        // Even a 1.1.0 receipt without terminalEvidence is rejected because CAS design-constraints.json declares finite terminalPlaytest!
        const ev110MissingTerminal: PlaytestEvidence = PlaytestEvidenceSchema.parse({
          ...ev100,
          evidenceId: "ev-110-missing-terminal",
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
        });
        expect(() =>
          ledger.commitVerifiedRevision({
            projectId: meta.projectId,
            attemptId: att2.attempt.attemptId,
            commandId: att2.attempt.commandId,
            expectedRevision: p1.previewRev!,
            expectedCasVersion: p1.casVersion,
            expectedWorkerEpoch: epoch2,
            sourceRev: snap2.sourceRev,
            artifactDigestHex: digest1,
            artifactDigestLabel: sha256Base32("artifact-v1-100"),
            evidence: ev110MissingTerminal,
            sessionSnapshot: sessionSnap,
            summary: "Missing terminal evidence",
            expectedTestSuiteVersion: PLAYTEST_SUITE_VERSION,
          }),
        ).toThrow(/terminal_outcome_reachable|terminalPlaytest/);

        const design = JSON.parse(await readFile(path.join(wsDir, "design-constraints.json"), "utf8"));
        const frameDir = `evidence/${att2.attempt.attemptId}/frames`;
        const before = `${frameDir}/before.png`;
        const outcome = `${frameDir}/outcome.png`;
        const restart = `${frameDir}/restart.png`;
        const playingPng = makeRealValidPng(1280, 720, 40);
        const outcomePng = makeRealValidPng(1280, 720, 180);
        const verifiedTerminal = PlaytestEvidenceSchema.parse({
          ...ev110MissingTerminal,
          evidenceId: "ev-110-terminal",
          terminalPlaytest: design.terminalPlaytest,
          assertions: [...ev110MissingTerminal.assertions, {
            id: "terminal_outcome_reachable",
            name: "Terminal outcome",
            viewportId: "desktop",
            mandatory: true,
            passed: true,
            screenshotPath: outcome,
            screenshotSha256Hex: sha256Hex(outcomePng),
          }],
          contactSheetPaths: [...ev110MissingTerminal.contactSheetPaths, before, outcome, restart],
          terminalEvidence: [{
            viewportId: "desktop",
            outcome: "cleared",
            seed: 42,
            sceneId: "circuit",
            baselineTick: 1,
            transitionTick: 30,
            idleComparedTicks: 30,
            reachedPhase: "cleared",
            visibleOutcomeDialogCount: 1,
            outcomeOwner: "shell",
            outcomeRestartClickable: true,
            restartedCleanly: true,
            postRestartSeed: 42,
            postRestartTickAfterReset: 1,
            postRestartAdvancedTick: 4,
            beforeScreenshotPath: before,
            beforeScreenshotSha256Hex: sha256Hex(playingPng),
            outcomeScreenshotPath: outcome,
            outcomeScreenshotSha256Hex: sha256Hex(outcomePng),
            postRestartScreenshotPath: restart,
            postRestartScreenshotSha256Hex: sha256Hex(playingPng),
            consoleErrorCount: 0,
            pageErrorCount: 0,
            passed: true,
          }],
        });
        const commitTerminal = () => ledger.commitVerifiedRevision({
          projectId: meta.projectId,
          attemptId: att2.attempt.attemptId,
          commandId: att2.attempt.commandId,
          expectedRevision: p1.previewRev!,
          expectedCasVersion: p1.casVersion,
          expectedWorkerEpoch: epoch2,
          sourceRev: snap2.sourceRev,
          artifactDigestHex: digest1,
          artifactDigestLabel: sha256Base32("artifact-v1-100"),
          evidence: verifiedTerminal,
          sessionSnapshot: sessionSnap,
          summary: "Verified terminal frames",
          expectedTestSuiteVersion: PLAYTEST_SUITE_VERSION,
        });
        await mkdir(path.join(casDir, frameDir), { recursive: true });
        await writeFile(path.join(casDir, before), playingPng);
        await writeFile(path.join(casDir, restart), playingPng);
        expect(commitTerminal).toThrow(/Terminal outcome screenshot verification failed/);
        await writeFile(path.join(casDir, outcome), playingPng);
        expect(commitTerminal).toThrow(/PNG digest mismatch/);
        await writeFile(path.join(casDir, outcome), outcomePng);
        expect(commitTerminal().revision.revision).toBe(2);
      } finally {
        ledger.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
