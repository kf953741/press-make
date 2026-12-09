import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PiSessionSnapshotSchema,
  PlaytestEvidenceSchema,
  type BuiltArtifact,
  type CodingRunRequest,
  type CodingRunResult,
  type PlaytestEvidence,
  type PlaytestProfile,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { LocalCasStore, LocalLedger, TurnOrchestrator, type PlaytestExecutor } from "@pressmake/core";
import * as core from "@pressmake/core";
import { Godot4EngineAdapter } from "@pressmake/engine-godot-4";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { createDeterministicStudioSession } from "./project-lifecycle.js";
import {
  EncryptedFileSecretStore,
  StudioHost,
  buildDeterministicZip,
  buildMinimalChildEnv,
  computeUnifiedTextDiff,
  extractChatHistoryFromSnapshot,
  extractZipEntries,
  renameInactiveProjectAtDirOp,
  verifyItchHtml5Zip,
  type SecretCipherBackend,
  type StudioMediaProviderHandle,
  CreateProjectRequestSchema,
} from "./index.js";

function makeRealPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4] = rgb[0];
      raw[row + 1 + x * 4 + 1] = rgb[1];
      raw[row + 1 + x * 4 + 2] = rgb[2];
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const releasedLegacyGodotScript = new URL(
  "../../engines/godot-4/test-fixtures/legacy-lantern-hopper-main.gd",
  import.meta.url,
);

const legacyGodotProfile: PlaytestProfile = {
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

function makeTestMediaProvider(
  generateImage: StudioMediaProviderHandle["provider"]["generateImage"],
): StudioMediaProviderHandle {
  return {
    providerAccountId: "fixture-account",
    modelName: "fixture-image",
    provider: {
      id: "fixture-image",
      displayName: "Fixture image provider",
      kind: "local-cli",
      guaranteesIdempotencyKeyDedup: true,
      async isAvailable() { return true; },
      generateImage,
    },
  };
}

function makePassingPlaytestExecutor(hooks?: {
  onRun?: (params: {
    artifact: BuiltArtifact;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    signal?: AbortSignal;
  }) => Promise<void>;
}): PlaytestExecutor {
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      await hooks?.onRun?.(params);
      if (params.signal?.aborted) {
        const err = new Error("Playtest cancelled");
        err.name = "AbortError";
        throw err;
      }
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) =>
        writeFile(frameFor(vp.id), makeRealPng(1, 1, [0, 120, 255])),
      ));
      const ev: PlaytestEvidence = PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          [...params.profile.mandatoryAssertions, ...(params.profile.experienceProbe ? ["representative_action_replayed"] : [])].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
      return ev;
    },
  };
}

describe("@pressmake/studio-host — M0 host lifecycle, env sandbox, credentials, ZIP export & cancel state machine", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-studio-host-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("opens and reopens a template without QA, but verifies the first deliberate tuning save", async () => {
    const targetDir = path.join(tmpRoot, "template-play-only");
    const playtest = makePassingPlaytestExecutor();
    const pass = playtest.run.bind(playtest);
    const verify = vi.spyOn(playtest, "run");
    const host = new StudioHost({ playtest });
    try {
      const created = await host.createProject(CreateProjectRequestSchema.parse({
        targetDir, name: "Instant template", skeletonId: "sunlit-cove",
      }));
      const start = ({ project, projectSessionId }: typeof created) => host.startPreview({
        projectId: project.projectId, projectSessionId, frameAncestorsOrigin: "app://workbench",
      });
      await expect(start(created)).resolves.toMatchObject({ revision: null });
      await host.closeProject();
      const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
      await expect(start(reopened)).resolves.toMatchObject({ revision: null });
      expect((await host.getProjectState()).pointers.previewRev).toBeNull();
      expect(verify).not.toHaveBeenCalled();

      // A failing verifier cannot promote a first tuning edit just because its base is a template.
      verify.mockImplementationOnce(async (...args) => ({
        ...await pass(...args), verificationLevel: "failed", promotable: false,
      }));
      const save = () => host.submitTuningSave({
        projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId,
        expectedRevision: 0, expectedCasVersion: reopened.pointers.casVersion, tuningPatch: { turnRate: 4.1 },
      });
      await expect(save()).resolves.toMatchObject({ committed: false, errorCode: "PLAYTEST_REJECTED" });
      expect((await host.getProjectState()).pointers.previewRev).toBeNull();
      await expect(save()).resolves.toMatchObject({ committed: true, revision: { revision: 1 } });
      expect((await host.getProjectState()).config?.values.turnRate).toBe(4.1);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      await host.closeProject();
    }
  });

  it("commits Blender output and Library adoption with CREDITS through the same fenced CAS turn", async () => {
    const targetDir = path.join(tmpRoot, "asset-write-game");
    const libraryRoot = path.join(tmpRoot, "library");
    const glb = core.generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    await core.importAssetToUserLibrary({
      libraryDir: libraryRoot, targetRelPath: "models/crate.glb", bytes: glb, attribution: { license: "CC0" },
    });
    const assetGate = latch();
    const playtestEntered = latch();
    const liveSource = path.join(targetDir, "src", "main.ts");
    let pause = false;
    let drift: string | undefined;
    const playtest = makePassingPlaytestExecutor({ onRun: async () => {
      if (drift) await writeFile(liveSource, drift);
      if (pause) {
        playtestEntered.resolve();
        await assetGate.promise;
      }
    } });
    const host = new StudioHost({ playtest, libraryRoots: [libraryRoot] });
    const conversion = vi.spyOn(core, "convertBlendToGlb").mockImplementation(async (opts) => {
      expect(opts.workspaceDir).not.toBe(targetDir);
      const ops = core.createRestrictedWorkspaceOps(opts.workspaceDir);
      await ops.writeBytes(opts.outputRelPath, glb);
      return {
        ok: true, inputPath: opts.inputRelPath, outputPath: opts.outputRelPath,
        blenderVersion: "5.2.0", durationMs: 1, inspection: core.inspectGlbBuffer(glb),
      };
    });
    try {
      const created = await host.createProject({
        targetDir, name: "Asset Write Meshes", skeletonId: "sunlit-cove", autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
      const before = await host.getProjectState();
      const revision = { ...ids, expectedRevision: 1, expectedCasVersion: before.pointers.casVersion };
      const use = { ...revision, assetId: "lib0:models/crate.glb", targetPath: "assets/library/crate.glb", turnToken: "library-adopt" };
      const convert = { ...revision, inputRelPath: "assets/mesh.blend", outputRelPath: "assets/converted.glb", turnToken: "convert-glb" };
      await expect(host.useAssetFromLibrary({ ...use, expectedCasVersion: before.pointers.casVersion + 1 }))
        .rejects.toThrow(/Stale revision\/CAS/);
      await expect(host.convertBlendToGlb({ ...convert, expectedRevision: 0 })).rejects.toThrow(/Stale revision\/CAS/);

      const originalSource = await readFile(liveSource, "utf8");
      const editedSource = originalSource + "\n// editor save while managing an asset\n";
      await writeFile(liveSource, editedSource);
      await expect(host.useAssetFromLibrary(use)).resolves.toMatchObject({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT" });
      expect(await readFile(liveSource, "utf8")).toBe(editedSource);
      await expect(lstat(path.join(targetDir, "CREDITS.md"))).rejects.toHaveProperty("code", "ENOENT");
      await writeFile(liveSource, originalSource);

      pause = true;
      const adoption = host.useAssetFromLibrary(use);
      await playtestEntered.promise;
      try {
        await expect(lstat(path.join(targetDir, use.targetPath))).rejects.toHaveProperty("code", "ENOENT");
        await expect(lstat(path.join(targetDir, "CREDITS.md"))).rejects.toHaveProperty("code", "ENOENT");
        await expect(host.convertBlendToGlb(convert)).rejects.toThrow(/Another project write/);
        expect(conversion).not.toHaveBeenCalled();
      } finally {
        pause = false;
        assetGate.resolve();
      }
      await expect(adoption).resolves.toMatchObject({ committed: true, assetResult: { creditsUpdated: true }, revision: { revision: 2 } });
      expect(await readFile(path.join(targetDir, use.targetPath))).toEqual(glb);
      const credits = await readFile(path.join(targetDir, "CREDITS.md"), "utf8");
      expect(credits).toContain("`assets/library/crate.glb`");

      const mid = await host.getProjectState();
      const updatedConvert = { ...convert, expectedRevision: 2, expectedCasVersion: mid.pointers.casVersion };
      drift = editedSource;
      await expect(host.convertBlendToGlb(updatedConvert)).resolves.toMatchObject({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT" });
      await expect(lstat(path.join(targetDir, convert.outputRelPath))).rejects.toHaveProperty("code", "ENOENT");
      expect(await readFile(path.join(targetDir, "CREDITS.md"), "utf8")).toBe(credits);
      expect(await readFile(liveSource, "utf8")).toBe(editedSource);

      drift = undefined;
      await writeFile(liveSource, originalSource);
      await expect(host.convertBlendToGlb({ ...updatedConvert, turnToken: "convert-clean" }))
        .resolves.toMatchObject({ committed: true, assetResult: { outputPath: convert.outputRelPath }, revision: { revision: 3 } });
      expect(await readFile(path.join(targetDir, convert.outputRelPath))).toEqual(glb);
      expect(await readFile(path.join(targetDir, "CREDITS.md"), "utf8")).toContain("`assets/converted.glb`");
      expect((await host.getProjectState()).pointers.casVersion).toBe(mid.pointers.casVersion + 1);
    } finally {
      assetGate.resolve();
      conversion.mockRestore();
      await host.closeProject();
    }
  });

  it("preserves external edits before a tuning save and at promotion, and guards rollback", async () => {
    const targetDir = path.join(tmpRoot, "external-edits");
    const liveFile = path.join(targetDir, "src", "main.ts");
    let writeDuringPlaytest: (() => Promise<void>) | undefined;
    const onRun = vi.fn(async () => { await writeDuringPlaytest?.(); });
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor({ onRun }) });
    try {
      const created = await host.createProject({
        targetDir, name: "External Edits", skeletonId: "sunlit-cove", autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
      const v1 = await host.getProjectState();
      const original = await readFile(liveFile, "utf8");
      const external = original + "\n// saved outside Workbench\n";
      const tune = () => host.submitTuningSave({
        ...ids, expectedRevision: 1, expectedCasVersion: v1.pointers.casVersion, tuningPatch: { turnRate: 4.1 },
      });
      const conflict = {
        committed: false, keptRevision: 1, errorCode: "MANUAL_EDIT_CONFLICT",
        workspaceConflict: { reason: "changed", changedFiles: ["src/main.ts"], changedFileCount: 1 },
      };
      onRun.mockClear();
      await writeFile(liveFile, external);
      await expect(tune()).resolves.toMatchObject(conflict);
      expect(onRun).not.toHaveBeenCalled();
      expect(await readFile(liveFile, "utf8")).toBe(external);

      await writeFile(liveFile, original);
      writeDuringPlaytest = () => writeFile(liveFile, external);
      await expect(tune()).resolves.toMatchObject(conflict);
      expect(onRun).toHaveBeenCalledOnce();
      expect(await readFile(liveFile, "utf8")).toBe(external);
      expect((await host.getProjectState()).pointers).toMatchObject({
        previewRev: 1, casVersion: v1.pointers.casVersion,
      });

      writeDuringPlaytest = undefined;
      await writeFile(liveFile, original);
      const v2 = await tune();
      expect(v2.committed, v2.errorMessage).toBe(true);
      const afterTune = await host.getProjectState();
      await writeFile(liveFile, external);
      await expect(host.submitRollback({
        ...ids, targetRevision: 1, expectedRevision: 2, expectedCasVersion: afterTune.pointers.casVersion,
      })).resolves.toMatchObject({ ...conflict, keptRevision: 2 });
      expect(await readFile(liveFile, "utf8")).toBe(external);
      expect((await host.getProjectState()).pointers.previewRev).toBe(2);
    } finally {
      await host.closeProject();
    }
  });

  it("rejects a failed v1 candidate after v2 saves turnRate 4.1, including after rollback to v1", async () => {
    const targetDir = path.join(tmpRoot, "stale-candidate");
    const playtest = makePassingPlaytestExecutor();
    const pass = playtest.run.bind(playtest);
    const play = vi.spyOn(playtest, "run");
    const run = vi.fn();
    const host = new StudioHost({
      playtest,
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            run(req);
            await writeFile(path.join(req.workspaceDir, "src", "failed-candidate.txt"), "isolated draft");
            return base.run(req);
          },
        };
      },
    });
    try {
      const created = await host.createProject({
        targetDir, name: "Stale Candidate", skeletonId: "sunlit-cove", autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
      const v1 = await host.getProjectState();
      expect(v1.config?.values.turnRate).toBe(3.1);
      play.mockImplementationOnce(async (params) => ({
        ...await pass(params), verificationLevel: "failed", promotable: false,
      }));
      const failed = await host.submitAgentTurn({
        ...ids, prompt: "Add an obstacle", expectedRevision: 1, expectedCasVersion: v1.pointers.casVersion,
        maxAiRepairRounds: 0,
      });
      expect(failed).toMatchObject({
        committed: false, errorCode: "PLAYTEST_REJECTED",
        failedDiagnosis: {
          candidateSourceRev: expect.stringMatching(/^[0-9a-f]{64}$/),
          baseline: {
            attemptId: failed.attemptId, baseRevision: 1, baseCasVersion: v1.pointers.casVersion,
            baseSourceRev: v1.revisions[0]!.sourceRev,
          },
        },
      });
      const tuned = await host.submitTuningSave({
        ...ids, expectedRevision: 1, expectedCasVersion: v1.pointers.casVersion, tuningPatch: { turnRate: 4.1 },
      });
      expect(tuned.committed, tuned.errorMessage).toBe(true);
      const v2 = await host.getProjectState();
      const resume = (expectedRevision: number, expectedCasVersion: number) => host.submitAgentTurn({
        ...ids, prompt: "Fix the obstacle", expectedRevision, expectedCasVersion,
        resumeFromCandidateSourceRev: failed.failedDiagnosis!.candidateSourceRev!,
        resumeCandidateBaseline: failed.failedDiagnosis!.baseline!,
      });
      for (const [rev, cas] of [[1, v1.pointers.casVersion], [2, v2.pointers.casVersion]] as const) {
        await expect(resume(rev, cas)).resolves.toMatchObject({
          committed: false, errorCode: "STALE_FAILURE_CANDIDATE", keptRevision: 2,
        });
      }
      const current = await host.getProjectState();
      expect(current.pointers).toMatchObject({ previewRev: 2, casVersion: v2.pointers.casVersion });
      expect(current.config?.values.turnRate).toBe(4.1);
      expect(JSON.parse(await readFile(path.join(targetDir, "src", "config.json"), "utf8")).values.turnRate).toBe(4.1);
      await expect(readFile(path.join(targetDir, "src", "failed-candidate.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      const rollback = await host.submitRollback({
        ...ids, targetRevision: 1, expectedRevision: 2, expectedCasVersion: v2.pointers.casVersion,
      });
      expect(rollback.committed, rollback.errorMessage).toBe(true);
      const rolled = await host.getProjectState();
      await expect(resume(1, rolled.pointers.casVersion)).resolves.toMatchObject({
        committed: false, errorCode: "STALE_FAILURE_CANDIDATE", keptRevision: 1,
      });
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await host.closeProject();
    }
  });

  it("enforces explicit minimal child env whitelist with zero secret/canary leakage on both macOS and Windows", async () => {
    const poisoned = {
      OPENAI_API_KEY: "sk-canary-secret",
      ANTHROPIC_API_KEY: "ant-canary-secret",
      NODE_OPTIONS: "--require /tmp/evil.js",
      ESBUILD_BINARY_PATH: "/tmp/evil-esbuild",
      HTTPS_PROXY: "http://evil-proxy:8080",
      systemroot: "D:\\WinSys",
      path: "C:\\EvilDir;C:\\Windows\\System32",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      HOME: "/Users/alice",
    };

    const winEnv = buildMinimalChildEnv({
      platform: "win32",
      sourceEnv: poisoned,
      controlledTempDir: "D:\\AppTemp",
    });
    expect(winEnv.SystemRoot).toBe("D:\\WinSys");
    expect(winEnv.TEMP).toBe("D:\\AppTemp");
    expect(winEnv.TMP).toBe("D:\\AppTemp");
    expect(winEnv.Path).toContain("D:\\WinSys\\System32");
    expect(winEnv.Path).not.toContain("EvilDir");
    expect(winEnv.OPENAI_API_KEY).toBeUndefined();
    expect(winEnv.NODE_OPTIONS).toBeUndefined();
    expect(winEnv.ESBUILD_BINARY_PATH).toBeUndefined();
    expect(winEnv.HTTPS_PROXY).toBeUndefined();
    expect(winEnv.LOCALAPPDATA).toBeUndefined();

    const macEnv = buildMinimalChildEnv({
      platform: "darwin",
      sourceEnv: poisoned,
      controlledTempDir: "/tmp/app-temp",
    });
    expect(macEnv.TMPDIR).toBe("/tmp/app-temp");
    expect(macEnv.OPENAI_API_KEY).toBeUndefined();
    expect(macEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(macEnv.NODE_OPTIONS).toBeUndefined();
    expect(macEnv.ESBUILD_BINARY_PATH).toBeUndefined();

    // On Windows CI, directly verify assertLocalNonNetworkRootAsync succeeds inside a fresh child
    // Node process running with the exact stripped `buildMinimalChildEnv()`!
    if (process.platform === "win32") {
      const { execFileSync } = await import("node:child_process");
      const sandboxModuleUrl = new URL("../../core/dist/sandbox.js", import.meta.url).href;
      const minimalWinEnv = buildMinimalChildEnv({
        platform: "win32",
        controlledTempDir: tmpRoot,
      });
      const probeOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { assertLocalNonNetworkRootAsync } from ${JSON.stringify(sandboxModuleUrl)}; await assertLocalNonNetworkRootAsync(${JSON.stringify(tmpRoot)}); console.log("OK");`,
        ],
        {
          env: minimalWinEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
        },
      );
      expect(probeOut.trim()).toBe("OK");
    }
  });

  it("encrypts provider secrets outside project directories and never exposes raw keys via listConfiguredProviders", async () => {
    const fakeCipher: SecretCipherBackend = {
      isAvailable: () => true,
      encryptString: async (p) => Buffer.from(`ENC:${Buffer.from(p, "utf8").toString("base64")}`),
      decryptString: async (c) => {
        const s = c.toString("utf8");
        if (!s.startsWith("ENC:")) throw new Error("bad cipher");
        return Buffer.from(s.slice(4), "base64").toString("utf8");
      },
    };
    const secretFile = path.join(tmpRoot, "userData", "secrets.enc.json");
    const store = new EncryptedFileSecretStore(secretFile, fakeCipher);
    await store.setSecret("openai", "sk-canary-top-secret-999");

    const diskText = await readFile(secretFile, "utf8");
    expect(diskText).not.toContain("sk-canary-top-secret-999");
    expect(await store.listConfiguredProviders()).toEqual(["openai"]);
    expect(await store.getSecret("openai")).toBe("sk-canary-top-secret-999");

    await store.deleteSecret("openai");
    expect(await store.listConfiguredProviders()).toEqual([]);
  });

  it("promotes an edited template directly to verified v1 and durably discards a later draft", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const projectDir = path.join(tmpRoot, "template-draft-v1");
    try {
      let project = await host.createProject({
        targetDir: projectDir, name: "Template draft", skeletonId: "sunlit-cove", autoBootstrapV1: false,
      });
      const ids = () => ({ projectId: project.project.projectId, projectSessionId: project.projectSessionId });
      const editTurnRate = async (operationId: string, turnRate: number) => {
        const before = await host.getCreatorSessionState(ids());
        const result = await host.dispatchEditCommand({ ...ids(), command: {
          operationId, projectSessionEpoch: before.projectSessionEpoch, expectedDocumentRevision: before.documentRevision,
          target: { kind: "param" }, patch: { turnRate }, source: "slider",
        } });
        expect(result.result.status).toBe("accepted");
        return result.snapshot;
      };
      const firstDraft = await editTurnRate("edit-v1", 4.1);
      const promoted = await host.createCreatorCheckpoint({
        ...ids(), projectSessionEpoch: firstDraft.projectSessionEpoch, promoteToRevision: true,
      });
      expect(promoted, promoted.reason).toMatchObject({ ok: true, committedRevision: 1 });
      const committed = await host.getProjectState();
      expect(committed.config?.values.turnRate).toBe(4.1);
      expect(committed.pointers.previewRev).toBe(1);
      expect(committed.revisions.map((revision) => revision.revision)).toEqual([1]);

      const secondDraft = await editTurnRate("edit-after-v1", 4.7);
      const stale = await host.undoEditCommand({ ...ids(), projectSessionEpoch: secondDraft.projectSessionEpoch,
        discardDraftAtRevision: secondDraft.documentRevision - 1 });
      expect(stale.result.status).toBe("rejected");
      expect(stale.snapshot.documentView.values.turnRate).toBe(4.7);

      await host.closeProject();
      project = await host.openProject({ projectDir, autoBootstrapV1: false });
      const savedPointers = project.pointers;
      const reopened = await host.getCreatorSessionState(ids());
      expect(reopened.documentView.values.turnRate).toBe(4.7);
      const discarded = await host.undoEditCommand({ ...ids(), projectSessionEpoch: reopened.projectSessionEpoch,
        discardDraftAtRevision: reopened.documentRevision });
      expect(discarded.result.status).toBe("accepted");
      expect(discarded.snapshot).toMatchObject({ dirty: false, canUndo: false, documentView: { values: { turnRate: 4.1 } } });
      expect((await host.getProjectState()).pointers).toMatchObject({
        previewRev: savedPointers.previewRev, casVersion: savedPointers.casVersion,
        publishedRev: savedPointers.publishedRev,
      });

      await host.closeProject();
      project = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(await host.getCreatorSessionState(ids())).toMatchObject({ dirty: false, documentView: { values: { turnRate: 4.1 } } });
    } finally {
      await host.closeProject();
    }
  });

  it("runs zero-key v1 bootstrap, desktop-preview CSP server, tuning save, local user-upload adopt, rollback, ZIP export, cancel, and repair detection", async () => {
    let gatePlaytest: (() => void) | null = null;
    let enteredPlaytest: (() => void) | null = null;
    let holdNextPlaytest = false;

    const playtest = makePassingPlaytestExecutor({
      async onRun({ signal }) {
        if (!holdNextPlaytest) return;
        holdNextPlaytest = false;
        enteredPlaytest?.();
        await new Promise<void>((resolve, reject) => {
          gatePlaytest = resolve;
          signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted by user");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    const host = new StudioHost({ playtest });
    const events: number[] = [];
    host.subscribe((ev) => events.push(ev.seq));

    const projDir = path.join(tmpRoot, "sunlit-project");
    const initial = await host.createProject({
      targetDir: projDir,
      name: "My Cove",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    expect(initial.bootstrapState).toBe("uninitialized");
    expect(initial.pointers.previewRev).toBeNull();

    // 1. Zero-key v1 bootstrap
    const projectId = initial.project.projectId;
    const v1Res = await host.ensureV1Bootstrapped({ projectId });
    expect(v1Res?.committed).toBe(true);
    expect(v1Res?.revision?.revision).toBe(1);

    const stateAfterV1 = await host.getProjectState();
    expect(stateAfterV1.bootstrapState).toBe("ready");
    expect(stateAfterV1.pointers.previewRev).toBe(1);
    expect(stateAfterV1.config?.values.cruiseSpeed).toBeTypeOf("number");

    // 2. Start desktop-preview server with exact Workbench origin & per-mount random nonce
    const preview = await host.startPreview({
      projectId,
      frameAncestorsOrigin: "pressmake://workbench",
    });
    expect(preview.revision).toBe(1);
    expect(preview.bridgeNonce).toHaveLength(48);
    const htmlRes = await fetch(`${preview.baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors pressmake://workbench",
    );
    const jsRes = await fetch(`${preview.baseUrl}/assets/main.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    // 3. Submit tuning save -> v2
    const tuneRes = await host.submitTuningSave({
      projectId,
      expectedRevision: 1,
      expectedCasVersion: stateAfterV1.pointers.casVersion,
      tuningPatch: { cruiseSpeed: 260, boostMultiplier: 1.75 },
    });
    expect(tuneRes.committed).toBe(true);
    expect(tuneRes.revision?.revision).toBe(2);

    // 4. Local image import & adopt -> v3 with `source: "user-upload"` provenance!
    const userBoatPath = path.join(tmpRoot, "my-boat.png");
    await writeFile(userBoatPath, makeRealPng(64, 64, [210, 80, 50]));
    const s2 = await host.getProjectState();
    const adoptRes = await host.importAndAdoptLocalAsset({
      projectId,
      slotId: "hero-boat",
      sourceFilePath: userBoatPath,
      expectedRevision: s2.pointers.previewRev!,
      expectedCasVersion: s2.pointers.casVersion,
    });
    expect(adoptRes.committed).toBe(true);
    expect(adoptRes.revision?.revision).toBe(3);
    const s3 = await host.getProjectState();
    const heroSlot = s3.assetsManifest?.slots.find((s) => s.slotId === "hero-boat");
    expect(heroSlot?.provenance.source).toBe("user-upload");
    expect(heroSlot?.provenance.license).toBe("user-supplied");

    // 5. Export verified v3 to itch.io HTML5 ZIP & verify byte-for-byte unpack!
    const outZip = path.join(tmpRoot, "exports", "my-cove-v3.zip");
    const zipRes = await host.exportRevisionZip({ projectId, revision: 3, outZipPath: outZip });
    expect(zipRes.fileCount).toBeGreaterThanOrEqual(5);
    const zipEntries = extractZipEntries(await readFile(outZip));
    expect(zipEntries.has("index.html")).toBe(true);
    expect(zipEntries.has("assets/main.js")).toBe(true);
    expect(zipEntries.has(heroSlot!.adoptedPath)).toBe(true);

    // 6. Cancel an in-flight turn BEFORE SQLite commit -> status === 'cancelled', v3 preserved!
    // Also verify P1-4 scoped turnToken cancel does NOT cancel an unrelated active turn!
    holdNextPlaytest = true;
    const reachedPlaytest = new Promise<void>((r) => {
      enteredPlaytest = r;
    });
    const pendingTurn = host.submitTuningSave(
      {
        projectId,
        expectedRevision: s3.pointers.previewRev!,
        expectedCasVersion: s3.pointers.casVersion,
        tuningPatch: { cruiseSpeed: 290 },
      },
      { turnToken: "rpc-live-turn-1" },
    );
    await reachedPlaytest;
    const wrongTokenCancel = await host.cancelActiveTurn({ turnToken: "rpc-stale-turn-0" });
    expect(wrongTokenCancel.outcome).toBe("no_active_turn");
    const cancelOutcome = await host.cancelActiveTurn({ turnToken: "rpc-live-turn-1" });
    expect(cancelOutcome.outcome).toBe("cancelled");
    const cancelledRes = await pendingTurn;
    expect(cancelledRes.committed).toBe(false);
    expect(cancelledRes.errorCode).toBe("TURN_CANCELLED");
    expect((await host.getProjectState()).pointers.previewRev).toBe(3);

    // 7. Rollback v3 -> v1 and verify sequence monotonicity
    const sBeforeRb = await host.getProjectState();
    const rbRes = await host.submitRollback({
      projectId,
      targetRevision: 1,
      expectedRevision: sBeforeRb.pointers.previewRev!,
      expectedCasVersion: sBeforeRb.pointers.casVersion,
    });
    expect(rbRes.committed).toBe(true);
    expect((await host.getProjectState()).pointers.previewRev).toBe(1);
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!).toBeGreaterThan(events[i - 1]!);
    }

    // 8. Close, corrupt committed v1 artifact AND its backing blob on disk, reopen -> MUST enter `needs_repair`!
    const v1Digest = v1Res!.revision!.artifactDigestHex;
    await host.closeProject();
    const v1HtmlPath = path.join(projDir, ".pressmake", "cas", "artifacts", v1Digest, "files", "index.html");
    const v1HtmlHash = sha256Hex(await readFile(v1HtmlPath));
    await rm(v1HtmlPath);
    await rm(path.join(projDir, ".pressmake", "cas", "blobs", v1HtmlHash.slice(0, 2), v1HtmlHash), { force: true });

    const repairedCheck = await host.openProject({ projectDir: projDir, autoBootstrapV1: false });
    expect(repairedCheck.needsRepair).toBe(true);
    expect(repairedCheck.bootstrapState).toBe("needs_repair");
    expect(repairedCheck.repairReason).toMatch(/missing or corrupted/i);
    await host.closeProject();
    void gatePlaytest;
  }, 60_000);

  it.each(["close", "cancel"])("%s drains or cancels an import during the CAS candidate write", async (action) => {
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const projectDir = path.join(tmpRoot, "import-project");
    const image = path.join(tmpRoot, "boat.png");
    const entered = latch();
    const release = latch();
    const originalWrite = LocalCasStore.prototype.writeCandidateAsset;
    const write = vi.spyOn(LocalCasStore.prototype, "writeCandidateAsset");
    try {
      const created = await host.createProject({ targetDir: projectDir, name: "Import", skeletonId: "sunlit-cove", autoBootstrapV1: false });
      const projectId = created.project.projectId;
      expect((await host.ensureV1Bootstrapped({ projectId }))?.committed).toBe(true);
      const v1 = await host.getProjectState();
      await writeFile(image, makeRealPng(64, 64, [10, 20, 30]));
      const req = {
        projectId,
        slotId: "hero-boat",
        sourceFilePath: image,
        expectedRevision: 1,
        expectedCasVersion: v1.pointers.casVersion,
      };
      write.mockImplementationOnce(async function (this: LocalCasStore, ...args) {
        entered.resolve();
        await release.promise;
        return originalWrite.apply(this, args);
      });
      const importing = host.importAndAdoptLocalAsset(req, { turnToken: "pending-import" })
        .then((result) => ({ result }), (error: Error) => ({ error }));
      await Promise.race([entered.promise, importing.then((result) => {
        throw new Error(`Import settled before reaching the CAS write: ${JSON.stringify(result)}`);
      })]);

      await expect(host.cancelActiveTurn({ turnToken: "different-turn" }))
        .resolves.toEqual({ outcome: "no_active_turn" });
      let finished = false;
      const cancelling = (action === "close"
        ? host.closeProject()
        : host.cancelActiveTurn({ turnToken: "pending-import" }))
        .finally(() => { finished = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);

      release.resolve();
      await expect(importing).resolves.toMatchObject({ error: { name: "AbortError" } });
      if (action === "cancel") {
        await expect(cancelling).resolves.toEqual({ outcome: "cancelled" });
        await host.closeProject();
      } else {
        await cancelling;
      }

      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(reopened.pointers.previewRev).toBe(1);
      expect(reopened.syncState.activeAttemptId).toBeNull();
      expect(reopened.syncState.syncedCasVersion).toBe(v1.pointers.casVersion);
      const adopted = await host.importAndAdoptLocalAsset(req);
      expect(adopted.committed).toBe(true);
      expect(adopted.revision?.revision).toBe(2);
    } finally {
      release.resolve();
      write.mockRestore();
      await host.closeProject();
    }
  });

  it("keeps a pending valid preview when an invalid handle arrives and rejects stale sessions on copied projects", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const projectDir = path.join(tmpRoot, "preview-project");
    const entered = latch();
    const release = latch();
    const originalVerify = LocalCasStore.prototype.verifySealedArtifact;
    const verify = vi.spyOn(LocalCasStore.prototype, "verifySealedArtifact");
    try {
      const created = await host.createProject({ targetDir: projectDir, name: "Preview", skeletonId: "sunlit-cove", autoBootstrapV1: false });
      const { project, projectSessionId } = created;
      expect((await host.ensureV1Bootstrapped({ projectId: project.projectId }))?.committed).toBe(true);
      verify.mockImplementationOnce(async function (this: LocalCasStore, digest) {
        entered.resolve();
        await release.promise;
        return originalVerify.call(this, digest);
      });
      const req = { projectId: project.projectId, projectSessionId, frameAncestorsOrigin: "pressmake://workbench" };
      const pending = host.startPreview(req);
      // Observe a premature rejection as well as the expected paused verification.
      await Promise.race([entered.promise, pending.then(() => {
        throw new Error("Preview finished before reaching artifact verification");
      })]);
      await expect(host.startPreview({ ...req, projectId: "wrong-project" })).rejects.toThrow(/project handle mismatch/i);
      release.resolve();
      const preview = await pending;
      expect(preview.projectSessionId).toBe(projectSessionId);
      expect((await fetch(preview.baseUrl)).ok).toBe(true);

      await host.closeProject();
      const copy = path.join(tmpRoot, "preview-copy");
      await cp(projectDir, copy, { recursive: true });
      const reopened = await host.openProject({ projectDir: copy, autoBootstrapV1: false });
      expect(reopened.project.projectId).toBe(req.projectId);
      expect(reopened.projectSessionId).not.toBe(projectSessionId);
      await expect(host.startPreview(req)).rejects.toThrow(/project session has changed/i);
      await expect(host.exportRevisionZip({
        projectId: req.projectId,
        projectSessionId,
        revision: 1,
        outZipPath: path.join(tmpRoot, "stale.zip"),
      })).rejects.toThrow(/project session has changed/i);
    } finally {
      release.resolve();
      verify.mockRestore();
      await host.closeProject();
    }
  });

  it("resolves portable relative and moved legacy Stage 1 evidence paths while blocking traversal, and preserves existing DB-bound PlaytestPolicy", async () => {
    const customPaths = [
      "evidence/att-1/frames/desktop-01-boot.png",
      "/old/moved/project/.pressmake/cas/evidence/att-1/frames/mobile-02-title.png",
    ];
    let injectPaths: string[] = customPaths;
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-path-${Math.random().toString(36).slice(2)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: customPaths[vp.id === "desktop" ? 0 : 1],
            })),
          ),
          contactSheetPaths: injectPaths,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 12,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({ playtest });
    const projDir = path.join(tmpRoot, "compat-project");
    const createdCompat = await host.createProject({
      targetDir: projDir,
      name: "Legacy Compat",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const compatId = createdCompat.project.projectId;
    const v1 = await host.ensureV1Bootstrapped({ projectId: compatId });
    expect(v1?.committed).toBe(true);

    const ev = await host.getRevisionEvidence({ projectId: compatId, revision: 1 });
    expect(ev.resolvedFramePaths).toHaveLength(2);
    expect(ev.resolvedFramePaths[0]).toMatch(/\.pressmake[\\/]cas[\\/]evidence[\\/]att-1[\\/]frames[\\/]desktop-01-boot\.png$/);
    expect(ev.resolvedFramePaths[1]).toMatch(/\.pressmake[\\/]cas[\\/]evidence[\\/]att-1[\\/]frames[\\/]mobile-02-title\.png$/);

    // Traversal path MUST be rejected!
    injectPaths = [...customPaths, "../../../etc/passwd"];
    const s1 = await host.getProjectState();
    const v2 = await host.submitTuningSave({
      projectId: compatId,
      expectedRevision: 1,
      expectedCasVersion: s1.pointers.casVersion,
      tuningPatch: { cruiseSpeed: 250 },
    });
    expect(v2.committed).toBe(true);
    await expect(host.getRevisionEvidence({ projectId: compatId, revision: 2 })).rejects.toThrow(
      /escapes project evidence directory/i,
    );

    await host.closeProject();

    // Opening with a DIFFERENT runner suiteVersion MUST preserve the original DB-bound policy ("1.0.0")!
    const otherHost = new StudioHost({
      playtest: {
        suiteVersion: "9.9.9-different",
        async run(params) {
          const base = await playtest.run(params);
          return { ...base, testSuiteVersion: "9.9.9-different" };
        },
      },
    });
    const reopened = await otherHost.openProject({ projectDir: projDir, autoBootstrapV1: false });
    expect(reopened.needsRepair).toBe(false);
    expect(reopened.pointers.previewRev).toBe(2);
    // Attempt to save under mismatched suiteVersion MUST be blocked by the immutable DB-bound "1.0.0" policy!
    await expect(
      otherHost.submitTuningSave({
        projectId: reopened.project.projectId,
        expectedRevision: 2,
        expectedCasVersion: reopened.pointers.casVersion,
        tuningPatch: { cruiseSpeed: 260 },
      }),
    ).rejects.toThrow(/Refusing to overwrite immutable PlaytestPolicy/i);
    await otherHost.closeProject();
  }, 60_000);

  it("preserves concurrent secret writes and rejects inconsistent ZIP central directories", async () => {
    // 1. P1-7: Concurrent setSecret writes MUST NOT lose either provider!
    const fakeCipher: SecretCipherBackend = {
      isAvailable: async () => true,
      encryptString: async (p) => {
        await new Promise((r) => setTimeout(r, 15));
        return Buffer.from(`ENC:${Buffer.from(p, "utf8").toString("base64")}`);
      },
      decryptString: async (c) => Buffer.from(c.toString("utf8").slice(4), "base64").toString("utf8"),
    };
    const secStore = new EncryptedFileSecretStore(path.join(tmpRoot, "sec", "creds.enc.json"), fakeCipher);
    await Promise.all([
      secStore.setSecret("openai", "sk-first-secret"),
      secStore.setSecret("anthropic", "ant-second-secret"),
    ]);
    expect(await secStore.listConfiguredProviders()).toEqual(["anthropic", "openai"]);
    expect(await secStore.getSecret("openai")).toBe("sk-first-secret");
    expect(await secStore.getSecret("anthropic")).toBe("ant-second-secret");

    // 2. P2-2: Truncating Central Directory + EOCD, mismatched GP flags, and unsupported GP flags MUST be rejected!
    const { buildDeterministicZip } = await import("./index.js");
    const validZip = buildDeterministicZip([{ path: "index.html", data: Buffer.from("<h1>ok</h1>") }]);
    expect(extractZipEntries(validZip).get("index.html")?.toString("utf8")).toBe("<h1>ok</h1>");
    const cdSigIdx = validZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdSigIdx).toBeGreaterThan(0);
    const truncatedNoCd = validZip.subarray(0, cdSigIdx);
    expect(() => extractZipEntries(truncatedNoCd)).toThrow(/End of Central Directory/i);

    const badFlagsMismatch = Buffer.from(validZip);
    badFlagsMismatch.writeUInt16LE(0x0000, 6); // Local header flags != Central Directory flags (0x0800)
    expect(() => extractZipEntries(badFlagsMismatch)).toThrow(/header mismatch/i);

    const badUnsupportedFlags = Buffer.from(validZip);
    badUnsupportedFlags.writeUInt16LE(0x0808, 6); // Bit 3 (data descriptor) unsupported
    badUnsupportedFlags.writeUInt16LE(0x0808, cdSigIdx + 8);
    expect(() => extractZipEntries(badUnsupportedFlags)).toThrow(/Unsupported ZIP general purpose bit flags/i);

  });

  it("serializes parallel opens and closes SQLite on switch, close, and failed snapshot", async () => {
    const playtest = makePassingPlaytestExecutor();
    const host = new StudioHost({ playtest });
    const aValidationEntered = latch();
    const releaseAValidation = latch();
    const releasePreviewClose = latch();
    const releaseOpenSnapshot = latch();
    try {
      const dirA = path.join(tmpRoot, "proj-a");
      const dirB = path.join(tmpRoot, "proj-b");
      const createdA = await host.createProject({ targetDir: dirA, name: "Proj A", skeletonId: "sunlit-cove", autoBootstrapV1: false });
      const v1A = await host.ensureV1Bootstrapped({ projectId: createdA.project.projectId });
      expect(v1A?.committed, v1A?.errorMessage).toBe(true);
      const createdB = await host.createProject({ targetDir: dirB, name: "Proj B", skeletonId: "sunlit-cove", autoBootstrapV1: false });
      const v1B = await host.ensureV1Bootstrapped({ projectId: createdB.project.projectId });
      expect(v1B?.committed).toBe(true);

      // Hold A's real path validation so an implementation that queues after I/O
      // would let B enter first, independent of filesystem scheduling.
      const internal = host as unknown as {
        prevalidateOpenProjectDir: (projectDir: string) => Promise<void>;
        activeProject: { ledger: LocalLedger } | null;
      };
      const existingLedger = internal.activeProject!.ledger;
      const validate = internal.prevalidateOpenProjectDir.bind(host);
      const validateProject = vi.spyOn(internal, "prevalidateOpenProjectDir").mockImplementation(async (dir) => {
        if (dir === dirA) {
          aValidationEntered.resolve();
          await releaseAValidation.promise;
        }
        await validate(dir);
      });
      const opened = Promise.all([
        host.openProject({ projectDir: dirA, autoBootstrapV1: false }),
        host.openProject({ projectDir: dirB, autoBootstrapV1: false }),
      ]);
      await aValidationEntered.promise;
      const validationsWhileABlocked = validateProject.mock.calls.map(([dir]) => dir);
      releaseAValidation.resolve();
      const [o1, o2] = await opened;
      validateProject.mockRestore();
      expect(validationsWhileABlocked).toEqual([dirA]);
      expect(existingLedger.isOpen()).toBe(false);
      expect((await host.getProjectState()).projectSessionId).toBe(o2.projectSessionId);
      expect(o1.project.name).toBe("Proj A");
      expect(o2.project.name).toBe("Proj B");

      // P1-1: Omitting projectId (even when revision/casVersion match!) MUST be rejected without mutating Proj B!
      await expect(
        host.submitTuningSave({
          expectedRevision: 1,
          expectedCasVersion: o2.pointers.casVersion,
          tuningPatch: { cruiseSpeed: 260 },
        } as never),
      ).rejects.toThrow();
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);

      // Wrong projectId on tuning save must also be rejected!
      await expect(
        host.submitTuningSave({
          projectId: o1.project.projectId,
          expectedRevision: 1,
          expectedCasVersion: o2.pointers.casVersion,
          tuningPatch: { cruiseSpeed: 260 },
        }),
      ).rejects.toThrow(/Project handle mismatch/i);

      // Parallel startPreview followed by stopPreview must leave ZERO listening preview ports!
      const settledPreviews = await Promise.allSettled([
        host.startPreview({ projectId: o2.project.projectId, frameAncestorsOrigin: "pressmake://workbench" }),
        host.startPreview({ projectId: o2.project.projectId, frameAncestorsOrigin: "pressmake://workbench" }),
      ]);
      const urls: string[] = [];
      for (const r of settledPreviews) {
        if (r.status === "fulfilled") urls.push(r.value.baseUrl);
      }
      await host.stopPreview();
      for (const u of urls) {
        await expect(fetch(`${u}/`)).rejects.toThrow();
      }

      // 4. P0-4 (Round 2 Repro): Pausing preview server cleanup during closeProject MUST immediately
      // reject any new save attempt before acquiring a SQLite write lease, leaving zero stuck lease!
      await host.startPreview({ projectId: o2.project.projectId, frameAncestorsOrigin: "pressmake://workbench" });
      const previewCloseStarted = latch();
      const activePreviewRef = (host as unknown as {
        activePreview: { server: { close: () => Promise<void> } } | null;
      }).activePreview!;
      const origClose = activePreviewRef.server.close.bind(activePreviewRef.server);
      activePreviewRef.server.close = async () => {
        previewCloseStarted.resolve();
        await releasePreviewClose.promise;
        return origClose();
      };

      const stB = await host.getProjectState();
      const closingLedger = internal.activeProject!.ledger;
      const closingPromise = host.closeProject();
      await previewCloseStarted.promise;
      await expect(
        host.submitTuningSave({
          projectId: stB.project.projectId,
          expectedRevision: 1,
          expectedCasVersion: stB.pointers.casVersion,
          tuningPatch: { cruiseSpeed: 250 },
        }),
      ).rejects.toThrow(/closing or switching/i);
      releasePreviewClose.resolve();
      await closingPromise;
      expect(closingLedger.isOpen()).toBe(false);

      const snapshotEntered = latch();
      const getProjectState = host.getProjectState.bind(host);
      const snapshot = vi.spyOn(host, "getProjectState").mockImplementationOnce(async () => {
        snapshotEntered.resolve();
        await releaseOpenSnapshot.promise;
        return getProjectState();
      });
      const openBeforeClose = host.openProject({ projectDir: dirB, autoBootstrapV1: false });
      await snapshotEntered.promise;
      const queuedClose = host.closeProject();
      const openAfterClose = host.openProject({ projectDir: dirB, autoBootstrapV1: false });
      releaseOpenSnapshot.resolve();
      const [beforeClose, , reopenedB] = await Promise.all([openBeforeClose, queuedClose, openAfterClose]);
      snapshot.mockRestore();
      expect(beforeClose.projectSessionId).not.toBe(reopenedB.projectSessionId);
      expect(reopenedB.syncState.activeAttemptId).toBeNull();
      expect(reopenedB.busyByOtherProcess).toBe(false);
      // Subsequent write succeeds cleanly!
      const nextTune = await host.submitTuningSave({
        projectId: reopenedB.project.projectId,
        expectedRevision: reopenedB.pointers.previewRev!,
        expectedCasVersion: reopenedB.pointers.casVersion,
        tuningPatch: { cruiseSpeed: 270 },
      });
      expect(nextTune.committed).toBe(true);

      // A failure after SQLite was opened (while reading the initial snapshot)
      // must close the newly acquired ledger before surfacing the error.
      let failedLedger: LocalLedger | undefined;
      vi.spyOn(host, "getProjectState").mockImplementationOnce(async () => {
        failedLedger = internal.activeProject?.ledger;
        throw new Error("Injected snapshot failure");
      });
      await expect(host.openProject({ projectDir: dirB, autoBootstrapV1: false })).rejects.toThrow("Injected snapshot failure");
      expect(failedLedger?.isOpen()).toBe(false);
      expect((await host.getHostStatus()).hasActiveProject).toBe(false);

      // 5. P1-2: Replacing `.pressmake/cas/staging` with a symlink/junction MUST be rejected on openProject!
      const outsideDir = path.join(tmpRoot, "outside-cas-target");
      await mkdir(outsideDir, { recursive: true });
      await rm(path.join(dirB, ".pressmake", "cas", "staging"), { recursive: true, force: true });
      await symlink(
        outsideDir,
        path.join(dirB, ".pressmake", "cas", "staging"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await expect(
        host.openProject({ projectDir: dirB, autoBootstrapV1: false }),
      ).rejects.toThrow(/Symlink\/junction forbidden/i);
    } finally {
      releaseAValidation.resolve();
      releasePreviewClose.resolve();
      releaseOpenSnapshot.resolve();
      await host.closeProject();
    }
  }, 60_000);

  it.each(["draft", "sealed"] as const)("supersedes a %s preview while the previous draft server is closing", async (mode) => {
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const closing = latch();
    const allowClose = latch();
    try {
      const snap = await host.createProject({
        targetDir: path.join(tmpRoot, "preview-close-race"),
        name: "Preview Race",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const request = {
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        frameAncestorsOrigin: "pressmake://workbench",
      };
      const first = await host.startDraftPreview(request);
      if (first.superseded) throw new Error("Initial draft preview was unexpectedly superseded");
      const internal = host as unknown as {
        draftPreviewManager: {
          activeDraft: { server: { close: () => Promise<void> } };
          getActiveDraft: () => unknown;
        };
      };
      const previousServer = internal.draftPreviewManager.activeDraft.server;
      const close = previousServer.close.bind(previousServer);
      previousServer.close = async () => {
        closing.resolve();
        await allowClose.promise;
        await close();
      };

      const replacement = mode === "draft"
        ? expect(host.startDraftPreview(request)).resolves.toMatchObject({ superseded: true })
        : expect(host.startPreview(request)).rejects.toThrow(/superseded/i);
      await closing.promise;
      const stop = host.stopPreview();
      allowClose.resolve();
      await stop;
      await replacement;
      await expect(fetch(first.baseUrl)).rejects.toThrow();
      expect(internal.draftPreviewManager.getActiveDraft()).toBeNull();

      const restarted = await host.startDraftPreview(request);
      if (restarted.superseded) throw new Error("A new draft preview must work after stopping the replacement");
      expect(restarted.bridgeNonce).not.toBe(first.bridgeNonce);
      expect((await fetch(restarted.baseUrl)).status).toBe(200);
    } finally {
      allowClose.resolve();
      await host.closeProject();
    }
  });

  it("supports M1 instant draft preview, warm rollback <100ms timing, revision diff summaries, and itch.io ZIP subpath verification", async () => {
    const dir = path.join(tmpRoot, "m1-host-proj");
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    try {
      const snap = await host.createProject({
        targetDir: dir,
        name: "M1 Draft Cove",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      expect(snap.pointers.previewRev).toBeNull();

      // 1. Instant draft preview works BEFORE v1 is bootstrapped and serves `/__pm_bridge_nonce`
      const draftPreview = await host.startPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(draftPreview.revision).toBeNull();
      expect(draftPreview.isPrebuiltSample).toBe(true);
      expect(draftPreview.bridgeNonce.length).toBeGreaterThanOrEqual(32);
      const nonceResp = await fetch(`${draftPreview.baseUrl}/__pm_bridge_nonce`);
      expect(nonceResp.status).toBe(200);
      expect(await nonceResp.json()).toEqual({
        protocolVersion: 1,
        nonce: draftPreview.bridgeNonce,
        parentOrigin: "pressmake://workbench",
      });

      // 2. Bootstrap v1 -> tuning save v2 -> diff summary v2 vs v1
      const v1 = await host.ensureV1Bootstrapped({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      expect(v1?.committed).toBe(true);
      const st1 = await host.getProjectState();
      const v2 = await host.submitTuningSave({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
        expectedRevision: 1,
        expectedCasVersion: st1.pointers.casVersion,
        tuningPatch: { turnRate: 4.3, boostMultiplier: 2.0 },
      });
      expect(v2.committed).toBe(true);

      const diffV2 = await host.getRevisionSummary({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
        revision: 2,
      });
      expect(diffV2.previousRevision?.revision).toBe(1);
      expect(diffV2.configValues.turnRate).toBe(4.3);
      expect(diffV2.previousConfigValues?.turnRate).toBe(3.1);
      expect(diffV2.assetSlots.length).toBeGreaterThanOrEqual(2);

      // 3. Warm rollback timing (<100ms SQL commit gate)
      const st2 = await host.getProjectState();
      const rb = await host.submitRollback({
        projectId: st2.project.projectId,
        projectSessionId: st2.projectSessionId,
        targetRevision: 1,
        expectedRevision: 2,
        expectedCasVersion: st2.pointers.casVersion,
      });
      expect(rb.committed).toBe(true);
      expect(rb.rollbackTimingMs).toBeDefined();
      expect(rb.rollbackTimingMs!.sqlCommitMs).toBeLessThan(process.env.CI ? 500 : 100);
      expect(rb.rollbackTimingMs!.totalMs).toBeGreaterThanOrEqual(rb.rollbackTimingMs!.sqlCommitMs);

      // 4. Valid exported ZIP passes itch.io relative-path verification; broken ZIPs are rejected
      const outZip = path.join(tmpRoot, "m1-export.zip");
      await host.exportRevisionZip({
        projectId: st2.project.projectId,
        projectSessionId: st2.projectSessionId,
        revision: 2,
        outZipPath: outZip,
      });
      const validCheck = verifyItchHtml5Zip(await readFile(outZip));
      expect(validCheck.entry).toBe("index.html");
      expect(validCheck.referencedLocalAssets).toContain("assets/main.js");

      const rootAbsZip = buildDeterministicZip([
        {
          path: "index.html",
          data: Buffer.from('<!doctype html><script src="/assets/main.js"></script>', "utf8"),
        },
        { path: "assets/main.js", data: Buffer.from("console.log(1);", "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(rootAbsZip)).toThrow(/root-absolute/i);

      const externalZip = buildDeterministicZip([
        {
          path: "index.html",
          data: Buffer.from('<!doctype html><script src="https://cdn.example/a.js"></script>', "utf8"),
        },
      ]);
      expect(() => verifyItchHtml5Zip(externalZip)).toThrow(/external reference/i);

      // P1-6 regressions: unquoted src, srcset, CSS url() wrong-case, child HTML escaping mount root, missing JS adoptedPath
      const unquotedMissingZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from("<!doctype html><script src=assets/missing.js></script>", "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(unquotedMissingZip)).toThrow(/missing or wrong-case/i);

      const srcsetMissingZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from('<!doctype html><img srcset="assets/a.png 1x, assets/b.png 2x">', "utf8") },
        { path: "assets/a.png", data: Buffer.from("x", "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(srcsetMissingZip)).toThrow(/missing or wrong-case/i);

      const cssWrongCaseZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from('<!doctype html><link rel="stylesheet" href="./assets/style.css">', "utf8") },
        { path: "assets/style.css", data: Buffer.from('body { background: url("./Hero.PNG"); }', "utf8") },
        { path: "assets/hero.png", data: Buffer.from("x", "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(cssWrongCaseZip)).toThrow(/missing or wrong-case/i);

      const childEscapeZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from('<!doctype html><a href="sub/page.html">go</a>', "utf8") },
        { path: "sub/page.html", data: Buffer.from('<!doctype html><script src="../../escape.js"></script>', "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(childEscapeZip)).toThrow(/escapes ZIP mount root/i);

      const missingAdoptedJsZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from('<!doctype html><script src="./assets/main.js"></script>', "utf8") },
        { path: "assets/main.js", data: Buffer.from('const s = {"adoptedPath":"assets/missing-boat.png"};', "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(missingAdoptedJsZip)).toThrow(/missing or wrong-case/i);

      // P1-6 round 2 regressions: inline style="..." missing asset, JS static `./assets/...` literal missing, valid `data:` srcset accepted!
      const inlineStyleMissingZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from('<!doctype html><div style="background-image:url(./assets/missing.png)"></div>', "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(inlineStyleMissingZip)).toThrow(/missing or wrong-case/i);

      const jsStaticMissingZip = buildDeterministicZip([
        { path: "index.html", data: Buffer.from('<!doctype html><script src="./assets/main.js"></script>', "utf8") },
        { path: "assets/main.js", data: Buffer.from('const img = "./assets/missing-sprite.png";', "utf8") },
      ]);
      expect(() => verifyItchHtml5Zip(jsStaticMissingZip)).toThrow(/missing or wrong-case/i);

      const dataSrcsetValidZip = buildDeterministicZip([
        {
          path: "index.html",
          data: Buffer.from(
            '<!doctype html><img srcset="data:image/png;base64,iVBORw0KGgo= 1x, ./assets/a.png 2x">',
            "utf8",
          ),
        },
        { path: "assets/a.png", data: Buffer.from("x", "utf8") },
      ]);
      expect(verifyItchHtml5Zip(dataSrcsetValidZip).referencedLocalAssets).toContain("assets/a.png");

      // P1-2 regression: opening an invalid/empty directory MUST preserve the currently active project & preview!
      const emptyDir = path.join(tmpRoot, "not-a-project");
      await mkdir(emptyDir, { recursive: true });
      await expect(host.openProject({ projectDir: emptyDir, autoBootstrapV1: false })).rejects.toThrow();
      const stillActive = await host.getProjectState();
      expect(stillActive.project.projectId).toBe(snap.project.projectId);

      // P2-1 regression: failed rollback MUST NOT attach rollbackTimingMs
      const badRb = await host.submitRollback({
        projectId: stillActive.project.projectId,
        projectSessionId: stillActive.projectSessionId,
        targetRevision: 99,
        expectedRevision: stillActive.pointers.previewRev!,
        expectedCasVersion: stillActive.pointers.casVersion,
      });
      expect(badRb.committed).toBe(false);
      expect(badRb.rollbackTimingMs).toBeUndefined();
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it.each(["", " 1x"])("rejects missing 2x ZIP assets after a data: candidate with descriptor %j", (descriptor) => {
    const zip = buildDeterministicZip([
      {
        path: "index.html",
        data: Buffer.from(`<!doctype html><img srcset="data:image/png;base64,AAAA${descriptor}, ./assets/missing-2x.png 2x">`),
      },
    ]);
    expect(() => verifyItchHtml5Zip(zip)).toThrow(/missing or wrong-case ZIP entry: "assets\/missing-2x.png"/);
  });

  it("accepts ZIP srcsets with local candidates and comma-containing data URLs", () => {
    const png = makeRealPng(1, 1, [0, 120, 255]);
    const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
    const svgUrl = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http://www.w3.org/2000/svg%22%20viewBox%3D%220,0,1,1%22/%3E";
    const zip = buildDeterministicZip([
      {
        path: "index.html",
        data: Buffer.from(`<!doctype html>
          <img srcset="${dataUrl}, ./assets/retina.png 2x">
          <img srcset="${svgUrl} 100w, ./assets/boat.png 200w">
          <img srcset="${dataUrl} 1x, ./assets/retina.png 2x">`),
      },
      { path: "assets/boat.png", data: png },
      { path: "assets/retina.png", data: png },
    ]);
    expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toEqual(["assets/boat.png", "assets/retina.png"]);
  });

  it("passes each concurrent image turn's own token and cancels only its provider call", async () => {
    const bothStarted = latch();
    const started = new Map<string, { token: string | undefined; signal: AbortSignal }>();
    const finishImage = new Map<string, () => void>();
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      mediaProviderFactory: ({ turnToken }) => makeTestMediaProvider(
        (req, signal) => new Promise((resolve, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
          finishImage.set(req.idempotencyKey, () => resolve({
            outcome: "completed",
            bytes: makeRealPng(64, 64, [240, 180, 60]),
            mediaType: "image/png",
            provider: "fixture-image",
            model: "fixture-image",
            costUsd: 0,
          }));
          started.set(req.idempotencyKey, { token: turnToken, signal: signal! });
          if (started.size === 2) bothStarted.resolve();
        }),
      ),
    });

    try {
      const created = await host.createProject({
        targetDir: path.join(tmpRoot, "image-turn-tokens"),
        name: "Image turn tokens",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const project = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const v1 = await host.ensureV1Bootstrapped(project);
      expect(v1?.committed).toBe(true);
      const before = await host.getProjectState();
      const req = {
        ...project,
        slotId: "hero-boat",
        prompt: "Lantern boat",
        useCurrentSlotAsReference: false,
        expectedRevision: before.pointers.previewRev!,
        expectedCasVersion: before.pointers.casVersion,
      };
      const a = host.generateAndAdoptAsset({ ...req, idempotencyKey: "image-A", turnToken: "token-A" });
      const b = host.generateAndAdoptAsset({ ...req, idempotencyKey: "image-B" }, { turnToken: "token-B" });
      await Promise.race([
        bothStarted.promise,
        a.then(() => { throw new Error("Image A finished before both started"); }),
        b.then(() => { throw new Error("Image B finished before both started"); }),
      ]);

      expect(started.get("image-A")?.token).toBe("token-A");
      expect(started.get("image-B")?.token).toBe("token-B");
      await expect(host.cancelActiveTurn({ ...project, turnToken: "token-A" })).resolves.toMatchObject({
        outcome: "cancelled",
      });
      await expect(a).rejects.toMatchObject({ name: "AbortError" });
      expect(started.get("image-A")?.signal.aborted).toBe(true);
      expect(started.get("image-B")?.signal.aborted).toBe(false);
      finishImage.get("image-B")!();
      await expect(b).resolves.toMatchObject({ committed: true, keptRevision: 2 });
    } finally {
      await host.closeProject();
    }
  });

  it.each([
    { command: "original", cas: "stale" },
    { command: "retry", cas: "current" },
  ])("recovers a committed $command image adoption using $cas CAS after 201 later attempts", async ({ command, cas }) => {
    const projectDir = path.join(tmpRoot, "image-crash-recovery");
    const provider = makeTestMediaProvider(vi.fn(async () => ({
      outcome: "completed" as const,
      bytes: makeRealPng(64, 64, [240, 180, 60]),
      mediaType: "image/png" as const,
      provider: "fixture-image",
      model: "fixture-image",
      costUsd: 0.025,
    })));
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      mediaProviderFactory: () => provider,
    });
    const recordCompletion = vi.spyOn(LocalLedger.prototype, "recordAssetOpCompletion");
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Image crash recovery",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      expect((await host.ensureV1Bootstrapped({ projectId }))?.committed).toBe(true);
      const before = await host.getProjectState();
      const dbPath = path.join(before.workspaceDir, ".pressmake", "ledger.sqlite");
      const req = {
        projectId,
        slotId: "hero-boat",
        prompt: "Lantern boat",
        useCurrentSlotAsReference: false,
        idempotencyKey: "image-crash-key",
        expectedRevision: before.pointers.previewRev!,
        expectedCasVersion: before.pointers.casVersion,
      };
      const commandBase = "studio-genadopt-" + sha256Hex(
        [projectId, provider.providerAccountId, req.idempotencyKey].join(":"),
      ).slice(0, 24);
      if (command === "retry") {
        const ledger = new LocalLedger(dbPath);
        try {
          const workerEpoch = before.pointers.workerEpoch;
          const original = {
            commandId: commandBase,
            projectId,
            expectedRevision: req.expectedRevision,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch,
            kind: "adopt_asset" as const,
            adoptAsset: { slotId: req.slotId, candidateId: "unused-fixture" },
            createdAt: new Date().toISOString(),
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
          const attempt = ledger.beginAttempt(original, "failed-first-adoption");
          ledger.finishAttemptUnsuccessful({
            ...original,
            attemptId: attempt.attemptId,
            expectedWorkerEpoch: workerEpoch,
            status: "failed",
            errorCode: "FIXTURE",
            errorMessage: "Earlier adoption failed",
          });
        } finally {
          ledger.close();
        }
      }

      let committedAttemptId: string | undefined;
      recordCompletion.mockImplementationOnce(({ costEntry }) => {
        committedAttemptId = costEntry.attemptId;
        throw new Error("Interrupted before image receipt");
      });
      await expect(host.generateAndAdoptAsset(req)).rejects.toThrow("Interrupted before image receipt");
      const afterCrash = await host.getProjectState();
      const committed = afterCrash.revisions[0]!;
      expect(afterCrash.pointers.previewRev).toBe(2);
      expect(afterCrash.costSummary.imageGenerations).toBe(0);
      if (command === "original") {
        expect(committed.commandId).toBe(commandBase);
      } else {
        expect(committed.commandId.startsWith(commandBase + "-r")).toBe(true);
      }

      await host.closeProject();
      const db = new DatabaseSync(dbPath);
      try {
        const inserted = db.prepare(
          "WITH RECURSIVE later(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM later WHERE n < 201) " +
          "INSERT INTO attempts (attempt_id, command_id, request_fingerprint, project_id, " +
          "base_revision, base_cas_version, worker_epoch, kind, status, started_at) " +
          "SELECT 'later-attempt-' || n, 'later-command-' || n, request_fingerprint, project_id, " +
          "base_revision, base_cas_version, worker_epoch, 'edit', 'failed', '2099-01-01T00:00:00.000Z' " +
          "FROM attempts, later WHERE command_id = ?",
        ).run(committed.commandId);
        expect(inserted.changes).toBe(201);
      } finally {
        db.close();
      }

      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      const current = {
        expectedRevision: reopened.pointers.previewRev!,
        expectedCasVersion: reopened.pointers.casVersion,
      };
      const staleRequest = { ...req, projectSessionId: reopened.projectSessionId };
      const currentRequest = { ...staleRequest, ...current };
      const replay = await host.generateAndAdoptAsset(cas === "stale" ? staleRequest : currentRequest);
      expect(replay).toMatchObject({
        attemptId: committedAttemptId,
        committed: true,
        replayed: true,
        keptRevision: 2,
      });
      expect(replay.candidateId).toBeTruthy();
      const again = await host.generateAndAdoptAsset(cas === "stale" ? currentRequest : staleRequest);
      expect(again).toEqual(replay);

      const afterReplay = await host.getProjectState();
      expect(afterReplay.revisions).toEqual(afterCrash.revisions);
      expect(afterReplay.pointers.casVersion).toBe(reopened.pointers.casVersion);
      expect(afterReplay.costSummary.imageGenerations).toBe(1);
      expect(afterReplay.costSummary.totalUsd).toBeCloseTo(0.025);
      expect(provider.provider.generateImage).toHaveBeenCalledTimes(1);
    } finally {
      recordCompletion.mockRestore();
      await host.closeProject();
    }
  }, 60_000);

  it("M2: executes AI turns with self-repair, rule unlock, idempotent generated asset adoption, inline image adoption & cost tracking", async () => {
    const projectDir = path.join(tmpRoot, "m2-studio-proj");
    let providerGenCalls = 0;
    let codingSessionCalls = 0;
    const png64 = makeRealPng(64, 64, [240, 180, 60]);

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ initialSnapshot }) => {
        codingSessionCalls++;
        let snap = initialSnapshot ?? {
          formatVersion: 1 as const,
          adapterKind: "mock" as const,
          provider: "test-ai",
          modelId: "test-model-1",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        };
        return {
          adapterKind: snap.adapterKind,
          async run(req) {
            const cfgPath = path.join(req.workspaceDir, "src", "config.json");
            const cfg = JSON.parse(await readFile(cfgPath, "utf8"));
            if (req.command.kind === "edit" && req.command.prompt.includes("unlock-rule")) {
              const dcPath = path.join(req.workspaceDir, "design-constraints.json");
              const dc = JSON.parse(await readFile(dcPath, "utf8"));
              dc.lockedRules = dc.lockedRules.filter((r: { id: string }) => r.id !== "lock-steering-feel");
              await writeFile(dcPath, JSON.stringify(dc, null, 2), "utf8");
              cfg.values.turnRate = 4.5;
              await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
            } else {
              cfg.values.turnRate = 4.4;
              await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
            }
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Applied AI gameplay improvement",
              inputTokens: 210,
              outputTokens: 90,
              costUsd: 0.004,
              provider: "openai",
              modelId: "gpt-4.1",
              generatedImages: [
                {
                  id: "img-inline-verified-1",
                  filename: "boat.png",
                  mediaType: "image/png",
                  dataBase64: png64.toString("base64"),
                  source: "codex-inline",
                },
              ],
              snapshot: snap,
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return snap;
          },
          async restore(next) {
            snap = next;
          },
        };
      },
      mediaProviderFactory: () => ({
        providerAccountId: "codex-default",
        modelName: "codex-image",
        provider: {
          id: "codex-cli",
          displayName: "Codex Image",
          kind: "local-cli",
          guaranteesIdempotencyKeyDedup: true,
          async isAvailable() {
            return true;
          },
          async generateImage() {
            providerGenCalls++;
            return {
              outcome: "completed",
              bytes: png64,
              mediaType: "image/png",
              provider: "codex-cli",
              model: "codex-image",
              providerJobId: "codex-job-1",
              costUsd: 0,
            };
          },
        },
      }),
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "M2 Studio Test",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(v1?.committed).toBe(true);

      // 1. AI edit turn -> commits v2 and records costSummary
      const st1 = await host.getProjectState();
      const v2 = await host.submitAgentTurn({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
        prompt: "Make steering snappier",
        expectedRevision: 1,
        expectedCasVersion: st1.pointers.casVersion,
      });
      expect(v2.committed, v2.errorMessage).toBe(true);
      expect(v2.assistantMessage).toContain("Applied AI gameplay improvement");

      // 2. AI edit tripping locked rule returns violatedRuleIds, then succeeds with explicit unlock!
      const st2 = await host.getProjectState();
      expect(st2.costSummary.llmTurns).toBeGreaterThanOrEqual(1);
      expect(st2.costSummary.totalInputTokens).toBeGreaterThanOrEqual(210);
      const blocked = await host.submitAgentTurn({
        projectId: st2.project.projectId,
        projectSessionId: st2.projectSessionId,
        prompt: "unlock-rule change steering feel",
        expectedRevision: st2.pointers.previewRev!,
        expectedCasVersion: st2.pointers.casVersion,
      });
      expect(blocked.committed).toBe(false);
      expect(blocked.errorCode).toBe("LOCKED_RULE_VIOLATION");
      expect(blocked.violatedRuleIds).toContain("lock-steering-feel");
      expect(blocked.lockedRuleCandidate?.attemptId).toBe(blocked.attemptId);

      const st2After = await host.getProjectState();
      const { candidateSourceRev, ...baseline } = blocked.lockedRuleCandidate!;
      const callsBeforeApproval = codingSessionCalls;
      const unlocked = await host.submitAgentTurn({
        projectId: st2After.project.projectId,
        projectSessionId: st2After.projectSessionId,
        prompt: "unlock-rule change steering feel",
        expectedRevision: st2After.pointers.previewRev!,
        expectedCasVersion: st2After.pointers.casVersion,
        authorizedRuleChangeIds: blocked.violatedRuleIds,
        resumeFromCandidateSourceRev: candidateSourceRev,
        resumeCandidateBaseline: baseline,
      });
      expect(unlocked.committed, unlocked.errorMessage).toBe(true);
      expect(codingSessionCalls).toBe(callsBeforeApproval);
      expect((await host.getProjectState()).config?.values.turnRate).toBe(4.5);

      // 3. Stale CAS on generateAndAdoptAsset MUST reject BEFORE invoking external media provider!
      const st3 = await host.getProjectState();
      await expect(
        host.generateAndAdoptAsset({
          projectId: st3.project.projectId,
          projectSessionId: st3.projectSessionId,
          slotId: "hero-boat",
          prompt: "Stale CAS request must never bill provider",
          useCurrentSlotAsReference: true,
          idempotencyKey: "idem-stale-cas",
          expectedRevision: st3.pointers.previewRev!,
          expectedCasVersion: st3.pointers.casVersion + 99,
        }),
      ).rejects.toThrow(/Stale revision\/CAS/i);
      expect(providerGenCalls).toBe(0);

      // 3b. Idempotent generateAndAdoptAsset with useCurrentSlotAsReference=true:
      // exact replay after adoption replaces slot image MUST still return persisted result without MISMATCH or double billing!
      const gen1 = await host.generateAndAdoptAsset({
        projectId: st3.project.projectId,
        projectSessionId: st3.projectSessionId,
        slotId: "hero-boat",
        prompt: "Golden steampunk lantern sailboat",
        useCurrentSlotAsReference: true,
        idempotencyKey: "idem-boat-001",
        expectedRevision: st3.pointers.previewRev!,
        expectedCasVersion: st3.pointers.casVersion,
      });
      expect(gen1.committed, gen1.errorMessage).toBe(true);
      expect(providerGenCalls).toBe(1);

      const st4 = await host.getProjectState();
      const gen2 = await host.generateAndAdoptAsset({
        projectId: st4.project.projectId,
        projectSessionId: st4.projectSessionId,
        slotId: "hero-boat",
        prompt: "Golden steampunk lantern sailboat",
        useCurrentSlotAsReference: true,
        idempotencyKey: "idem-boat-001",
        expectedRevision: st4.pointers.previewRev!,
        expectedCasVersion: st4.pointers.casVersion,
      });
      expect(gen2.committed, gen2.errorMessage).toBe(true);
      expect(gen2.revision?.revision).toBe(gen1.revision?.revision);
      expect(providerGenCalls).toBe(1); // Idempotency prevented double generation!

      // Reusing same idempotencyKey with different prompt MUST reject with payload mismatch!
      const st4b = await host.getProjectState();
      await expect(
        host.generateAndAdoptAsset({
          projectId: st4b.project.projectId,
          projectSessionId: st4b.projectSessionId,
          slotId: "hero-boat",
          prompt: "Different prompt reusing old key",
          useCurrentSlotAsReference: true,
          idempotencyKey: "idem-boat-001",
          expectedRevision: st4b.pointers.previewRev!,
          expectedCasVersion: st4b.pointers.casVersion,
        }),
      ).rejects.toThrow(/different payload fingerprint/i);
      expect(providerGenCalls).toBe(1);

      // 4. Inline generated image adoption MUST reject arbitrary unverified bytes and preserve `generated` provenance for verified AI output
      const st5 = await host.getProjectState();
      const unverifiedPng = makeRealPng(32, 32, [10, 20, 30]);
      await expect(
        host.adoptInlineGeneratedImage({
          projectId: st5.project.projectId,
          projectSessionId: st5.projectSessionId,
          slotId: "hero-boat",
          dataBase64: unverifiedPng.toString("base64"),
          expectedRevision: st5.pointers.previewRev!,
          expectedCasVersion: st5.pointers.casVersion,
        }),
      ).rejects.toThrow(/verified AI turn/i);

      const inlineAdopted = await host.adoptInlineGeneratedImage({
        projectId: st5.project.projectId,
        projectSessionId: st5.projectSessionId,
        slotId: "hero-boat",
        dataBase64: png64.toString("base64"),
        expectedRevision: st5.pointers.previewRev!,
        expectedCasVersion: st5.pointers.casVersion,
      });
      expect(inlineAdopted.committed, inlineAdopted.errorMessage).toBe(true);

      const st6 = await host.getProjectState();
      const boatSlotAfterInline = st6.assetsManifest?.slots.find((s) => s.slotId === "hero-boat");
      expect(boatSlotAfterInline?.provenance.source).toBe("generated");
      const rulePin = await host.updateLockedRules({
        projectId: st6.project.projectId,
        projectSessionId: st6.projectSessionId,
        lockedRules: [
          {
            id: "user-pin-cozy",
            statement: "Keep cozy golden-hour lighting",
            lockedAtRevision: st6.pointers.previewRev!,
            category: "visual",
          },
        ],
        expectedRevision: st6.pointers.previewRev!,
        expectedCasVersion: st6.pointers.casVersion,
      });
      expect(rulePin.committed, rulePin.errorMessage).toBe(true);
      const st7 = await host.getProjectState();
      expect(st7.constraints?.lockedRules.map((r) => r.id)).toEqual(["user-pin-cozy"]);
      expect(st7.costSummary.imageGenerations).toBe(1);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M3.1: runs real Playwright dual-viewport Playtest on Three.js 3D (skyward-drift), live tuning, rename & itch.io ZIP", async () => {
    const projectDir = path.join(tmpRoot, "m3-three-3d-real");
    const host = new StudioHost({
      playtest: new PlaywrightPlaytestRunner(),
    });
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Skyward Drift",
        engineId: "three-3d",
        skeletonId: "skyward-drift",
        autoBootstrapV1: false,
      });
      expect(created.project.engineId).toBe("three-3d");
      expect(created.project.skeletonId).toBe("skyward-drift");

      const v1 = await host.ensureV1Bootstrapped({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(v1?.committed, v1?.errorMessage).toBe(true);
      expect(v1?.revision?.revision).toBe(1);

      const st1 = await host.getProjectState();
      const tuned = await host.submitTuningSave({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
        expectedRevision: st1.pointers.previewRev!,
        expectedCasVersion: st1.pointers.casVersion,
        tuningPatch: { turnRate: 20, boostMultiplier: 1.85 },
      });
      expect(tuned.committed, tuned.errorMessage).toBe(true);
      expect(tuned.revision?.revision).toBe(2);

      const renamed = await host.renameProject({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
        name: "Cloud Glider 3D",
      });
      expect(renamed.project.name).toBe("Cloud Glider 3D");
      const metaOnDisk = JSON.parse(
        await readFile(path.join(projectDir, ".pressmake", "project.json"), "utf8"),
      ) as { name: string };
      expect(metaOnDisk.name).toBe("Cloud Glider 3D");

      const zipPath = path.join(tmpRoot, "cloud-glider.zip");
      const exported = await host.exportRevisionZip({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
        revision: 2,
        outZipPath: zipPath,
      });
      expect(exported.fileCount).toBeGreaterThanOrEqual(2);
      const zipBytes = await readFile(zipPath);
      const checked = verifyItchHtml5Zip(zipBytes);
      expect(checked.fileCount).toBeGreaterThanOrEqual(2);
      expect(extractZipEntries(zipBytes).has("index.html")).toBe(true);

      const stats = await host.getProjectStorageStats({
        projectId: st1.project.projectId,
        projectSessionId: st1.projectSessionId,
      });
      expect(stats.blobCount).toBeGreaterThan(0);
      expect(stats.sourceSnapshotCount).toBeGreaterThanOrEqual(2);
    } finally {
      await host.closeProject();
    }
  }, 90_000);

  it("M3.1/M3.2: prunes cold CAS artifacts safely, deterministically rebuilds pruned revision on rollback, and scaffolds Godot 4", async () => {
    const threeDir = path.join(tmpRoot, "m3-cold-prune");
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
    });
    try {
      const created = await host.createProject({
        targetDir: threeDir,
        name: "Cold Prune 3D",
        engineId: "three-3d",
        skeletonId: "skyward-drift",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(base))?.committed).toBe(true);

      for (const turnRate of [18, 20, 22]) {
        const st = await host.getProjectState();
        const res = await host.submitTuningSave({
          ...base,
          expectedRevision: st.pointers.previewRev!,
          expectedCasVersion: st.pointers.casVersion,
          tuningPatch: { turnRate },
        });
        expect(res.committed, res.errorMessage).toBe(true);
      }

      const stBeforePrune = await host.getProjectState();
      const rev1 = stBeforePrune.revisions.find((r) => r.revision === 1)!;
      expect(stBeforePrune.pointers.previewRev).toBe(4);

      const pruned = await host.pruneProjectCache({
        ...base,
        keepRecentArtifacts: 1,
      });
      expect(pruned.removedArtifacts).toBeGreaterThanOrEqual(2);

      // Verify v1 sealed artifact is actually gone from disk before rollback!
      const cas = new LocalCasStore(path.join(threeDir, ".pressmake", "cas"));
      expect(await cas.hasSealedArtifact(rev1.artifactDigestHex)).toBe(false);

      // Roll back to cold-pruned v1 -> StudioHost MUST deterministically rebuild v1 with exact digest match!
      const rb = await host.submitRollback({
        ...base,
        targetRevision: 1,
        expectedRevision: stBeforePrune.pointers.previewRev!,
        expectedCasVersion: stBeforePrune.pointers.casVersion,
      });
      expect(rb.committed, rb.errorMessage).toBe(true);
      expect(rb.revision?.revision).toBe(1);
      expect(rb.revision?.artifactDigestHex).toBe(rev1.artifactDigestHex);
      expect(await cas.hasSealedArtifact(rev1.artifactDigestHex)).toBe(true);
      const stAfterRb = await host.getProjectState();
      expect(stAfterRb.pointers.previewRev).toBe(1);
    } finally {
      await host.closeProject();
    }

    // Also verify Godot 4 project creation + rename lifecycle inside StudioHost
    const godotDir = path.join(tmpRoot, "m3-godot-proj");
    try {
      const createdGodot = await host.createProject({
        targetDir: godotDir,
        name: "Lantern Hopper",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
        autoBootstrapV1: false,
      });
      expect(createdGodot.project.engineId).toBe("godot-4");
      expect(createdGodot.project.skeletonId).toBe("lantern-hopper");
      const godotCfg = await readFile(path.join(godotDir, "project.godot"), "utf8");
      expect(godotCfg).toContain("config/name=");

      const renamed = await host.renameProject({
        projectId: createdGodot.project.projectId,
        projectSessionId: createdGodot.projectSessionId,
        name: "Night Lantern",
      });
      expect(renamed.project.name).toBe("Night Lantern");
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M3.1 regression: serializes pruneProjectCache against concurrent writes and preserves live draft preview", async () => {
    const projectDir = path.join(tmpRoot, "m3-prune-race");
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
    });
    const pruneSpy = vi.spyOn(LocalCasStore.prototype, "pruneCache");
    let holdPrune!: () => void;
    const pruneStarted = latch();
    const pruneGate = new Promise<void>((resolve) => {
      holdPrune = resolve;
    });
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Prune Race",
        engineId: "three-3d",
        skeletonId: "skyward-drift",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };

      // Mount instant draft preview (lives in cas/staging/draft-preview-*) BEFORE v1 exists
      const draftPrev = await host.startPreview({
        ...base,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(draftPrev.isPrebuiltSample).toBe(true);

      // Hold pruneCache in-flight and attempt a concurrent write -> MUST reject cleanly!
      const origPrune = LocalCasStore.prototype.pruneCache;
      pruneSpy.mockImplementationOnce(async function (this: LocalCasStore, policy) {
        pruneStarted.resolve();
        await pruneGate;
        return origPrune.call(this, policy);
      });

      const prunePromise = host.pruneProjectCache({ ...base, keepRecentArtifacts: 1 });
      await pruneStarted.promise;
      await expect(host.ensureV1Bootstrapped(base)).rejects.toThrow(/cache cleanup/i);
      holdPrune();
      await prunePromise;

      // Draft preview endpoint MUST still serve index.html cleanly (staging dir was preserved!)
      const res = await fetch(`${draftPrev.baseUrl}/index.html`);
      expect(res.status).toBe(200);
    } finally {
      pruneSpy.mockRestore();
      holdPrune?.();
      await host.closeProject();
    }
  }, 45_000);

  it("migrates a committed legacy Godot v1 only in the isolated candidate and preserves custom gameplay", async () => {
    const projectDir = path.join(tmpRoot, "legacy-godot-v1");
    const playtest = makePassingPlaytestExecutor();
    const godot = { godotPath: path.join(tmpRoot, "missing-godot") };
    const host = new StudioHost({ playtest, enginesOptions: { godot } });
    const created = await host.createProject({
      targetDir: projectDir,
      name: "Custom Lantern",
      engineId: "godot-4",
      autoBootstrapV1: false,
    });
    await host.closeProject();
    const metaDir = path.join(projectDir, ".pressmake");
    const ledgerPath = path.join(metaDir, "ledger.sqlite");
    const main = "scripts/main.gd";
    const oldTemplate = await readFile(releasedLegacyGodotScript, "utf8");
    const customGameplay = oldTemplate
      .replace("var score := 0", "var score := 25")
      .replace("score += 100", "score += 75 + int(tick % 3)")
      .replace("tuning[k] = parsed[k]", "tuning[k] = parsed[k] # Keep my tuning callback");
    await writeFile(path.join(projectDir, main), customGameplay, "utf8");
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();
    const baseline = await store.snapshotSource(projectDir);
    const db = new DatabaseSync(ledgerPath);
    try {
      db.prepare("UPDATE projects SET playtest_profile_json = ?, baseline_source_rev = ? WHERE project_id = ?")
        .run(JSON.stringify(legacyGodotProfile), baseline.sourceRev, created.project.projectId);
    } finally {
      db.close();
    }

    const buildFixture = async (stage: string, outDir: string): Promise<BuiltArtifact> => {
      const bytes = Buffer.from(await readFile(path.join(stage, main), "utf8"));
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), bytes);
      const manifest = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "godot-4",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [{ path: "index.html", bytes: bytes.length, sha256Hex: sha256Hex(bytes), contentType: "text/html; charset=utf-8" }],
        totalBytes: bytes.length,
      });
      return {
        ...manifest,
        manifest: manifest.canonicalManifest,
        outDir,
        durationMs: 1,
        warnings: [],
        builtFromSourceRev: await store.computeSourceDigest(stage),
      };
    };
    const build = vi.spyOn(Godot4EngineAdapter.prototype, "build").mockImplementation(buildFixture);
    const ledger = new LocalLedger(ledgerPath);
    try {
      const legacyAdapter = new Godot4EngineAdapter(godot);
      const legacyTurn = new TurnOrchestrator({
        project: created.project,
        workspaceDir: projectDir,
        ledger,
        store,
        engine: {
          id: "godot-4",
          displayName: legacyAdapter.displayName,
          scaffold: legacyAdapter.scaffold.bind(legacyAdapter),
          skillsDir: legacyAdapter.skillsDir.bind(legacyAdapter),
          playtestProfile: () => legacyGodotProfile,
          async validate() { return { ok: true, durationMs: 0, issues: [] }; },
          build: buildFixture,
        },
        session: createDeterministicStudioSession(),
        playtest,
      });
      const oldTurnResult = await legacyTurn.execute({
        commandId: "create-legacy-godot",
        projectId: created.project.projectId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        workerEpoch: created.pointers.workerEpoch,
        kind: "create",
        prompt: "Create from the released legacy scaffold",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(oldTurnResult.committed, oldTurnResult.errorMessage).toBe(true);
      const original = oldTurnResult.revision!.sourceRev;
      expect(await store.readSourceFile(original, main)).toBe(customGameplay);
      expect(await legacyAdapter.validate(projectDir, { timeoutMs: 15_000 })).toMatchObject({ ok: false });

      const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(opened.pointers.previewRev).toBe(1);
      expect(opened.needsRepair).toBe(false);
      expect(ledger.getProjectPolicy(created.project.projectId)?.profile.requiresPressMakeHook).toBe(true);
      expect(ledger.getProjectSyncState(created.project.projectId)?.baselineSourceRev).toBe(baseline.sourceRev);
      expect(await readFile(path.join(projectDir, main), "utf8")).toBe(customGameplay);

      const candidate = await host.submitTuningSave({
        projectId: opened.project.projectId,
        projectSessionId: opened.projectSessionId,
        expectedRevision: 1,
        expectedCasVersion: opened.pointers.casVersion,
        tuningPatch: { moveSpeed: 360 },
      });
      expect(candidate.committed, candidate.errorMessage).toBe(true);
      const migrated = (await store.readSourceFile(candidate.revision!.sourceRev, main))!;
      const expectedGameplay = customGameplay
        .replace(/JavaScriptBridge\.eval\("window\.__PRESSMAKE_GODOT_PENDING_PATCH__[^\n]+/, "_pressmake_consume_legacy_patch()")
        .replace(/JavaScriptBridge\.eval\("window\.__PRESSMAKE_GODOT_CLEAR_PATCH__[^\n]+/, "pass");
      expect(migrated.slice(0, expectedGameplay.length)).toBe(expectedGameplay);
      expect(migrated.slice(expectedGameplay.length)).toContain('JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")');
      expect(await store.readSourceFile(original, main)).toBe(customGameplay);
      const validated = await legacyAdapter.validate(projectDir, { timeoutMs: 15_000 });
      expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);
    } finally {
      build.mockRestore();
      await host.closeProject();
      ledger.close();
    }
  });

  it("keeps the legacy pre-v1 Godot policy and baseline paired through failed startup recovery and retry", async () => {
    const projectDir = path.join(tmpRoot, "godot-pre-v1-atomic");
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const created = await host.createProject({
      targetDir: projectDir,
      name: "Legacy Pre-V1",
      engineId: "godot-4",
      autoBootstrapV1: false,
    });
    await host.closeProject();
    const { projectId } = created.project;
    const ledgerPath = path.join(projectDir, ".pressmake", "ledger.sqlite");
    const store = new LocalCasStore(path.join(projectDir, ".pressmake", "cas"));
    await store.init();
    const legacyMain = await readFile(releasedLegacyGodotScript, "utf8");
    await writeFile(path.join(projectDir, "scripts", "main.gd"), legacyMain);
    const { sourceRev } = await store.snapshotSource(projectDir);
    const db = new DatabaseSync(ledgerPath);
    try {
      db.prepare(`UPDATE projects SET playtest_profile_json = ?, baseline_source_rev = ?, pending_sync_source_rev = ?
                  WHERE project_id = ?`)
        .run(JSON.stringify(legacyGodotProfile), sourceRev, sourceRev, projectId);
    } finally {
      db.close();
    }

    const observer = new LocalLedger(ledgerPath);
    const failSnapshot = vi.spyOn(LocalCasStore.prototype, "snapshotSource").mockImplementationOnce(async () => {
      throw new Error("Snapshot interrupted");
    });
    try {
      await expect(host.openProject({ projectDir, autoBootstrapV1: false })).rejects.toThrow("Snapshot interrupted");
      expect(observer.getProjectPolicy(projectId)?.profile).toEqual(legacyGodotProfile);
      expect(observer.getProjectSyncState(projectId)).toMatchObject({
        baselineSourceRev: sourceRev,
        pendingSyncSourceRev: null,
        activeAttemptId: null,
      });
      failSnapshot.mockRestore();

      const original = LocalCasStore.prototype.snapshotSource;
      const observeSnapshot = vi.spyOn(LocalCasStore.prototype, "snapshotSource").mockImplementationOnce(async function (
        this: LocalCasStore, workspaceDir,
      ) {
        expect(observer.getProjectPolicy(projectId)?.profile).toEqual(legacyGodotProfile);
        expect(observer.getProjectSyncState(projectId)?.baselineSourceRev).toBe(sourceRev);
        expect(() => observer.acquireMaintenanceLease(projectId)).toThrow(/busy/i);
        return original.call(this, workspaceDir);
      });
      try {
        const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
        expect(opened.needsRepair).toBe(false);
        expect(observeSnapshot).toHaveBeenCalledOnce();
        const sync = observer.getProjectSyncState(projectId)!;
        expect(sync.baselineSourceRev).not.toBe(sourceRev);
        expect(sync.activeAttemptId).toBeNull();
        const migrated = await store.readSourceFile(sync.baselineSourceRev!, "scripts/main.gd");
        expect(migrated).toContain("_init_web_bridge");
        expect(migrated).not.toContain("JavaScriptBridge.eval");
        expect(observer.getProjectPolicy(projectId)?.profile.requiresPressMakeHook).toBe(true);
      } finally {
        observeSnapshot.mockRestore();
      }
    } finally {
      failSnapshot.mockRestore();
      await host.closeProject();
      observer.close();
    }
  });

  it("takes a maintenance lease before repairing a corrupt warm artifact on open or preview", async () => {
    const projectDir = path.join(tmpRoot, "repair-artifact-lease");
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const created = await host.createProject({
      targetDir: projectDir,
      name: "Repair Lease",
      engineId: "three-3d",
      autoBootstrapV1: false,
    });
    const { projectId } = created.project;
    const observer = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
    const originalRepair = LocalCasStore.prototype.repairSealedArtifactFromBlobs;
    const repair = vi.spyOn(LocalCasStore.prototype, "repairSealedArtifactFromBlobs").mockImplementation(async function (
      this: LocalCasStore, digest,
    ) {
      expect(observer.getProjectSyncState(projectId)?.activeAttemptId).toMatch(/^maint-/);
      expect(() => observer.acquireMaintenanceLease(projectId)).toThrow(/busy/i);
      return originalRepair.call(this, digest);
    });
    try {
      const boot = await host.ensureV1Bootstrapped({ projectId, projectSessionId: created.projectSessionId });
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const index = path.join(boot!.artifact!.outDir, "index.html");
      const intact = await readFile(index);
      const corrupt = async () => {
        await rm(index);
        await writeFile(index, "corrupt");
      };
      const start = () => host.startPreview({
        projectId,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      await corrupt();
      const gc = observer.acquireMaintenanceLease(projectId);
      try {
        await expect(start()).rejects.toThrow(/busy/i);
        expect(repair).not.toHaveBeenCalled();
        expect(await readFile(index, "utf8")).toBe("corrupt");
      } finally {
        observer.releaseMaintenanceLease(projectId, gc.leaseId);
      }
      await start();
      expect(await readFile(index)).toEqual(intact);
      expect(repair).toHaveBeenCalledTimes(1);
      await host.closeProject();

      await corrupt();
      await rm(path.join(path.dirname(path.dirname(index)), "sealed.json"));
      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(reopened.needsRepair, reopened.repairReason).toBe(false);
      expect(await readFile(index)).toEqual(intact);
      expect(repair).toHaveBeenCalledTimes(2);
      expect(observer.getProjectSyncState(projectId)?.activeAttemptId).toBeNull();
    } finally {
      repair.mockRestore();
      await host.closeProject();
      observer.close();
    }
  });

  it("rejects a rename when close starts before commit and returns a rename committed before close", async () => {
    const projectDir = path.join(tmpRoot, "rename-close-boundary");
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    const created = await host.createProject({ targetDir: projectDir, name: "Before", autoBootstrapV1: false });
    const { projectId } = created.project;
    const metaDir = path.join(projectDir, ".pressmake");
    const observer = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
    const mirror = async () => JSON.parse(await readFile(path.join(metaDir, "project.json"), "utf8")).name;
    const acquire = LocalLedger.prototype.acquireMaintenanceLease;
    const release = LocalLedger.prototype.releaseMaintenanceLease;
    let closing: Promise<void> | undefined;
    const acquireSpy = vi.spyOn(LocalLedger.prototype, "acquireMaintenanceLease").mockImplementationOnce(function (
      this: LocalLedger, ...args: Parameters<LocalLedger["acquireMaintenanceLease"]>
    ) {
      const lease = acquire.apply(this, args);
      queueMicrotask(() => { closing = host.closeProject(); });
      return lease;
    });
    try {
      await expect(host.renameProject({ projectId, name: "Cancelled" })).rejects.toThrow(/closing/i);
      await closing;
      expect(await mirror()).toBe("Before");
      expect(observer.getProject(projectId)?.name).toBe("Before");
      expect(observer.getProjectSyncState(projectId)?.activeAttemptId).toBeNull();

      await host.openProject({ projectDir, autoBootstrapV1: false });
      const releaseSpy = vi.spyOn(LocalLedger.prototype, "releaseMaintenanceLease").mockImplementationOnce(function (
        this: LocalLedger, ...args: Parameters<LocalLedger["releaseMaintenanceLease"]>
      ) {
        expect(observer.getProject(projectId)?.name).toBe("Committed");
        closing = host.closeProject();
        return release.apply(this, args);
      });
      try {
        const renamed = await host.renameProject({ projectId, name: "Committed" });
        expect(renamed.project.name).toBe("Committed");
        expect(renamed.syncState.activeAttemptId).toBeNull();
        await closing;
        expect(await mirror()).toBe("Committed");
        expect(observer.getProject(projectId)?.name).toBe("Committed");
      } finally {
        releaseSpy.mockRestore();
      }
    } finally {
      acquireSpy.mockRestore();
      await host.closeProject();
      observer.close();
    }
  });

  it("M3 Round 2 regressions: pruneProjectCache preserves v1 Playtest frames (P1-1), renameProject is atomic on project.json failure (P1-3), and setGodotPath refreshes live Godot session (P1-6)", async () => {
    const projectDir = path.join(tmpRoot, "m3-r2-host-frames");
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
    });
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Frame Keeper",
        engineId: "three-3d",
        skeletonId: "skyward-drift",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(base);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const evBefore = await host.getRevisionEvidence({ ...base, revision: 1 });
      expect(evBefore.evidence.contactSheetPaths.length).toBeGreaterThan(0);

      // P1-1: Pruning cache with minAgeMs=0 MUST preserve ALL v1 Playtest screenshot frames!
      await host.pruneProjectCache({ ...base, keepRecentArtifacts: 1, minAgeMs: 0 });
      for (const framePath of evBefore.evidence.contactSheetPaths) {
        expect((await readFile(framePath)).byteLength).toBeGreaterThan(0);
      }

      // P1-3: If `.pressmake/project.json` cannot be overwritten, renameProject MUST reject cleanly
      //       WITHOUT committing the new name to SQLite or in-memory state!
      const projJsonPath = path.join(projectDir, ".pressmake", "project.json");
      const origProjJson = await readFile(projJsonPath, "utf8");
      await rm(projJsonPath, { force: true });
      await mkdir(projJsonPath, { recursive: true });
      await writeFile(path.join(projJsonPath, "blocker.txt"), "x", "utf8");
      try {
        await expect(
          host.renameProject({ ...base, name: "Should Not Commit" }),
        ).rejects.toThrow();
        const afterFailed = await host.getProjectState();
        expect(afterFailed.project.name).toBe("Frame Keeper");
      } finally {
        await rm(projJsonPath, { recursive: true, force: true });
        await writeFile(projJsonPath, origProjJson, "utf8");
      }
    } finally {
      await host.closeProject();
    }

    // P1-6: setGodotPath refreshes the currently open Godot project's adapter immediately without reopen!
    const godotDir = path.join(tmpRoot, "m3-r2-godot-live-path");
    try {
      await host.createProject({
        targetDir: godotDir,
        name: "Live Godot Refresh",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
        autoBootstrapV1: false,
      });
      const fakeBin = path.join(tmpRoot, "custom-godot-bin");
      const fakeTpl = path.join(tmpRoot, "custom-godot-tpl");
      const prevEngine = (host as unknown as { activeProject: { engine: unknown } }).activeProject.engine;
      host.setGodotPath(fakeBin, fakeTpl);
      const nextEngine = (host as unknown as { activeProject: { engine: { detectEnvironment: () => Promise<{ details?: string }> } } }).activeProject.engine;
      expect(nextEngine).not.toBe(prevEngine);
      const activeEnv = await nextEngine.detectEnvironment();
      expect(activeEnv.details).toBeTruthy();

      // P0-5: Legacy 3c7edf5 Godot project (smoke policy + JavaScriptBridge.eval) upgrades cleanly on open!
      const ledgerPath = path.join(godotDir, ".pressmake", "ledger.sqlite");
      await host.closeProject();
      const db = new DatabaseSync(ledgerPath);
      db.prepare(`UPDATE projects SET playtest_profile_json = ?`).run(
        JSON.stringify(legacyGodotProfile),
      );
      db.close();
      await writeFile(
        path.join(godotDir, "scripts", "main.gd"),
        await readFile(releasedLegacyGodotScript, "utf8"),
        "utf8",
      );
      const reopenedGodot = await host.openProject({ projectDir: godotDir, autoBootstrapV1: false });
      expect(reopenedGodot.needsRepair).toBe(false);
      const migratedGd = await readFile(path.join(godotDir, "scripts", "main.gd"), "utf8");
      expect(migratedGd).toContain("__PRESSMAKE_GODOT__");
      expect(migratedGd).not.toContain("JavaScriptBridge.eval");
    } finally {
      await host.closeProject();
    }

    // P0-1 (close during ZIP export) & P1-3 (normal load/export self-heals corrupted artifact file from blobs!)
    const closeExportDir = path.join(tmpRoot, "m3-r2-close-export");
    try {
      const created = await host.createProject({
        targetDir: closeExportDir,
        name: "Export Lease Close",
        engineId: "three-3d",
        skeletonId: "skyward-drift",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(base);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const digest = boot!.revision!.artifactDigestHex;

      // Corrupt ONLY sealed index.html (unlinking first so CAS blob stays intact) -> normal export & reopen MUST self-heal!
      const sealedHtml = path.join(closeExportDir, ".pressmake", "cas", "artifacts", digest, "files", "index.html");
      await rm(sealedHtml);
      await writeFile(sealedHtml, "CORRUPTED-ON-DISK", "utf8");
      const outZip = path.join(tmpRoot, "healed-export.zip");
      const exportPromise = host.exportRevisionZip({ ...base, revision: 1, outZipPath: outZip });
      const closePromise = host.closeProject();
      await Promise.allSettled([exportPromise, closePromise]);

      // Reopen MUST succeed cleanly with ZERO stale maint-* lease and ZERO needsRepair!
      const reopened = await host.openProject({ projectDir: closeExportDir, autoBootstrapV1: false });
      expect(reopened.needsRepair).toBe(false);
      expect(reopened.busyByOtherProcess).toBe(false);
      const outZip2 = path.join(tmpRoot, "healed-export-2.zip");
      const zipRes = await host.exportRevisionZip({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        outZipPath: outZip2,
      });
      expect(zipRes.fileCount).toBeGreaterThan(0);

      // 4. Round 3 regression: opening a legacy 3c7edf5 Godot 4 project (smoke policy + JavaScriptBridge.eval main.gd)
      //    monotonically upgrades its policy AND updates baseline_source_rev AND prepares v1 candidates cleanly!
      await host.closeProject();
      const legacyGodotDir = path.join(tmpRoot, "legacy-godot-upgrade");
      const createdLg = await host.createProject({
        targetDir: legacyGodotDir,
        name: "Legacy Godot",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
        autoBootstrapV1: false,
      });
      const lgMeta = createdLg.project;
      await host.closeProject();

      const legacyMainGdPath = path.join(legacyGodotDir, "scripts", "main.gd");
      await writeFile(
        legacyMainGdPath,
        await readFile(releasedLegacyGodotScript, "utf8"),
        "utf8",
      );
      const lgStore = new LocalCasStore(path.join(legacyGodotDir, ".pressmake", "cas"));
      await lgStore.init();
      const legacySnap = await lgStore.snapshotSource(legacyGodotDir);
      const lgDb = new DatabaseSync(path.join(legacyGodotDir, ".pressmake", "ledger.sqlite"));
      const legacyPolicyJson = JSON.stringify(legacyGodotProfile);
      lgDb
        .prepare("UPDATE projects SET playtest_profile_json = ?, baseline_source_rev = ? WHERE project_id = ?")
        .run(legacyPolicyJson, legacySnap.sourceRev, lgMeta.projectId);
      lgDb.close();

      // Open via StudioHost -> monotonic policy upgrade + baseline migration!
      const reopenedLegacy = await host.openProject({ projectDir: legacyGodotDir, autoBootstrapV1: false });
      expect(reopenedLegacy.project.engineId).toBe("godot-4");
      expect(reopenedLegacy.needsRepair).toBe(false);
      expect(await readFile(legacyMainGdPath, "utf8")).not.toContain("JavaScriptBridge.eval");
      expect(await readFile(legacyMainGdPath, "utf8")).toContain("__PRESSMAKE_GODOT__");
      await host.closeProject();
      const verifyDb = new LocalLedger(path.join(legacyGodotDir, ".pressmake", "ledger.sqlite"));
      try {
        const pol = verifyDb.getProjectPolicy(lgMeta.projectId);
        expect(pol?.profile.requiresWebGL).toBe(true);
        expect(pol?.profile.requiresPressMakeHook).toBe(true);
        expect(pol?.profile.allowSmokePromotion).toBe(false);
        const sync = verifyDb.getProjectSyncState(lgMeta.projectId);
        expect(sync?.baselineSourceRev).not.toBe(legacySnap.sourceRev);
      } finally {
        verifyDb.close();
      }
      // Also verify Godot4EngineAdapter.prepareCandidateWorkspace upgrades legacy main.gd on an already-committed v1 candidate!
      const legacyCandDir = path.join(tmpRoot, "legacy-v1-cand");
      await lgStore.restoreSource(legacySnap.sourceRev, legacyCandDir);
      expect(await readFile(path.join(legacyCandDir, "scripts", "main.gd"), "utf8")).toContain("JavaScriptBridge.eval");
      const gAdapter = new Godot4EngineAdapter();
      await gAdapter.prepareCandidateWorkspace(legacyCandDir);
      const valAfterPrep = await gAdapter.validate(legacyCandDir, { timeoutMs: 15_000 });
      expect(valAfterPrep.ok, JSON.stringify(valAfterPrep.issues)).toBe(true);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M3.3: runs in-turn playtestCandidateWorkspace (read-only), Plan Mode + Questionnaire, and enforces PLAN_STALE guard", async () => {
    const projectDir = path.join(tmpRoot, "m33-plan-proj");
    const externalStaging = path.join(tmpRoot, "m33-ext-staging");
    let planCallCount = 0;
    const prompts: string[] = [];
    const tokens: string[] = [];
    const slowPlanStarted = latch();
    const releaseSlowPlan = latch();
    const slowFactoryStarted = latch();
    const releaseSlowFactory = latch();
    let failNextFactory = false;

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      externalStagingBaseDir: externalStaging,
      codingSessionFactory: async (ctx) => {
        tokens.push(ctx.turnToken ?? "");
        if (ctx.turnToken === "slow-approval") {
          slowFactoryStarted.resolve();
          await releaseSlowFactory.promise;
        }
        if (failNextFactory) {
          failNextFactory = false;
          throw new Error("temporary factory failure");
        }
        return {
        adapterKind: "pi-sdk",
        async run(req) {
          if (req.mode === "plan") {
            planCallCount++;
            expect(ctx.playtestCandidate).toBeUndefined();
            if (req.userPrompt === "slow plan") {
              slowPlanStarted.resolve();
              await releaseSlowPlan.promise;
            }
            if (!req.questionnaireAnswers) {
              return {
                attemptId: req.attemptId,
                disposition: "settled" as const,
                settled: true,
                cancelled: false,
                finalText: "先确认方向",
                questionnaire: {
                  questionnaireId: `q-${planCallCount}`,
                  title: "选择难度偏好",
                  questions: [
                    { id: "diff", question: "希望难度如何？", options: ["轻松", "硬核"], multiSelect: false },
                  ],
                  createdAt: new Date().toISOString(),
                },
                provider: "mock",
                modelId: "mock-plan",
                inputTokens: 50,
                cachedInputTokens: 20,
                outputTokens: 30,
                costUsd: 0,
                snapshot: await (await createDeterministicStudioSession()).exportSnapshot(),
              };
            }
            return {
              attemptId: req.attemptId,
              disposition: "settled" as const,
              settled: true,
              cancelled: false,
              finalText: "执行计划已生成",
              plan: {
                planId: `plan-${planCallCount}`,
                title: "调整舵向与难度",
                summary: `基于回答 ${JSON.stringify(req.questionnaireAnswers)}`,
                steps: [{ id: "s1", title: "更新 config.json", detail: "提升 turnRate 到 3.9" }],
                prompt: req.userPrompt,
                baseSourceRev: req.baseSourceRev ?? "unknown",
                baseRevision: req.baseRevision ?? 0,
                createdAt: new Date().toISOString(),
              },
              provider: "mock",
              modelId: "mock-plan",
              inputTokens: 60,
              cachedInputTokens: 40,
              outputTokens: 35,
              costUsd: 0,
              snapshot: await (await createDeterministicStudioSession()).exportSnapshot(),
            };
          }
          prompts.push(req.userPrompt);
          const cfgPath = path.join(req.workspaceDir, "src", "config.json");
          const cfg = JSON.parse(await readFile(cfgPath, "utf8"));
          cfg.values.turnRate = 3.9;
          await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
          return {
            attemptId: req.attemptId,
            disposition: "settled" as const,
            settled: true,
            cancelled: false,
            finalText: "已按批准方案更新 turnRate=3.9",
            provider: "mock",
            modelId: "mock-exec",
            inputTokens: 90,
            cachedInputTokens: 60,
            outputTokens: 40,
            costUsd: 0,
            snapshot: await (await createDeterministicStudioSession()).exportSnapshot(),
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async restore() {},
        async exportSnapshot() {
          return (await createDeterministicStudioSession()).exportSnapshot();
        },
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "M33 Plan Studio",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(base);
      expect(boot?.committed).toBe(true);
      const snapV1 = await host.getProjectState();

      const main = path.join(projectDir, "src", "main.ts");
      const pristine = await readFile(main, "utf8");
      await mkdir(path.join(projectDir, "src", "Library"));
      await mkdir(path.join(projectDir, "src", "Obj"));
      await writeFile(path.join(projectDir, "src", "Library", "library.ts"), "export const a = 1;");
      await writeFile(path.join(projectDir, "src", "Obj", "object.ts"), "export const b = 2;");
      await writeFile(main, 'import "./Library/library"; import "./Obj/object";\n' + pristine);
      const ptDirect = await host.playtestCandidateWorkspace({ candidateWorkspaceDir: projectDir });
      expect(ptDirect.ok, ptDirect.summary).toBe(true);
      expect(ptDirect.screenshotDataUrls[0]?.startsWith("data:image/png;base64,")).toBe(true);
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);
      await writeFile(main, pristine);
      await rm(path.join(projectDir, "src", "Library"), { recursive: true });
      await rm(path.join(projectDir, "src", "Obj"), { recursive: true });

      const orphan = path.join(externalStaging, "run-stale");
      await mkdir(orphan, { recursive: true });
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(orphan, old, old);
      await host.pruneProjectCache({ ...base });
      await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });

      for (const [expectedRevision, expectedCasVersion] of [[0, snapV1.pointers.casVersion], [1, 0]]) {
        await expect(host.submitPlanTurn({
          ...base, prompt: "invalid baseline", expectedRevision: expectedRevision!, expectedCasVersion: expectedCasVersion!,
        })).rejects.toMatchObject({ code: "PLAN_STALE" });
      }
      expect(planCallCount).toBe(0);

      // 2. Plan Mode round 1 -> Questionnaire, zero revision committed
      const qRes = await host.submitPlanTurn({
        ...base,
        prompt: "提升操控手感",
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
      });
      expect(qRes.ok).toBe(true);
      expect(qRes.questionnaire?.questions.length).toBe(1);
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);

      // 3. Plan Mode round 2 (with answers) -> bound Plan proposal
      const pRes = await host.submitPlanTurn({
        ...base,
        prompt: "提升操控手感",
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
        questionnaireAnswers: { diff: "硬核" },
      });
      expect(pRes.ok).toBe(true);
      expect(pRes.plan?.baseRevision).toBe(1);
      expect(pRes.plan?.baseSourceRev).toBe(pRes.baseSourceRev);
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);

      const slowApproval = host.submitAgentTurn({
        ...base,
        prompt: "client prompt",
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
        approvedPlanId: pRes.plan!.planId,
        turnToken: "slow-approval",
      });
      const slowApprovalRejected = expect(slowApproval).rejects.toMatchObject({ code: "PLAN_STALE" });
      await slowFactoryStarted.promise;

      // 4. Advance project via tuning save to v2 -> approving stale v1 plan MUST reject with PLAN_STALE!
      const tuneRes = await host.submitTuningSave({
        ...base,
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
        tuningPatch: { turnRate: 3.4 },
      });
      expect(tuneRes.committed, tuneRes.errorMessage).toBe(true);
      const snapV2 = await host.getProjectState();
      releaseSlowFactory.resolve();
      await slowApprovalRejected;
      expect(prompts).toHaveLength(0);
      await expect(
        host.submitAgentTurn({
          ...base,
          prompt: "提升操控手感",
          expectedRevision: 2,
          expectedCasVersion: snapV2.pointers.casVersion,
          approvedPlanId: pRes.plan!.planId,
          expectedBaseSourceRev: pRes.plan!.baseSourceRev,
        }),
      ).rejects.toThrow(/PLAN_STALE/);

      // 5. Re-plan on v2 -> approve & execute -> commits v3!
      const pRes2 = await host.submitPlanTurn({
        ...base,
        prompt: "提升操控手感",
        expectedRevision: 2,
        expectedCasVersion: snapV2.pointers.casVersion,
        questionnaireAnswers: { diff: "硬核" },
        questionnaireQuestions: { diff: "希望难度如何？" },
        turnToken: "plan-v2",
      });
      expect(pRes2.plan?.baseRevision).toBe(2);
      const approval = {
        ...base,
        prompt: "forged replacement prompt",
        expectedRevision: 2,
        expectedCasVersion: snapV2.pointers.casVersion,
        approvedPlanId: pRes2.plan!.planId,
      };
      const validSource = pRes2.plan!.baseSourceRev;
      for (const mismatch of [
        { approvedPlanId: "made-up-plan", expectedBaseSourceRev: validSource },
        { projectId: "another-project" },
        { projectSessionId: "00000000-0000-4000-8000-000000000001" },
        { expectedBaseSourceRev: "forged-source" },
        { expectedCasVersion: 1 },
      ]) {
        await expect(host.submitAgentTurn({ ...approval, ...mismatch })).rejects.toMatchObject({ code: "PLAN_STALE" });
      }
      failNextFactory = true;
      await expect(host.submitAgentTurn(approval)).rejects.toThrow("temporary factory failure");
      pRes2.plan!.title = "tampered client title";
      const results = await Promise.allSettled([
        host.submitAgentTurn({ ...approval, turnToken: "approval-first" }),
        host.submitAgentTurn({ ...approval, turnToken: "approval-concurrent" }),
      ]);
      const [success] = results.filter((result) => result.status === "fulfilled");
      const [conflict] = results.filter((result) => result.status === "rejected");
      expect(conflict?.reason).toMatchObject({ code: "PLAN_STALE" });
      const execRes = success!.value;
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("提升操控手感");
      expect(prompts[0]).toContain("调整舵向与难度");
      expect(prompts[0]).toContain("更新 config.json");
      expect(prompts[0]).toContain("提升 turnRate 到 3.9");
      expect(prompts[0]).toContain("希望难度如何？");
      expect(prompts[0]).toContain("硬核");
      expect(prompts[0]).not.toContain("forged replacement prompt");
      expect(prompts[0]).not.toContain("tampered client title");
      expect(tokens).toContain("plan-v2");
      expect(execRes.committed, execRes.errorMessage).toBe(true);
      expect(execRes.revision?.revision).toBe(3);
      expect(execRes.usage?.cachedInputTokens).toBe(60);

      const snapV3 = await host.getProjectState();
      const slow = host.submitPlanTurn({
        ...base, prompt: "slow plan",
        expectedRevision: 3,
        expectedCasVersion: snapV3.pointers.casVersion,
        questionnaireAnswers: { diff: "轻松" },
        turnToken: "plan-closing",
      });
      const aborted = expect(slow).rejects.toMatchObject({ name: "AbortError" });
      await slowPlanStarted.promise;
      let closed = false;
      const close = host.closeProject().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(false);
      releaseSlowPlan.resolve();
      await aborted;
      await close;
      await expect(host.submitAgentTurn(approval)).rejects.toMatchObject({ code: "PLAN_STALE" });
    } finally {
      releaseSlowFactory.resolve();
      releaseSlowPlan.resolve();
      await host.closeProject();
    }
  }, 60_000);

  it("M5: protects failed candidate CAS snapshot through pruneProjectCache and resumes directly via submitAgentTurn with attachments", async () => {
    const targetDir = path.join(tmpRoot, "m5-resume-host");
    let playtestShouldPass = true;
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        await mkdir(path.join(params.evidenceOutputDir, "frames"), { recursive: true });
        await writeFile(path.join(params.evidenceOutputDir, "frames", "desktop.png"), makeRealPng(16, 16, [20, 120, 220]));
        await writeFile(path.join(params.evidenceOutputDir, "frames", "mobile.png"), makeRealPng(12, 20, [220, 120, 20]));
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          verificationLevel: playtestShouldPass ? "gameplay_verified" : "failed",
          promotable: playtestShouldPass,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136",
            gpuBackend: "test",
            renderMode: "software",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: playtestShouldPass || id !== "real_input_moves_player",
              screenshotPath: `frames/${vp.id}.png`,
              ...(!playtestShouldPass && id === "real_input_moves_player"
                ? { message: `${vp.id} input frozen` }
                : {}),
            })),
          ),
          contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
          consoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const capturedRequests: CodingRunRequest[] = [];
    let observedCandidateMarker: string | null = null;
    const host = new StudioHost({
      playtest,
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          adapterKind: base.adapterKind,
          async run(req) {
            capturedRequests.push(req);
            if (req.mode === "plan") {
              return {
                attemptId: req.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: "Planned with attachment",
                inputTokens: 5,
                outputTokens: 5,
                costUsd: 0,
                provider: "mock",
                modelId: "mock",
                snapshot: await base.exportSnapshot(),
              };
            }
            const markerPath = path.join(req.workspaceDir, "src", "m5-marker.txt");
            try {
              observedCandidateMarker = await readFile(markerPath, "utf8");
            } catch {
              observedCandidateMarker = null;
            }
            if (!req.resumeFromCandidateSourceRev) {
              await writeFile(markerPath, "from-failed-candidate", "utf8");
            } else {
              await writeFile(markerPath, `${observedCandidateMarker ?? ""}+repaired`, "utf8");
            }
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Edited",
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              provider: "mock",
              modelId: "mock",
              snapshot: await base.exportSnapshot(),
            };
          },
          cancel: (id) => base.cancel(id),
          awaitSettled: (id) => base.awaitSettled(id),
          exportSnapshot: () => base.exportSnapshot(),
          restore: (s) => base.restore(s),
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir,
        name: "M5 Resume",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const baseIds = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };
      const boot = await host.ensureV1Bootstrapped(baseIds);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const snap = await host.getProjectState();
      const attachment = {
        id: "img-ref-1",
        name: "sketch.png",
        mediaType: "image/png" as const,
        dataUrl: `data:image/png;base64,${makeRealPng(4, 4, [10, 200, 100]).toString("base64")}`,
      };

      // Verify submitPlanTurn forwards userAttachments
      const planRes = await host.submitPlanTurn({
        ...baseIds,
        prompt: "Inspect sketch",
        expectedRevision: 1,
        expectedCasVersion: snap.pointers.casVersion,
        userAttachments: [attachment],
      });
      expect(planRes.ok).toBe(true);
      expect(capturedRequests.at(-1)?.userAttachments).toEqual([attachment]);

      // 1. Run agent turn that fails playtest -> produces failedDiagnosis with candidateSourceRev + frames
      playtestShouldPass = false;
      const failRes = await host.submitAgentTurn({
        ...baseIds,
        prompt: "Add drifting boss",
        expectedRevision: 1,
        expectedCasVersion: snap.pointers.casVersion,
        maxAiRepairRounds: 0,
      });
      expect(failRes.committed).toBe(false);
      expect(failRes.failedDiagnosis?.stage).toBe("playtest");
      const failedSourceRev = failRes.failedDiagnosis?.candidateSourceRev;
      expect(failedSourceRev).toMatch(/^[0-9a-f]{64}$/);
      expect(failRes.failedDiagnosis?.frames.some((f) => f.viewportId === "desktop")).toBe(true);
      expect(failRes.failedDiagnosis?.frames.some((f) => f.viewportId === "mobile")).toBe(true);

      // 2. Run CAS prune with minAgeMs=0 -> failed candidate sourceRev MUST stay protected!
      await host.pruneProjectCache({
        ...baseIds,
        keepRecentArtifacts: 1,
        minAgeMs: 0,
      });

      // 3. Resume directly from failed candidate snapshot -> sees marker file & commits v2!
      playtestShouldPass = true;
      const repairRes = await host.submitAgentTurn({
        ...baseIds,
        prompt: "Fix input binding",
        expectedRevision: 1,
        expectedCasVersion: snap.pointers.casVersion,
        userAttachments: [attachment],
        resumeFromCandidateSourceRev: failedSourceRev!,
        resumeCandidateBaseline: failRes.failedDiagnosis!.baseline!,
        resumeFailureContext: {
          stage: "playtest",
          summary: failRes.failedDiagnosis!.summaryZh,
          details: failRes.failedDiagnosis!.itemsZh,
          screenshotDataUrls: failRes.failedDiagnosis!.frames.map((f) => f.dataUrl),
        },
        maxAiRepairRounds: 0,
      });
      expect(repairRes.committed, repairRes.errorMessage).toBe(true);
      expect(repairRes.revision?.revision).toBe(2);
      expect(observedCandidateMarker).toBe("from-failed-candidate");
      expect(await readFile(path.join(targetDir, "src", "m5-marker.txt"), "utf8")).toBe("from-failed-candidate+repaired");
      expect(capturedRequests.at(-1)?.userAttachments).toEqual([attachment]);
      expect(capturedRequests.at(-1)?.resumeFromCandidateSourceRev).toBe(failedSourceRev);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M5: supports resetChatSession and compactChatSession for pi-sdk and external CLI snapshots without mutating revisions", async () => {
    const targetDir = path.join(tmpRoot, "m5-chat-session");
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    try {
      const created = await host.createProject({
        targetDir,
        name: "M5 Chat Session",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const snap = await host.getProjectState();
      const revBefore = snap.pointers.previewRev;
      const casBefore = snap.pointers.casVersion;

      // Seed a pi-sdk snapshot with > 6 entries onto v1
      const ledgerPath = path.join(targetDir, ".pressmake", "ledger.sqlite");
      const now = new Date().toISOString();
      const piEntries: Array<Record<string, unknown>> = [
        { type: "model_change", id: "e0", parentId: null, timestamp: now, provider: "openai", modelId: "gpt-5" },
        { type: "thinking_level_change", id: "e1", parentId: "e0", timestamp: now, thinkingLevel: "medium" },
      ];
      let prev = "e1";
      for (let i = 0; i < 8; i++) {
        const id = `m${i}`;
        piEntries.push({
          type: "message",
          id,
          parentId: prev,
          timestamp: now,
          message: i % 2 === 0
            ? { role: "user", content: `Creator request #${i}: tune jump physics and add trails` }
            : { role: "assistant", content: [{ type: "text", text: `Assistant response #${i}: updated physics` }] },
        });
        prev = id;
      }
      const piSnap = PiSessionSnapshotSchema.parse({
        formatVersion: 1,
        adapterKind: "pi-sdk",
        provider: "openai",
        modelId: "gpt-5",
        headerJson: JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: now, cwd: targetDir }),
        entriesJson: JSON.stringify(piEntries),
        activeLeafId: prev,
        savedAt: now,
      });

      const extLedger = new LocalLedger(ledgerPath);
      try {
        extLedger.updateSessionSnapshot(snap.project.projectId, 1, piSnap);
      } finally {
        extLedger.close();
      }

      // Compact pi-sdk snapshot
      const compactedPi = await host.compactChatSession({
        ...ids,
        customInstructions: "保留跳台物理参数决策",
      });
      expect(compactedPi.ok).toBe(true);
      expect(compactedPi.adapterKind).toBe("pi-sdk");
      expect(compactedPi.beforeEntries).toBe(10);
      expect(compactedPi.afterEntries).toBeLessThan(10);
      expect(compactedPi.summary).toContain("保留跳台物理参数决策");

      // Verify persisted snapshot is valid PiSessionSnapshot with valid compaction entry & ancestor chain
      const checkLedger1 = new LocalLedger(ledgerPath);
      try {
        const stored = checkLedger1.getSessionSnapshot(snap.project.projectId, 1);
        expect(stored?.adapterKind).toBe("pi-sdk");
        const parsedStored = PiSessionSnapshotSchema.parse(stored);
        const storedEntries = JSON.parse(parsedStored.entriesJson) as Array<Record<string, unknown>>;
        const compEntry = storedEntries.find((e) => e.type === "compaction");
        expect(compEntry).toBeDefined();
        expect(typeof compEntry?.firstKeptEntryId).toBe("string");
      } finally {
        checkLedger1.close();
      }

      // Calling compact again when entries <= 6 returns cleanly as already concise
      const secondCompact = await host.compactChatSession(ids);
      expect(secondCompact.ok).toBe(true);
      expect(secondCompact.beforeEntries).toBe(secondCompact.afterEntries);

      // Seed codex-cli snapshot and compact -> cliSessionId becomes null & restoreCapability becomes transcript-only
      const codexSnap: SessionSnapshot = {
        formatVersion: 1,
        adapterKind: "codex-cli",
        provider: "codex-cli",
        modelId: "gpt-5.4",
        restoreCapability: "full",
        cliSessionId: "thread-abc-123",
        payloadJson: JSON.stringify({
          revision: 1,
          memoryIsolationVersion: 1,
          transcript: [
            { role: "user", content: "Add water shader" },
            { role: "assistant", content: "Implemented water shader in src/main.ts" },
          ],
        }),
        activeLeafId: null,
        savedAt: now,
      };
      const extLedger2 = new LocalLedger(ledgerPath);
      try {
        extLedger2.updateSessionSnapshot(snap.project.projectId, 1, codexSnap);
      } finally {
        extLedger2.close();
      }
      const compactedCodex = await host.compactChatSession(ids);
      expect(compactedCodex.ok).toBe(true);
      expect(compactedCodex.adapterKind).toBe("codex-cli");
      expect(compactedCodex.afterEntries).toBe(1);

      const checkLedger2 = new LocalLedger(ledgerPath);
      try {
        const stored = checkLedger2.getSessionSnapshot(snap.project.projectId, 1);
        expect(stored?.adapterKind).toBe("codex-cli");
        if (stored?.adapterKind === "codex-cli") {
          expect(stored.cliSessionId).toBeNull();
          expect(stored.restoreCapability).toBe("transcript-only");
          expect(stored.payloadJson).toContain("water shader");
          const payload = JSON.parse(stored.payloadJson) as {
            summary?: unknown;
            memoryIsolationVersion?: number;
            transcript?: Array<{ role?: string; text?: string; at?: string }>;
          };
          expect(payload.summary).toBeUndefined();
          expect(payload.memoryIsolationVersion).toBe(1);
          const adapterReadable = (payload.transcript ?? []).filter(
            (item) => (item.role === "user" || item.role === "assistant") && typeof item.text === "string",
          );
          expect(adapterReadable).toHaveLength(1);
          expect(adapterReadable[0]).toMatchObject({
            role: "assistant",
            text: expect.stringContaining("water shader"),
            at: expect.any(String),
            kind: "compaction",
          });
        }
      } finally {
        checkLedger2.close();
      }

      // Re-compacting a legacy snapshot that had identical `summary` and `transcript[0]` must not duplicate the summary snippet
      const legacyDupSummary = `已压缩 codex-cli 会话上下文：保留水体着色器配置。\n${"保留水浪设置。".repeat(76)}\n保留末尾的泡沫材质。`;
      const legacyDupSnap: SessionSnapshot = {
        formatVersion: 1,
        adapterKind: "codex-cli",
        provider: "codex-cli",
        modelId: "gpt-5.4",
        restoreCapability: "transcript-only",
        cliSessionId: null,
        payloadJson: JSON.stringify({
          compacted: true,
          summary: legacyDupSummary,
          transcript: [
            { role: "assistant", text: legacyDupSummary.replace(/\s+/g, "  "), at: now },
            { role: "user", text: "继续微调水面波浪幅度", at: now },
          ],
        }),
        activeLeafId: null,
        savedAt: now,
      };
      const extLedgerLegacy = new LocalLedger(ledgerPath);
      try {
        extLedgerLegacy.updateSessionSnapshot(snap.project.projectId, 1, legacyDupSnap);
      } finally {
        extLedgerLegacy.close();
      }
      const recompacted = await host.compactChatSession(ids);
      expect(recompacted.ok).toBe(true);
      expect(recompacted.summary.split("保留水体着色器配置").length - 1).toBe(1);
      expect(recompacted.summary).toContain("保留末尾的泡沫材质");
      expect(await host.compactChatSession(ids)).toMatchObject({ beforeEntries: 1, afterEntries: 1 });
      const continuedLedger = new LocalLedger(ledgerPath);
      try {
        continuedLedger.updateSessionSnapshot(snap.project.projectId, 1, {
          ...legacyDupSnap,
          payloadJson: JSON.stringify({
            transcript: [
              { role: "assistant", text: recompacted.summary, at: now, kind: "compaction" },
              { role: "user", text: "调整新的潮汐节奏", at: now },
            ],
          }),
        });
      } finally {
        continuedLedger.close();
      }
      const thirdCompaction = await host.compactChatSession(ids);
      expect(thirdCompaction.summary).toContain("调整新的潮汐节奏");
      expect(thirdCompaction.summary).toContain("保留末尾的泡沫材质");
      expect(thirdCompaction.summary.split("保留水体着色器配置")).toHaveLength(2);

      // Also verify claude-code compaction emits the exact adapter-readable transcript format
      const claudeSnap: SessionSnapshot = {
        formatVersion: 1,
        adapterKind: "claude-code",
        provider: "claude-code",
        modelId: "claude-sonnet-4-6",
        restoreCapability: "full",
        cliSessionId: "claude-sess-42",
        payloadJson: JSON.stringify({
          transcript: [
            { role: "user", text: "Add neon drift trail", at: now },
            { role: "assistant", text: "Added neon trail emitter", at: now },
          ],
        }),
        activeLeafId: null,
        savedAt: now,
      };
      const extLedgerClaude = new LocalLedger(ledgerPath);
      try {
        extLedgerClaude.updateSessionSnapshot(snap.project.projectId, 1, claudeSnap);
      } finally {
        extLedgerClaude.close();
      }
      const compactedClaude = await host.compactChatSession(ids);
      expect(compactedClaude.ok).toBe(true);
      expect(compactedClaude.adapterKind).toBe("claude-code");
      const checkLedgerClaude = new LocalLedger(ledgerPath);
      try {
        const stored = checkLedgerClaude.getSessionSnapshot(snap.project.projectId, 1);
        expect(stored?.adapterKind).toBe("claude-code");
        if (stored?.adapterKind === "claude-code") {
          expect(stored.cliSessionId).toBeNull();
          expect(stored.restoreCapability).toBe("transcript-only");
          const payload = JSON.parse(stored.payloadJson) as {
            transcript?: Array<{ role?: string; text?: string; at?: string }>;
          };
          expect(payload.transcript).toEqual([
            {
              role: "assistant",
              text: expect.stringContaining("neon drift trail"),
              at: expect.any(String),
              kind: "compaction",
            },
          ]);
        }
      } finally {
        checkLedgerClaude.close();
      }

      // Reset chat session -> replaces snapshot with empty mock snapshot & preserves revisions + casVersion
      const resetRes = await host.resetChatSession(ids);
      expect(resetRes).toEqual({ ok: true });
      const snapAfter = await host.getProjectState();
      expect(snapAfter.pointers.previewRev).toBe(revBefore);
      expect(snapAfter.pointers.casVersion).toBe(casBefore);

      const checkLedger3 = new LocalLedger(ledgerPath);
      try {
        const stored = checkLedger3.getSessionSnapshot(snap.project.projectId, 1);
        expect(stored?.adapterKind).toBe("mock");
        if (stored?.adapterKind === "mock") {
          expect(stored.entriesJson).toBe("[]");
        }
      } finally {
        checkLedger3.close();
      }
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M5: manages LAN QR mobile preview lifecycle independently of desktop preview and closes cleanly on project close", async () => {
    const targetDir = path.join(tmpRoot, "m5-lan-preview");
    const host = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    try {
      const created = await host.createProject({
        targetDir,
        name: "M5 LAN Preview",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);

      expect(host.getLanPreviewStatus()).toBeNull();
      const desktopPreview = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      const desktopPort = Number(new URL(desktopPreview.baseUrl).port);
      // Verify deterministic per-project preview port for persistent saves across restarts
      const desktopPreviewAgain = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(Number(new URL(desktopPreviewAgain.baseUrl).port)).toBe(desktopPort);

      const lan = await host.startLanPreview({
        ...ids,
        seed: 77,
        sceneId: "cove-main",
      });
      expect(lan.active).toBe(true);
      expect(lan.port).toBeGreaterThan(0);
      expect(lan.port).not.toBe(desktopPort);
      expect(lan.url).toMatch(new RegExp(`:${lan.port}/s/[a-f0-9]{32}/\\?seed=77&scene=cove-main$`));
      expect(lan.expiresAt).toBeTruthy();
      expect(Date.parse(lan.expiresAt!)).toBeGreaterThan(Date.now() + 60_000);
      expect(lan.allUrls.length).toBeGreaterThanOrEqual(1);
      expect(lan.qrSvg).toContain("<svg");
      expect(lan.qrSvg).toContain("</svg>");
      expect(host.getLanPreviewStatus()).toEqual(lan);

      // Verify LAN HTTP server rejects untokenized / wrong-token paths and serves tokenized path securely
      expect((await fetch(`http://127.0.0.1:${lan.port}/`)).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${lan.port}/s/deadbeef/`)).status).toBe(403);
      const tokenPath = new URL(lan.url).pathname;
      const res = await fetch(`http://127.0.0.1:${lan.port}${tokenPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(await res.text()).not.toContain("/__pm_preview_guard.js");
      expect((await fetch(`http://127.0.0.1:${lan.port}${tokenPath}__pm_bridge_nonce`)).status).toBe(404);

      // Stop LAN preview -> desktop preview stays alive, LAN port closes
      const stoppedPort = lan.port;
      await host.stopLanPreview();
      expect(host.getLanPreviewStatus()).toBeNull();
      await expect(fetch(`http://127.0.0.1:${stoppedPort}/`)).rejects.toThrow();
      expect((await fetch(`${desktopPreview.baseUrl}/`)).status).toBe(200);

      // Restart LAN preview and closeProject -> guarantees zero leaked sockets
      const lan2 = await host.startLanPreview(ids);
      const port2 = lan2.port;
      await host.closeProject();
      expect(host.getLanPreviewStatus()).toBeNull();
      await expect(fetch(`http://127.0.0.1:${port2}/`)).rejects.toThrow();
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("reuses the exact TTS preview audio on adoption and invalidates it for changed inputs or sessions", async () => {
    const targetDir = path.join(tmpRoot, "m5-tts-asset");
    const makeMinimalWavBase64 = () => {
      const sampleRate = 24_000;
      const numSamples = 2400; // 0.1s
      const dataSize = numSamples * 2;
      const buf = Buffer.alloc(44 + dataSize);
      buf.write("RIFF", 0, "ascii");
      buf.writeUInt32LE(36 + dataSize, 4);
      buf.write("WAVE", 8, "ascii");
      buf.write("fmt ", 12, "ascii");
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20); // PCM
      buf.writeUInt16LE(1, 22); // mono
      buf.writeUInt32LE(sampleRate, 24);
      buf.writeUInt32LE(sampleRate * 2, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write("data", 36, "ascii");
      buf.writeUInt32LE(dataSize, 40);
      return buf.toString("base64");
    };
    const wavB64 = makeMinimalWavBase64();
    const ttsCalls: Array<{ text: string; voice: string }> = [];
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      ttsProviderFactory: () => ({
        async generateTts(req) {
          const voice = req.voice ?? "Sadaltager";
          ttsCalls.push({ text: req.text, voice });
          const bytes = Buffer.from(wavB64, "base64");
          bytes.writeInt16LE(ttsCalls.length, 44);
          return {
            bytesBase64: bytes.toString("base64"),
            mediaType: "audio/wav",
            sampleRate: 24_000,
            durationSec: 0.1,
            provider: "gemini-tts",
            model: "gemini-3.1-flash-tts-preview",
            voice,
            costUsd: 0.001,
          };
        },
      }),
    });

    try {
      const created = await host.createProject({
        targetDir,
        name: "M5 TTS",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const snap = await host.getProjectState();

      // 1. Audition-only (adoptIntoProject: false) does not commit a revision
      const synthesis = {
        ...ids,
        text: "欢迎来到阳光海湾",
        voice: "Leda",
        model: "gemini-3.1-flash-tts-preview",
        stylePrompt: "Warm and welcoming",
      };
      const previewOnly = await host.generateTtsAsset({ ...synthesis, adoptIntoProject: false });
      expect(previewOnly.previewCandidateId).toBeTruthy();
      expect(previewOnly.tts.voice).toBe("Leda");
      expect(previewOnly.outputPath).toBeUndefined();
      expect(previewOnly.turnResult).toBeUndefined();
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);

      const adoption = {
        ...synthesis,
        previewCandidateId: previewOnly.previewCandidateId!,
        outputPath: "assets/audio/intro-voice.wav",
        adoptIntoProject: true,
        expectedRevision: 1,
        expectedCasVersion: snap.pointers.casVersion,
      };
      const adopted = await host.generateTtsAsset(adoption);
      expect(adopted.outputPath).toBe("assets/audio/intro-voice.wav");
      expect(adopted.turnResult?.committed, adopted.turnResult?.errorMessage).toBe(true);
      expect(adopted.turnResult?.revision?.revision).toBe(2);
      const writtenWav = await readFile(path.join(targetDir, "assets", "audio", "intro-voice.wav"));
      expect(writtenWav).toEqual(Buffer.from(previewOnly.tts.bytesBase64, "base64"));
      expect(adopted.tts).toEqual(previewOnly.tts);
      expect(ttsCalls).toHaveLength(1);

      const v2 = await host.getProjectState();
      const changed = await host.generateTtsAsset({
        ...adoption, stylePrompt: "Soft and serious",
        expectedRevision: 2, expectedCasVersion: v2.pointers.casVersion,
      });
      expect(changed.turnResult?.committed, changed.turnResult?.errorMessage).toBe(true);
      expect(changed.tts.bytesBase64).not.toBe(previewOnly.tts.bytesBase64);
      expect(ttsCalls).toHaveLength(2);

      const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
      const adoptedAfterReopen = await host.generateTtsAsset({
        ...adoption, projectSessionId: reopened.projectSessionId, expectedRevision: 3,
        expectedCasVersion: reopened.pointers.casVersion,
      });
      expect(adoptedAfterReopen.turnResult?.committed, adoptedAfterReopen.turnResult?.errorMessage).toBe(true);
      expect(ttsCalls).toHaveLength(3);

      const fresh = { ...synthesis, projectSessionId: reopened.projectSessionId, adoptIntoProject: false };
      const regenerated = await host.generateTtsAsset({ ...fresh, idempotencyKey: "regen-voice-1" });
      const second = await host.generateTtsAsset({ ...fresh, idempotencyKey: "regen-voice-2" });
      expect(second.tts.bytesBase64).not.toBe(regenerated.tts.bytesBase64);
      expect(ttsCalls).toHaveLength(5);
      const latest = await host.getProjectState();
      const saveRegeneration = {
        ...adoption, projectSessionId: reopened.projectSessionId,
        expectedRevision: latest.pointers.previewRev!, expectedCasVersion: latest.pointers.casVersion,
        idempotencyKey: "regen-voice-2",
      };
      await expect(host.generateTtsAsset({ ...saveRegeneration, previewCandidateId: regenerated.previewCandidateId! }))
        .rejects.toThrow(/selected speech preview has expired/);
      const saved = await host.generateTtsAsset({ ...saveRegeneration, previewCandidateId: second.previewCandidateId! });
      expect(saved.turnResult?.committed, saved.turnResult?.errorMessage).toBe(true);
      expect(saved.tts.bytesBase64).toBe(second.tts.bytesBase64);
      expect(ttsCalls).toHaveLength(5);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M5R: forwards providerId/modelId overrides and adopts MP3 speech output (.mp3)", async () => {
    const targetDir = path.join(tmpRoot, "m5r-provider-overrides");
    const fakeMp3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xfb, 0x90, 0x00]),
      Buffer.alloc(2048, 0x42),
    ]);
    let seenImageReq: { providerId?: string; modelId?: string } | undefined;
    let seenTtsReq: { providerId?: string; model?: string } | undefined;

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      mediaProviderFactory: () => ({
        providerAccountId: "media-default",
        modelName: "auto-image",
        provider: {
          id: "media-router",
          displayName: "Media Image Generator",
          kind: "byok-http",
          guaranteesIdempotencyKeyDedup: false,
          async isAvailable() { return true; },
          async generateImage(req) {
            seenImageReq = {
              ...(req.providerId ? { providerId: req.providerId } : {}),
              ...(req.modelId ? { modelId: req.modelId } : {}),
            };
            return {
              outcome: "completed",
              bytes: makeRealPng(128, 128, [240, 120, 40]),
              mediaType: "image/png",
              provider: req.providerId ?? "openai",
              model: req.modelId ?? "gpt-image-1",
              providerJobId: "openai-job-1",
              costUsd: 0.02,
            };
          },
        },
      }),
      ttsProviderFactory: () => ({
        async generateTts(req) {
          seenTtsReq = {
            ...(req.providerId ? { providerId: req.providerId } : {}),
            ...(req.model ? { model: req.model } : {}),
          };
          return {
            bytesBase64: fakeMp3.toString("base64"),
            mediaType: "audio/mpeg",
            sampleRate: 44100,
            durationSec: 0.25,
            provider: req.providerId ?? "local-kokoro",
            model: req.model ?? "kokoro-v1",
            voice: req.voice ?? "af_bella",
            costUsd: 0,
          };
        },
      }),
    });

    try {
      const created = await host.createProject({
        targetDir,
        name: "M5R Overrides",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const s1 = await host.getProjectState();
      const slot = s1.assetsManifest!.slots.find((s) => s.kind === "sprite" || s.kind === "poster")!;

      const imgRes = await host.generateAndAdoptAsset({
        ...ids,
        slotId: slot.slotId,
        prompt: "Golden compass",
        providerId: "openai",
        modelId: "gpt-image-1-mini",
        useCurrentSlotAsReference: false,
        expectedRevision: 1,
        expectedCasVersion: s1.pointers.casVersion,
      });
      expect(imgRes.committed, imgRes.errorMessage).toBe(true);
      expect(seenImageReq).toEqual({ providerId: "openai", modelId: "gpt-image-1-mini" });

      const s2 = await host.getProjectState();
      const ttsRes = await host.generateTtsAsset({
        ...ids,
        text: "New high score!",
        providerId: "local-kokoro",
        model: "kokoro-v1",
        voice: "af_bella",
        outputPath: "assets/audio/highscore.wav",
        adoptIntoProject: true,
        expectedRevision: 2,
        expectedCasVersion: s2.pointers.casVersion,
      });
      expect(seenTtsReq).toEqual({ providerId: "local-kokoro", model: "kokoro-v1" });
      expect(ttsRes.outputPath).toBe("assets/audio/highscore.mp3");
      expect(ttsRes.turnResult?.committed, ttsRes.turnResult?.errorMessage).toBe(true);
      const writtenMp3 = await readFile(path.join(targetDir, "assets", "audio", "highscore.mp3"));
      expect(writtenMp3.subarray(0, 3).toString("ascii")).toBe("ID3");
    } finally {
      await host.closeProject();
    }

    // Finding #7: blank project (rev = 0 / previewRev = null) can adopt TTS cleanly with expectedRevision: 0
    const blankDir = path.join(tmpRoot, "m5r-blank-tts-rev0");
    try {
      const createdBlank = await host.createProject({
        targetDir: blankDir,
        name: "M5R Blank Rev0 TTS",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const blankIds = {
        projectId: createdBlank.project.projectId,
        projectSessionId: createdBlank.projectSessionId,
      };
      expect(createdBlank.pointers.previewRev).toBeNull();
      const blankTts = await host.generateTtsAsset({
        ...blankIds,
        text: "Welcome to blank canvas!",
        providerId: "local-kokoro",
        model: "kokoro-v1",
        voice: "af_bella",
        outputPath: "assets/audio/blank-intro.mp3",
        adoptIntoProject: true,
        expectedRevision: 0,
        expectedCasVersion: createdBlank.pointers.casVersion,
      });
      expect(blankTts.outputPath).toBe("assets/audio/blank-intro.mp3");
      expect(blankTts.turnResult?.committed, blankTts.turnResult?.errorMessage).toBe(true);
      expect(blankTts.turnResult?.revision?.revision).toBe(1);
      const writtenBlankMp3 = await readFile(path.join(blankDir, "assets", "audio", "blank-intro.mp3"));
      expect(writtenBlankMp3.subarray(0, 3).toString("ascii")).toBe("ID3");
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M5: persists actual Gemini provider/model provenance across ledger ops, cost ledger, and adopted assets.manifest.json", async () => {
    const targetDir = path.join(tmpRoot, "m5-gemini-image-prov");
    const unconfiguredHost = new StudioHost({ playtest: makePassingPlaytestExecutor() });
    try {
      const created0 = await unconfiguredHost.createProject({
        targetDir: path.join(tmpRoot, "m5-no-media"),
        name: "No Media",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      await unconfiguredHost.ensureV1Bootstrapped({
        projectId: created0.project.projectId,
        projectSessionId: created0.projectSessionId,
      });
      const s0 = await unconfiguredHost.getProjectState();
      await expect(
        unconfiguredHost.generateAndAdoptAsset({
          projectId: s0.project.projectId,
          projectSessionId: s0.projectSessionId,
          slotId: s0.assetsManifest!.slots[0]!.slotId,
          prompt: "boat",
          useCurrentSlotAsReference: false,
          expectedRevision: 1,
          expectedCasVersion: s0.pointers.casVersion,
        }),
      ).rejects.toThrow(/设置.*服务商/);
    } finally {
      await unconfiguredHost.closeProject();
    }

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      mediaProviderFactory: () => ({
        providerAccountId: "media-default",
        modelName: "auto-image",
        provider: {
          id: "media-router",
          displayName: "Media Image Generator",
          kind: "byok-http",
          guaranteesIdempotencyKeyDedup: false,
          async isAvailable() { return true; },
          async generateImage() {
            return {
              outcome: "completed",
              bytes: makeRealPng(128, 128, [30, 180, 240]),
              mediaType: "image/png",
              provider: "google",
              model: "gemini-2.5-flash-image",
              providerJobId: "gemini-img-job-1",
              costUsd: 0.04,
            };
          },
        },
      }),
    });

    try {
      const created = await host.createProject({
        targetDir,
        name: "M5 Gemini Prov",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const snapV1 = await host.getProjectState();
      const targetSlot = snapV1.assetsManifest!.slots.find((s) => s.kind === "sprite" || s.kind === "poster")!;

      const genRes = await host.generateAndAdoptAsset({
        ...ids,
        slotId: targetSlot.slotId,
        prompt: "Crisp Mediterranean harbor sprite",
        useCurrentSlotAsReference: false,
        idempotencyKey: "gemini-prov-e2e-1",
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
      });
      expect(genRes.committed, genRes.errorMessage).toBe(true);
      expect(genRes.revision?.revision).toBe(2);

      // Verify adopted src/assets.manifest.json records actual Gemini provenance
      const snapV2 = await host.getProjectState();
      const adoptedSlot = snapV2.assetsManifest?.slots.find((s) => s.slotId === targetSlot.slotId);
      expect(adoptedSlot?.provenance).toMatchObject({
        source: "generated",
        provider: "google",
        model: "gemini-2.5-flash-image",
      });

      // Verify SQLite asset_generation_ops & cost_ledger record actual Gemini provider/model (NOT media-router/codex)
      const db = new DatabaseSync(path.join(targetDir, ".pressmake", "ledger.sqlite"), { readOnly: true });
      try {
        const opRow = db
          .prepare(`SELECT provider, model FROM asset_generation_ops WHERE project_id = ? AND idempotency_key = ?`)
          .get(ids.projectId, "gemini-prov-e2e-1") as { provider: string; model: string } | undefined;
        expect(opRow).toEqual({ provider: "google", model: "gemini-2.5-flash-image" });

        const costRow = db
          .prepare(`SELECT provider, model FROM cost_ledger WHERE project_id = ? AND category = 'image' ORDER BY created_at DESC LIMIT 1`)
          .get(ids.projectId) as { provider: string; model: string } | undefined;
        expect(costRow).toEqual({ provider: "google", model: "gemini-2.5-flash-image" });
      } finally {
        db.close();
      }
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("M6: computes code-level CAS revision diffs, restores chat history across adapters, and persists project customInstructions", async () => {
    // 1. Pure unified diff unit checks
    const diffRes = computeUnifiedTextDiff(
      "line 1\nconst speed = 10;\nline 3\n",
      "line 1\nconst speed = 18;\nconst boost = 2;\nline 3\n",
    );
    expect(diffRes.addedLines).toBe(2);
    expect(diffRes.removedLines).toBe(1);
    expect(diffRes.lines.some((l) => l.kind === "del" && l.text.includes("speed = 10"))).toBe(true);
    expect(diffRes.lines.some((l) => l.kind === "add" && l.text.includes("boost = 2"))).toBe(true);

    // 2. Chat history extraction across pi-sdk and external-cli snapshots
    const nowIso = new Date().toISOString();
    const piSnap = PiSessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "pi-sdk",
      provider: "openai",
      modelId: "gpt-4.1",
      headerJson: JSON.stringify({ type: "session", version: 3, id: "s-1", timestamp: nowIso, cwd: "/tmp/p" }),
      entriesJson: JSON.stringify([
        { id: "e1", parentId: null, timestamp: nowIso, type: "message", message: { role: "user", content: "Make jump snappier\n[Selected Object]\nplayer" } },
        {
          id: "e2",
          parentId: "e1",
          timestamp: nowIso,
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "tc1", name: "write_file", arguments: { path: "src/main.ts" } },
              { type: "text", text: "Tightened gravity and jump impulse." },
            ],
          },
        },
        { id: "e3", parentId: "e2", timestamp: nowIso, type: "compaction", summary: "Compacted turn 1", firstKeptEntryId: "e2", tokensBefore: 2000 },
      ]),
      activeLeafId: "e3",
      savedAt: nowIso,
    });
    const piHistory = extractChatHistoryFromSnapshot(piSnap);
    expect(piHistory.map((h) => h.role)).toEqual(["user", "assistant", "compaction"]);
    expect(piHistory[0]?.text).toBe("Make jump snappier");
    expect(piHistory[1]?.toolSummary).toContain("write_file");

    const cliHistory = extractChatHistoryFromSnapshot({
      formatVersion: 1,
      adapterKind: "codex-cli",
      provider: "codex-cli",
      modelId: "gpt-6.2-sol",
      restoreCapability: "full",
      cliSessionId: "thr-1",
      payloadJson: JSON.stringify({
        transcript: [
          { role: "user", text: "Add fog shader" },
          { role: "assistant", text: "Added subtle depth fog." },
        ],
      }),
      activeLeafId: "thr-1",
      savedAt: nowIso,
    });
    expect(cliHistory).toHaveLength(2);
    expect(cliHistory[1]?.text).toBe("Added subtle depth fog.");

    // 3. End-to-end StudioHost: fileDiff in getRevisionSummary(compareToRevision), getChatHistory, and project customInstructions!
    const targetDir = path.join(tmpRoot, "m6-host-e2e");
    let capturedSystemPrompt = "";
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          adapterKind: base.adapterKind,
          async run(req) {
            capturedSystemPrompt = req.systemPrompt;
            if (req.userPrompt.startsWith("unauthorized ")) {
              const file = path.join(req.workspaceDir, "design-constraints.json");
              const constraints = JSON.parse(await readFile(file, "utf8"));
              if (req.userPrompt === "unauthorized deletion") delete constraints.customInstructions;
              else constraints.customInstructions = "instructions supplied by the AI";
              await writeFile(file, JSON.stringify(constraints));
            }
            await writeFile(path.join(req.workspaceDir, "src", "m6-feature.ts"), "export const M6_FLAG = true;\n", "utf8");
            const ts = new Date().toISOString();
            const nextSnap = PiSessionSnapshotSchema.parse({
              formatVersion: 1,
              adapterKind: "pi-sdk",
              provider: "openai",
              modelId: "gpt-4.1",
              headerJson: JSON.stringify({ type: "session", version: 3, id: "s-m6", timestamp: ts, cwd: req.workspaceDir }),
              entriesJson: JSON.stringify([
                { id: "u1", parentId: null, timestamp: ts, type: "message", message: { role: "user", content: req.userPrompt } },
                { id: "a1", parentId: "u1", timestamp: ts, type: "message", message: { role: "assistant", content: [{ type: "text", text: "Added src/m6-feature.ts with crisp pixel style." }] } },
              ]),
              activeLeafId: "a1",
              savedAt: ts,
            });
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Added src/m6-feature.ts with crisp pixel style.",
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              provider: "mock",
              modelId: "mock",
              snapshot: nextSnap,
            };
          },
          cancel: (id) => base.cancel(id),
          awaitSettled: (id) => base.awaitSettled(id),
          exportSnapshot: () => base.exportSnapshot(),
          restore: (s) => base.restore(s),
        };
      },
    });
    try {
      const created = await host.createProject({
        targetDir,
        name: "M6 Diff & History",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);
      const snapV1 = await host.getProjectState();
      await expect(host.submitAgentTurn({
        ...ids, prompt: "unauthorized addition", expectedRevision: 1, expectedCasVersion: snapV1.pointers.casVersion,
      })).resolves.toMatchObject({ committed: false, errorCode: "LOCKED_RULE_VIOLATION" });

      // Update project-level customInstructions via updateLockedRules -> commits v2
      const rulesRes = await host.updateLockedRules({
        ...ids,
        lockedRules: snapV1.constraints?.lockedRules ?? [],
        customInstructions: "保持纯像素风格，禁止引入多余弹窗 UI",
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
      });
      expect(rulesRes.committed, rulesRes.errorMessage).toBe(true);
      const snapV2 = await host.getProjectState();
      expect(snapV2.constraints?.customInstructions).toBe("保持纯像素风格，禁止引入多余弹窗 UI");
      for (const prompt of ["unauthorized rewrite", "unauthorized deletion"]) {
        await expect(host.submitAgentTurn({
          ...ids, prompt, expectedRevision: 2, expectedCasVersion: snapV2.pointers.casVersion,
          authorizedRuleChangeIds: ["customInstructions"],
        })).resolves.toMatchObject({ committed: false, keptRevision: 2, errorCode: "LOCKED_RULE_VIOLATION" });
      }
      expect((await host.getProjectState()).constraints?.customInstructions).toBe(snapV2.constraints?.customInstructions);

      // Submit AI turn -> verifies project customInstructions injected into systemPrompt -> commits v3
      const aiRes = await host.submitAgentTurn({
        ...ids,
        prompt: "Add m6 feature flag",
        expectedRevision: 2,
        expectedCasVersion: snapV2.pointers.casVersion,
      });
      expect(aiRes.committed, aiRes.errorMessage).toBe(true);
      expect(capturedSystemPrompt).toContain("保持纯像素风格，禁止引入多余弹窗 UI");

      // getRevisionSummary(v3, compareToRevision: v1) exposes real fileDiff across revisions!
      const summaryV3vsV1 = await host.getRevisionSummary({
        ...ids,
        revision: 3,
        compareToRevision: 1,
      });
      expect(summaryV3vsV1.previousRevision?.revision).toBe(1);
      expect(summaryV3vsV1.fileDiff?.filesChanged).toBeGreaterThanOrEqual(2);
      const addedFeature = summaryV3vsV1.fileDiff?.files.find((f) => f.path === "src/m6-feature.ts");
      expect(addedFeature?.status).toBe("added");
      expect(addedFeature?.addedLines).toBe(1);
      expect(addedFeature?.lines.some((l) => l.kind === "add" && l.text.includes("M6_FLAG"))).toBe(true);

      const realOpen = LocalCasStore.prototype.openSourceSnapshot;
      const metadataReads: string[] = [];
      const open = vi.spyOn(LocalCasStore.prototype, "openSourceSnapshot").mockImplementation(async function (
        this: LocalCasStore, sourceRev,
      ) {
        const source = await realOpen.call(this, sourceRev);
        return { ...source, readFile: (file, maxBytes) => {
          metadataReads.push(file);
          return source.readFile(file, maxBytes);
        } };
      });
      try {
        const light = await host.getRevisionSummary({ ...ids, revision: 3, compareToRevision: 1, includeFileDiff: false });
        expect(light).not.toHaveProperty("fileDiff");
        expect(light.configValues).toEqual(summaryV3vsV1.configValues);
        expect(light.previousAssetSlots).toEqual(summaryV3vsV1.previousAssetSlots);
        expect(open).toHaveBeenCalledTimes(2);
        expect(metadataReads.sort()).toEqual([
          "src/assets.manifest.json", "src/assets.manifest.json", "src/config.json", "src/config.json",
        ]);
      } finally {
        open.mockRestore();
      }

      // getChatHistory returns structured persisted chat history for the active revision!
      const historyRes = await host.getChatHistory(ids);
      expect(historyRes.revision).toBe(3);
      expect(historyRes.items.length).toBeGreaterThanOrEqual(1);
      const snapV3 = await host.getProjectState();
      await expect(host.updateLockedRules({
        ...ids, expectedRevision: 3, expectedCasVersion: snapV3.pointers.casVersion,
        lockedRules: snapV3.constraints?.lockedRules ?? [], customInstructions: "",
      })).resolves.toMatchObject({ committed: true });
      expect((await host.getProjectState()).constraints?.customInstructions).toBeUndefined();
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("saves instructions at revision zero, fences the old baseline, and retries the approved plan after upstream failure", async () => {
    const targetDir = path.join(tmpRoot, "m6-blank-directions");
    const planRequests: CodingRunRequest[] = [];
    const attempts: CodingRunRequest[] = [];
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req): Promise<CodingRunResult> {
            const result = await base.run(req);
            if (req.mode === "plan") {
              planRequests.push(req);
              return {
                ...result, finalText: "Ready to plan",
                plan: {
                  planId: "fixture-plan", title: "Creator plan", summary: "Add pixel art",
                  steps: [{ id: "draw", title: "Draw", detail: "Use a fixed palette" }],
                  baseRevision: req.baseRevision!, baseSourceRev: req.baseSourceRev!,
                  prompt: req.userPrompt, createdAt: new Date().toISOString(),
                },
              };
            }
            attempts.push(req);
            if (attempts.length === 1) return { ...result, errorMessage: "HTTP 503 unavailable" };
            const file = path.join(req.workspaceDir, "design-constraints.json");
            const design = JSON.parse(await readFile(file, "utf8"));
            design.experienceProbe = { action: "Draw", expected: "The chosen pixel changes color",
              desktop: [{ type: "tap", at: { x: 0.5, y: 0.5 } }], mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }] };
            await writeFile(file, JSON.stringify(design));
            return result;
          },
        };
      },
    });
    try {
      const created = await host.createProject({
        targetDir, name: "Blank instructions", engineId: "phaser-2d", skeletonId: "blank", autoBootstrapV1: false,
      });
      let ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const base = { expectedRevision: 0, expectedCasVersion: created.pointers.casVersion };
      const previous = await host.submitPlanTurn({ ...ids, ...base, prompt: "Original plan" });
      const instructions = "Use a 16-color pixel art palette";
      await expect(host.updateLockedRules({
        ...ids, ...base, lockedRules: [], customInstructions: ` ${instructions} `,
      })).resolves.toMatchObject({ committed: true, keptRevision: null });
      const updated = await host.getProjectState();
      expect(updated.pointers.previewRev).toBeNull();
      expect(updated.pointers.casVersion).toBe(base.expectedCasVersion + 1);
      expect(updated.revisions).toEqual([]);
      expect(updated.constraints?.customInstructions).toBe(instructions);
      await expect(host.updateLockedRules({ ...ids, ...base, lockedRules: [], customInstructions: "stale writer" }))
        .rejects.toMatchObject({ code: "CAS_CONFLICT" });
      await expect(host.submitAgentTurn({
        ...ids, ...base, prompt: "Original plan", approvedPlanId: previous.plan!.planId,
      })).rejects.toMatchObject({ code: "PLAN_STALE" });

      await host.closeProject();
      const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
      ids = { ...ids, projectSessionId: reopened.projectSessionId };
      expect(reopened.constraints?.customInstructions).toBe(instructions);
      expect((await host.getChatHistory(ids)).items.map((item) => item.text)).toContain("Original plan");
      const baseline = { expectedRevision: 0, expectedCasVersion: reopened.pointers.casVersion };
      const current = await host.submitPlanTurn({ ...ids, ...baseline, prompt: "Plan again" });
      expect(current.ok).toBe(true);
      expect(current.baseSourceRev).not.toBe(previous.baseSourceRev);
      expect(planRequests.at(-1)?.systemPrompt).toContain("STRICT READ-ONLY PLAN MODE");
      expect(planRequests.at(-1)?.systemPrompt).toContain(instructions);

      const approval = { ...ids, ...baseline, prompt: "Do not trust this caller text", approvedPlanId: current.plan!.planId };
      await expect(host.submitAgentTurn(approval)).resolves.toMatchObject({ committed: false, errorMessage: "HTTP 503 unavailable" });
      expect((await host.getProjectState()).pointers.previewRev).toBeNull();
      const retry = await host.submitAgentTurn(approval);
      expect(retry.committed, retry.errorMessage).toBe(true);
      expect(retry.revision?.revision).toBe(1);
      expect((await host.getProjectState()).constraints?.creatorRequest).toBe("Plan again");
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.userPrompt).toContain("Plan again\n\nImplement this creator-approved plan.");
      expect(attempts[1]?.userPrompt).toBe(attempts[0]?.userPrompt);
      expect(attempts[1]?.systemPrompt).toContain(instructions);
      await expect(host.submitAgentTurn(approval)).rejects.toMatchObject({ code: "PLAN_STALE" });
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it.each(["codex-cli", "claude-code", "acp-cli"] as const)("preserves visible %s history across context trimming, reopen, compaction, reset and rollback", async (engine) => {
    const targetDir = path.join(tmpRoot, `m6-visible-${engine}`);
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          adapterKind: engine,
          async run(req): Promise<CodingRunResult> {
            const savedAt = new Date().toISOString();
            const transcript = initialSnapshot?.adapterKind === engine ? JSON.parse(initialSnapshot.payloadJson).transcript : [];
            const finalText = `Reply to ${req.userPrompt}`;
            return {
              ...await base.run(req), finalText,
              snapshot: {
                formatVersion: 1, adapterKind: engine, provider: engine, modelId: "fixture",
                cliSessionId: "fixture-thread", activeLeafId: null, restoreCapability: "full", savedAt,
                payloadJson: JSON.stringify({ transcript: [...transcript, { role: "user", text: req.userPrompt },
                  { role: "assistant", text: finalText }].slice(-16) }),
              },
            };
          },
        };
      },
    });
    try {
      const opened = await host.createProject({ targetDir, name: "Visible chat", engineId: "phaser-2d", autoBootstrapV1: false });
      let ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
      await host.ensureV1Bootstrapped(ids);
      const plan = async (prompt: string) => {
        const { pointers } = await host.getProjectState();
        return host.submitPlanTurn({ ...ids, prompt, expectedRevision: pointers.previewRev!, expectedCasVersion: pointers.casVersion });
      };
      const edit = async (prompt: string) => {
        const { pointers } = await host.getProjectState();
        return host.submitAgentTurn({ ...ids, prompt, expectedRevision: pointers.previewRev!, expectedCasVersion: pointers.casVersion });
      };
      await expect(plan("First planning-only conversation")).resolves.toMatchObject({ ok: true });
      for (let i = 1; i <= 9; i++) {
        const result = await edit(`Execute turn ${i}`);
        expect(result.committed, result.errorMessage).toBe(true);
      }
      await expect(plan("Latest planning-only conversation")).resolves.toMatchObject({ ok: true });
      const visible = (await host.getChatHistory(ids)).items;
      expect(visible.filter((item) => item.role === "user").map((item) => item.text)).toEqual([
        "First planning-only conversation", ...Array.from({ length: 9 }, (_, i) => `Execute turn ${i + 1}`), "Latest planning-only conversation",
      ]);
      const v10 = (await host.getProjectState()).pointers.previewRev!;
      await host.closeProject();
      const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
      ids = { ...ids, projectSessionId: reopened.projectSessionId };
      expect((await host.getChatHistory(ids)).items).toEqual(visible);

      const compacted = await host.compactChatSession(ids);
      expect(compacted.beforeEntries).toBe(16);
      expect(compacted.afterEntries).toBe(1);
      const after = (await host.getChatHistory(ids)).items;
      expect(after.slice(0, -1)).toEqual(visible);
      expect(after.filter((item) => item.role === "compaction").map((item) => item.text)).toEqual([compacted.summary]);
      await expect(host.compactChatSession(ids)).resolves.toMatchObject({ beforeEntries: 1, afterEntries: 1 });
      expect((await host.getChatHistory(ids)).items).toEqual(after);

      await host.resetChatSession(ids);
      expect((await host.getChatHistory(ids)).items).toEqual([expect.objectContaining({ role: "reset" })]);
      const savedV10 = (await host.getChatHistory({ ...ids, revision: v10 })).items;
      expect(savedV10.map((item) => item.text)).toContain("Execute turn 9");
      const beforeRollback = (await host.getProjectState()).pointers;
      const atV4 = (await host.getChatHistory({ ...ids, revision: 4 })).items;
      expect(atV4.filter((item) => item.role === "user").map((item) => item.text)).toEqual([
        "First planning-only conversation", "Execute turn 1", "Execute turn 2", "Execute turn 3",
      ]);
      await expect(host.submitRollback({
        ...ids, targetRevision: 4, expectedRevision: v10, expectedCasVersion: beforeRollback.casVersion,
      })).resolves.toMatchObject({ committed: true });
      expect((await host.getChatHistory(ids)).items).toEqual(atV4);
      expect((await host.getChatHistory({ ...ids, revision: v10 })).items).toEqual(savedV10);
      const branched = await edit("Live after rollback");
      expect(branched.revision?.parentRevision).toBe(4);
      expect((await host.getChatHistory(ids)).items.slice(0, -2)).toEqual(atV4);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("blocks ZIP decompression bombs whose deflate payload exceeds declared uncompressed size", () => {
    const realPayload = Buffer.alloc(64 * 1024, 0x41);
    const validZip = buildDeterministicZip([{ path: "bomb.txt", data: realPayload }]);
    const tampered = Buffer.from(validZip);

    // Patch declared uncompressed size (64 KiB -> 16 bytes) in both Local File Header and Central Directory Header
    const lfhSig = tampered.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const cdSig = tampered.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(lfhSig).toBeGreaterThanOrEqual(0);
    expect(cdSig).toBeGreaterThan(lfhSig);
    tampered.writeUInt32LE(16, lfhSig + 22);
    tampered.writeUInt32LE(16, cdSig + 24);

    expect(() => extractZipEntries(tampered)).toThrow(/exceeded declared uncompressed size/i);
  });

  it("accepts empty deflated ZIP entries and rejects mismatched stored sizes before copying", () => {
    const emptyZip = buildDeterministicZip([{ path: "empty.txt", data: Buffer.alloc(0) }]);
    const originalCentralOffset = emptyZip.readUInt32LE(emptyZip.length - 6);
    const compressed = deflateRawSync(Buffer.alloc(0));
    const deflatedZip = Buffer.concat([
      emptyZip.subarray(0, originalCentralOffset), compressed, emptyZip.subarray(originalCentralOffset),
    ]);
    const centralOffset = originalCentralOffset + compressed.length;
    deflatedZip.writeUInt32LE(centralOffset, deflatedZip.length - 6);
    deflatedZip.writeUInt16LE(8, 8);
    deflatedZip.writeUInt16LE(8, centralOffset + 10);
    deflatedZip.writeUInt32LE(compressed.length, 18);
    deflatedZip.writeUInt32LE(compressed.length, centralOffset + 20);
    expect(extractZipEntries(deflatedZip).get("empty.txt")).toEqual(Buffer.alloc(0));

    const storedZip = buildDeterministicZip([{ path: "stored.txt", data: Buffer.from("small") }]);
    const storedCentralOffset = storedZip.readUInt32LE(storedZip.length - 6);
    storedZip.writeUInt32LE(0, 22);
    storedZip.writeUInt32LE(0, storedCentralOffset + 24);
    expect(() => extractZipEntries(storedZip)).toThrow(/ZIP stored size mismatch/);
  });

  it("rejects a Blender block whose declared size exceeds the remaining preflight budget", async () => {
    const file = path.join(tmpRoot, "large-block.blend");
    const header = Buffer.alloc(12 + 24);
    header.write("BLENDER-v500");
    header.write("DATA", 12);
    header.writeInt32LE(512 * 1024 * 1024, 16);
    await writeFile(file, gzipSync(header));
    await expect(core.assertBlendHasNoLinkedLibraries(file)).rejects.toThrow(/decompressed preflight size/);
  });

  it("P2-2: submitPlanTurn sanitizes ephemeral staging file:// and bare staging paths in both finalText and persisted chat history", async () => {
    const projectDir = path.join(tmpRoot, "plan-sanitize-staging");
    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "codex-cli",
        provider: "codex-cli",
        modelId: "gpt-5.4",
        async run(req) {
          const fakeStagingPath = `${req.workspaceDir}/src/main.ts`;
          const fakeStagingFileUrl = `file://${fakeStagingPath}`;
          return {
            attemptId: req.attemptId,
            provider: "codex-cli",
            modelId: "gpt-5.4",
            finalText: `建议修改 [src/main.ts](${fakeStagingFileUrl}#L12) 和 ${req.workspaceDir}/src/config.json，同时检查 /private/var/folders/ab/cd/T/pressmake-staging/run-88-feedbeef/work/assets/hero.glb。`,
            changedFiles: [],
            toolCalls: 0,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            settled: true,
            cancelled: false,
            disposition: "settled",
            snapshot: {
              formatVersion: 1,
              adapterKind: "codex-cli",
              provider: "codex-cli",
              modelId: "gpt-5.4",
              restoreCapability: "full",
              cliSessionId: "plan-sess-1",
              payloadJson: JSON.stringify({ transcript: [] }),
              activeLeafId: null,
              savedAt: new Date().toISOString(),
            },
          };
        },
        async awaitSettled() {},
        async restore() {},
        async exportSnapshot() {
          return {
            formatVersion: 1,
            adapterKind: "codex-cli",
            provider: "codex-cli",
            modelId: "gpt-5.4",
            restoreCapability: "full",
            cliSessionId: "plan-sess-1",
            payloadJson: JSON.stringify({ transcript: [] }),
            activeLeafId: null,
            savedAt: new Date().toISOString(),
          };
        },
        async cancel() {},
        async dispose() {},
      }),
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Plan Sanitizer Test",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
      expect(v1?.committed).toBe(true);
      const state = await host.getProjectState();
      const planRes = await host.submitPlanTurn({
        projectId: state.project.projectId,
        projectSessionId: state.projectSessionId,
        prompt: "帮我规划角色速度调整",
        expectedRevision: state.pointers.previewRev!,
        expectedCasVersion: state.pointers.casVersion,
      });
      expect(planRes.ok).toBe(true);
      expect(planRes.finalText).toBe("建议修改 src/main.ts#L12 和 src/config.json，同时检查 assets/hero.glb。");
      expect(planRes.finalText).not.toContain("file://");
      expect(planRes.finalText).not.toContain("pressmake-staging");
      expect(planRes.finalText).not.toContain(".pressmake/staging");

      const chat = await host.getChatHistory({
        projectId: state.project.projectId,
        projectSessionId: state.projectSessionId,
      });
      const lastMsg = chat.items[chat.items.length - 1];
      expect(lastMsg?.role).toBe("assistant");
      expect(lastMsg?.text).toBe("建议修改 src/main.ts#L12 和 src/config.json，同时检查 assets/hero.glb。");
      expect(lastMsg?.text).not.toContain("file://");
      expect(lastMsg?.text).not.toContain("pressmake-staging");
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 60_000);

  it("Item 95: safely renames during an active same-Host Agent turn without releasing its lease, enforces expectedName/fake-lease/other-PID/session guards, repairs stale mirror without CAS bump, and supports inactive project rename", async () => {
    const projectDir = path.join(tmpRoot, "item95-active-turn-rename");
    const turnCtrl: { inside: (() => void) | null; release: (() => void) | null } = {
      inside: null,
      release: null,
    };
    const turnInsideGate = new Promise<void>((resolve) => {
      turnCtrl.inside = resolve;
    });
    const releaseTurn = new Promise<void>((resolve) => {
      turnCtrl.release = resolve;
    });

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ project, initialSnapshot }) => {
        const snapshot: SessionSnapshot = initialSnapshot ?? {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "mock",
          modelId: "mock-1",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        };
        return {
          adapterKind: "mock",
          async run(req: CodingRunRequest): Promise<CodingRunResult> {
            turnCtrl.inside?.();
            await releaseTurn;
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: `Completed for ${project.projectId}`,
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0.001,
              provider: "mock",
              modelId: "mock-1",
              snapshot: { ...snapshot, savedAt: new Date().toISOString() },
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return snapshot;
          },
          async restore() {},
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "写实 F1 赛车游戏",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const v1 = await host.ensureV1Bootstrapped(base);
      expect(v1?.committed).toBe(true);
      const beforeTurn = await host.getProjectState();
      const dirStatBefore = await lstat(projectDir, { bigint: true });
      const casBefore = beforeTurn.pointers.casVersion;
      const revBefore = beforeTurn.pointers.previewRev;

      const turnPromise = host.submitAgentTurn({
        projectId: beforeTurn.project.projectId,
        projectSessionId: beforeTurn.projectSessionId,
        prompt: "调整一点玩家速度",
        expectedRevision: beforeTurn.pointers.previewRev!,
        expectedCasVersion: beforeTurn.pointers.casVersion,
      });
      await turnInsideGate;

      const metaDir = path.join(projectDir, ".pressmake");
      const observer = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
      try {
        const activeSyncBefore = observer.getProjectSyncState(beforeTurn.project.projectId);
        expect(activeSyncBefore?.activeAttemptId).toBeTruthy();
        expect(activeSyncBefore?.activeOwnerPid).toBe(process.pid);

        // 1. Validation & conflict guards during active turn
        await expect(host.renameProject({ ...base, name: "   " })).rejects.toThrow();
        await expect(host.renameProject({ ...base, name: "a".repeat(81) })).rejects.toThrow();
        await expect(host.renameProject({ ...base, name: "Bad\nName" })).rejects.toThrow();
        await expect(host.renameProject({ ...base, name: `Bad\ud800Surrogate` })).rejects.toThrow();
        await expect(
          host.renameProject({ projectId: base.projectId, projectSessionId: "00000000-0000-4000-8000-000000000000", name: "Wrong Session" }),
        ).rejects.toThrow();
        await expect(
          host.renameProject({ ...base, name: "New Name", expectedName: "Stale Expected Name" }),
        ).rejects.toMatchObject({ code: "RENAME_NAME_CONFLICT" });

        // 2. Rename DURING active Agent turn succeeds while keeping activeAttemptId & lease intact!
        const renamedDuringTurn = await host.renameProject({
          ...base,
          name: "摩纳哥夜赛 🏎️ <img>",
          expectedName: "写实 F1 赛车游戏",
        });
        expect(renamedDuringTurn.project.name).toBe("摩纳哥夜赛 🏎️ <img>");
        expect(renamedDuringTurn.syncState.activeAttemptId).toBe(activeSyncBefore!.activeAttemptId);
        expect(renamedDuringTurn.activeTurn?.attemptId).toBe(activeSyncBefore!.activeAttemptId);
        expect(renamedDuringTurn.pointers.casVersion).toBe(casBefore);
        expect(renamedDuringTurn.pointers.previewRev).toBe(revBefore);

        const activeSyncAfter = observer.getProjectSyncState(beforeTurn.project.projectId);
        expect(activeSyncAfter?.activeAttemptId).toBe(activeSyncBefore!.activeAttemptId);
        expect(activeSyncAfter?.activeOwnerPid).toBe(process.pid);
        expect(observer.getProject(beforeTurn.project.projectId)?.name).toBe("摩纳哥夜赛 🏎️ <img>");
        const mirrorAfter = JSON.parse(await readFile(path.join(metaDir, "project.json"), "utf8"));
        expect(mirrorAfter.name).toBe("摩纳哥夜赛 🏎️ <img>");
      } finally {
        observer.close();
      }

      // Release the active Agent turn -> turn completes normally without losing the new name!
      turnCtrl.release?.();
      const turnRes = await turnPromise;
      expect(turnRes.committed, turnRes.errorMessage).toBe(true);
      const afterTurn = await host.getProjectState();
      expect(afterTurn.project.name).toBe("摩纳哥夜赛 🏎️ <img>");
      const dirStatAfter = await lstat(projectDir, { bigint: true });
      expect(dirStatAfter.dev).toBe(dirStatBefore.dev);
      expect(dirStatAfter.ino).toBe(dirStatBefore.ino);

      // 3. Reject fake same-PID maintenance lease held externally (not a trusted Host Agent turn!)
      const externalLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      const fakeLease = externalLedger.acquireMaintenanceLease(beforeTurn.project.projectId);
      expect(fakeLease.leaseId).toBeTruthy();
      try {
        await expect(host.renameProject({ ...base, name: "Should Reject Fake Lease" })).rejects.toThrow();
      } finally {
        externalLedger.releaseMaintenanceLease(beforeTurn.project.projectId, fakeLease.leaseId);
        externalLedger.close();
      }

      // 4. Reject another live process's active lease (use process.ppid so OS PID liveness check confirms alive)
      const otherLivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
      const db = new DatabaseSync(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      try {
        db.prepare(
          `UPDATE projects SET active_attempt_id = ?, active_owner_pid = ?, updated_at = ? WHERE project_id = ?`,
        ).run("other-proc-att", otherLivePid, new Date().toISOString(), beforeTurn.project.projectId);
      } finally {
        db.close();
      }
      await expect(host.renameProject({ ...base, name: "Should Reject Other Pid" })).rejects.toThrow();
      const dbClean = new DatabaseSync(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      try {
        dbClean.prepare(
          `UPDATE projects SET active_attempt_id = NULL, active_owner_pid = NULL WHERE project_id = ?`,
        ).run(beforeTurn.project.projectId);
      } finally {
        dbClean.close();
      }

      // 5. Crash between ledger commit & mirror replace: stale project.json heals on reopen without CAS bump, preserving preparedOriginal!
      const markerPath = path.join(projectDir, ".pressmake", "project.json");
      const markerObj = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
      await writeFile(markerPath, JSON.stringify({ ...markerObj, name: "Stale Crash Mirror", preparedOriginal: true }, null, 2), "utf8");
      const casBeforeReopen = (await host.getProjectState()).pointers.casVersion;
      await host.closeProject();
      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(reopened.project.name).toBe("摩纳哥夜赛 🏎️ <img>");
      expect(reopened.pointers.casVersion).toBe(casBeforeReopen);
      const healedMirror = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
      expect(healedMirror.name).toBe("摩纳哥夜赛 🏎️ <img>");
      expect(healedMirror.preparedOriginal).toBe(true);
      await host.closeProject();

      // 6. Inactive project rename via renameInactiveProjectAtDirOp (never opens project in Host!)
      const inactiveRes = await renameInactiveProjectAtDirOp({
        projectId: beforeTurn.project.projectId,
        workspaceDir: projectDir,
        name: "离线改名 🏁",
        expectedName: "摩纳哥夜赛 🏎️ <img>",
      });
      expect(inactiveRes.name).toBe("离线改名 🏁");
      const mirrorInactive = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
      expect(mirrorInactive.name).toBe("离线改名 🏁");
      expect(mirrorInactive.preparedOriginal).toBe(true);
      await expect(
        renameInactiveProjectAtDirOp({
          projectId: beforeTurn.project.projectId,
          workspaceDir: projectDir,
          name: "冲突改名",
          expectedName: "摩纳哥夜赛 🏎️ <img>",
        }),
      ).rejects.toMatchObject({ code: "RENAME_NAME_CONFLICT" });
      await expect(
        renameInactiveProjectAtDirOp({
          projectId: "wrong-project-id",
          workspaceDir: projectDir,
          name: "Wrong ID",
        }),
      ).rejects.toThrow();

      // Inactive rename rejects active live lease
      const liveLockLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      const liveLease = liveLockLedger.acquireMaintenanceLease(beforeTurn.project.projectId);
      expect(liveLease.leaseId).toBeTruthy();
      try {
        await expect(
          renameInactiveProjectAtDirOp({
            projectId: beforeTurn.project.projectId,
            workspaceDir: projectDir,
            name: "Should Fail Busy",
          }),
        ).rejects.toThrow();
      } finally {
        liveLockLedger.releaseMaintenanceLease(beforeTurn.project.projectId, liveLease.leaseId);
        liveLockLedger.close();
      }
    } finally {
      turnCtrl.release?.();
      await host.closeProject().catch(() => {});
    }
  }, 60_000);
});
