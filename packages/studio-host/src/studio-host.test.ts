import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  type BuiltArtifact,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "@pressmake/protocol";
import type { PlaytestExecutor } from "@pressmake/core";
import {
  EncryptedFileSecretStore,
  StudioHost,
  buildMinimalChildEnv,
  extractZipEntries,
  type SecretCipherBackend,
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
      const ev: PlaytestEvidence = PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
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
          })),
        ),
        contactSheetPaths: [],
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

  it("enforces explicit minimal child env whitelist with zero secret/canary leakage on both macOS and Windows", () => {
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
    const v1Res = await host.ensureV1Bootstrapped();
    expect(v1Res?.committed).toBe(true);
    expect(v1Res?.revision?.revision).toBe(1);

    const stateAfterV1 = await host.getProjectState();
    expect(stateAfterV1.bootstrapState).toBe("ready");
    expect(stateAfterV1.pointers.previewRev).toBe(1);
    expect(stateAfterV1.config?.values.cruiseSpeed).toBeTypeOf("number");

    // 2. Start desktop-preview server with exact Workbench origin & per-mount random nonce
    const preview = await host.startPreview({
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
    const zipRes = await host.exportRevisionZip({ revision: 3, outZipPath: outZip });
    expect(zipRes.fileCount).toBeGreaterThanOrEqual(5);
    const zipEntries = extractZipEntries(await readFile(outZip));
    expect(zipEntries.has("index.html")).toBe(true);
    expect(zipEntries.has("assets/main.js")).toBe(true);
    expect(zipEntries.has(heroSlot!.adoptedPath)).toBe(true);

    // 6. Cancel an in-flight turn BEFORE SQLite commit -> status === 'cancelled', v3 preserved!
    holdNextPlaytest = true;
    const reachedPlaytest = new Promise<void>((r) => {
      enteredPlaytest = r;
    });
    const pendingTurn = host.submitTuningSave({
      expectedRevision: s3.pointers.previewRev!,
      expectedCasVersion: s3.pointers.casVersion,
      tuningPatch: { cruiseSpeed: 290 },
    });
    await reachedPlaytest;
    const cancelOutcome = await host.cancelActiveTurn();
    expect(cancelOutcome.outcome).toBe("cancelled");
    const cancelledRes = await pendingTurn;
    expect(cancelledRes.committed).toBe(false);
    expect(cancelledRes.errorCode).toBe("TURN_CANCELLED");
    expect((await host.getProjectState()).pointers.previewRev).toBe(3);

    // 7. Rollback v3 -> v1 and verify sequence monotonicity
    const sBeforeRb = await host.getProjectState();
    const rbRes = await host.submitRollback({
      targetRevision: 1,
      expectedRevision: sBeforeRb.pointers.previewRev!,
      expectedCasVersion: sBeforeRb.pointers.casVersion,
    });
    expect(rbRes.committed).toBe(true);
    expect((await host.getProjectState()).pointers.previewRev).toBe(1);
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!).toBeGreaterThan(events[i - 1]!);
    }

    // 8. Close, corrupt committed v1 artifact on disk, reopen -> MUST enter `needs_repair`!
    const v1Digest = v1Res!.revision!.artifactDigestHex;
    await host.closeProject();
    await rm(path.join(projDir, ".pressmake", "cas", "artifacts", v1Digest, "files", "index.html"));

    const repairedCheck = await host.openProject({ projectDir: projDir, autoBootstrapV1: false });
    expect(repairedCheck.needsRepair).toBe(true);
    expect(repairedCheck.bootstrapState).toBe("needs_repair");
    expect(repairedCheck.repairReason).toMatch(/missing or corrupted/i);
    await host.closeProject();
    void gatePlaytest;
  }, 60_000);

  it("resolves portable relative and moved legacy Stage 1 evidence paths while blocking traversal, and preserves existing DB-bound PlaytestPolicy", async () => {
    const customPaths = [
      "evidence/att-1/frames/desktop-01-boot.png",
      "/old/moved/project/.pressmake/cas/evidence/att-1/frames/desktop-02-title.png",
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
    await host.createProject({
      targetDir: projDir,
      name: "Legacy Compat",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const v1 = await host.ensureV1Bootstrapped();
    expect(v1?.committed).toBe(true);

    const ev = await host.getRevisionEvidence({ revision: 1 });
    expect(ev.resolvedFramePaths).toHaveLength(2);
    expect(ev.resolvedFramePaths[0]).toMatch(/\.pressmake[\\/]cas[\\/]evidence[\\/]att-1[\\/]frames[\\/]desktop-01-boot\.png$/);
    expect(ev.resolvedFramePaths[1]).toMatch(/\.pressmake[\\/]cas[\\/]evidence[\\/]att-1[\\/]frames[\\/]desktop-02-title\.png$/);

    // Traversal path MUST be rejected!
    injectPaths = ["../../../etc/passwd"];
    const s1 = await host.getProjectState();
    const v2 = await host.submitTuningSave({
      expectedRevision: 1,
      expectedCasVersion: s1.pointers.casVersion,
      tuningPatch: { cruiseSpeed: 250 },
    });
    expect(v2.committed).toBe(true);
    await expect(host.getRevisionEvidence({ revision: 2 })).rejects.toThrow(/escapes project evidence directory/i);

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
        expectedRevision: 2,
        expectedCasVersion: reopened.pointers.casVersion,
        tuningPatch: { cruiseSpeed: 260 },
      }),
    ).rejects.toThrow(/Refusing to overwrite immutable PlaytestPolicy/i);
    await otherHost.closeProject();
  }, 60_000);

  it("handles concurrent secret writes, ZIP central directory validation, parallel openProject/startPreview, and safe closeProject during post-commit sync", async () => {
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

    // 2. P2-2: Truncating Central Directory + EOCD from ZIP MUST be rejected by extractZipEntries!
    const { buildDeterministicZip } = await import("./index.js");
    const validZip = buildDeterministicZip([{ path: "index.html", data: Buffer.from("<h1>ok</h1>") }]);
    expect(extractZipEntries(validZip).get("index.html")?.toString("utf8")).toBe("<h1>ok</h1>");
    const cdSigIdx = validZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdSigIdx).toBeGreaterThan(0);
    const truncatedNoCd = validZip.subarray(0, cdSigIdx);
    expect(() => extractZipEntries(truncatedNoCd)).toThrow(/End of Central Directory/i);

    // 3. P1-1 + P1-6: Parallel openProject + parallel startPreview + assets/readme.txt build & seal!
    const playtest = makePassingPlaytestExecutor();
    const host = new StudioHost({ playtest });
    const dirA = path.join(tmpRoot, "proj-a");
    const dirB = path.join(tmpRoot, "proj-b");
    await host.createProject({ targetDir: dirA, name: "Proj A", skeletonId: "sunlit-cove", autoBootstrapV1: false });
    await writeFile(path.join(dirA, "assets", "readme.txt"), "hello text mime\n", "utf8").catch(async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(path.join(dirA, "assets"), { recursive: true });
      await writeFile(path.join(dirA, "assets", "readme.txt"), "hello text mime\n", "utf8");
    });
    const v1A = await host.ensureV1Bootstrapped();
    expect(v1A?.committed).toBe(true);
    await host.createProject({ targetDir: dirB, name: "Proj B", skeletonId: "sunlit-cove", autoBootstrapV1: false });
    const v1B = await host.ensureV1Bootstrapped();
    expect(v1B?.committed).toBe(true);

    // Parallel openProject must serialize cleanly without leaking handles
    const [o1, o2] = await Promise.all([
      host.openProject({ projectDir: dirA, autoBootstrapV1: false }),
      host.openProject({ projectDir: dirB, autoBootstrapV1: false }),
    ]);
    expect(o1.project.name).toBe("Proj A");
    expect(o2.project.name).toBe("Proj B");

    // Wrong projectId on tuning save must be rejected!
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
      host.startPreview({ frameAncestorsOrigin: "pressmake://workbench" }),
      host.startPreview({ frameAncestorsOrigin: "pressmake://workbench" }),
    ]);
    const urls: string[] = [];
    for (const r of settledPreviews) {
      if (r.status === "fulfilled") urls.push(r.value.baseUrl);
    }
    await host.stopPreview();
    for (const u of urls) {
      await expect(fetch(`${u}/`)).rejects.toThrow();
    }

    // 4. P0-4: Calling closeProject while a turn is running/committing MUST settle cleanly & never leave a stuck lease!
    const stB = await host.getProjectState();
    const inFlightTune = host.submitTuningSave({
      projectId: stB.project.projectId,
      expectedRevision: 1,
      expectedCasVersion: stB.pointers.casVersion,
      tuningPatch: { cruiseSpeed: 250 },
    });
    await host.closeProject();
    await inFlightTune;
    const reopenedB = await host.openProject({ projectDir: dirB, autoBootstrapV1: false });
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
    await host.closeProject();
  }, 60_000);
});
