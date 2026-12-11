import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  copyTrackedWorkspace,
  type PlaytestExecutor,
} from "@pressmake/core";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import {
  PlaytestEvidenceSchema,
  type EngineAdapter,
  type BuiltArtifact,
  type PlaytestEvidence,
  type ProjectMeta,
} from "@pressmake/protocol";
import { verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { DraftPreviewManager } from "../dev-preview.js";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { buildCandidateInspectionOp } from "../host/turn-helpers.js";
import { CompilationReceiptCache, computeWorkspaceCompilationIdentity } from "./compilation-receipt-cache.js";
import { CreatorSession } from "./creator-session.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm), cp: vi.fn(fs.cp) };
});

vi.mock("@pressmake/protocol/node", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@pressmake/protocol/node")>();
  return { ...mod, verifyBuiltArtifactOnDisk: vi.fn(mod.verifyBuiltArtifactOnDisk) };
});

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=",
  "base64",
);

function createPassingPlaytestExecutor(suiteVersion = "phase1-integration-v1"): PlaytestExecutor {
  return {
    suiteVersion,
    async run({ artifact, profile, seed, startSceneId, evidenceOutputDir, evidenceBaseDir }): Promise<PlaytestEvidence> {
      await mkdir(evidenceOutputDir, { recursive: true });
      const frameFor = async (vpId: string) => {
        const abs = path.join(evidenceOutputDir, `${vpId}-playing.png`);
        await writeFile(abs, TINY_PNG);
        return evidenceBaseDir
          ? path.relative(evidenceBaseDir, abs).split(path.sep).join("/")
          : abs;
      };
      const frames = new Map<string, string>();
      for (const vp of profile.viewports) {
        frames.set(vp.id, await frameFor(vp.id));
      }
      return PlaytestEvidenceSchema.parse({
        schemaVersion: 1,
        evidenceId: `ev-${seed}-${Date.now()}`,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed,
        startSceneId,
        testSuiteVersion: suiteVersion,
        hookDetected: true,
        gameplayMode: profile.gameplayMode ?? "arcade-action",
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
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
        assertions: profile.viewports.flatMap((vp) =>
          [
            ...profile.mandatoryAssertions,
            ...(profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frames.get(vp.id)!,
          })),
        ),
        contactSheetPaths: profile.viewports.map((vp) => frames.get(vp.id)!),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 12,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("Phase 1 Gap 1 & Gap 2 real integration: cross-consumer CompilationReceipt + full promoteToRevision", () => {
  it("shares a single CompilationReceipt across DraftPreviewManager, play_session inspection, and formal TurnOrchestrator acceptance, invalidating on 1-byte or dependency change", async () => {
    const root = await makeTempDir("pm-gap2-shared-receipt-");
    const workspaceDir = path.join(root, "workspace");
    const casDir = path.join(root, "cas");
    const dbPath = path.join(root, "ledger.sqlite");

    const engine = new Three3DEngineAdapter();
    await engine.scaffold(workspaceDir, "reedlight-post", "Shared Receipt Verification");

    const store = new LocalCasStore(casDir);
    await store.init();
    const ledger = new LocalLedger(dbPath);
    const project: ProjectMeta = {
      projectId: "proj-shared-receipt",
      name: "Shared Receipt Verification",
      engineId: "three-3d",
      skeletonId: "reedlight-post",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    };
    ledger.createProject(project);
    const initialSnap = await store.snapshotSource(workspaceDir);

    const cache = new CompilationReceiptCache();
    const previewManager = new DraftPreviewManager();
    const validateAndBuildSpy = vi.spyOn(engine, "validateAndBuild");
    const validateSpy = vi.spyOn(engine, "validate");

    try {
      // Consumer 1: DraftPreviewManager (dev-preview) compiles the sealed source once
      const draftResult = await previewManager.buildAndStartDraftPreview({
        projectId: project.projectId,
        projectSessionId: "11111111-1111-4111-8111-111111111111",
        baseRevision: null,
        baseSourceRev: initialSnap.sourceRev,
        store,
        engine,
        profile: { defaultSeed: 42, defaultSceneId: "sky-archipelago" },
        frameAncestorsOrigin: "pressmake://workbench",
        compilationCache: cache,
      });
      expect(draftResult.superseded).not.toBe(true);
      if (draftResult.superseded) throw new Error("Unexpected superseded draft preview");
      expect(validateAndBuildSpy).toHaveBeenCalledTimes(1);
      expect(validateSpy).toHaveBeenCalledTimes(0);

      // Consumer 2: play_session / candidate inspection reuses the exact same CompilationReceipt
      const playInspect = await buildCandidateInspectionOp({ engine, store }, workspaceDir, path.join(root, "play-session"), undefined, undefined, cache);
      if ("errors" in playInspect) throw new Error(playInspect.errors.join("; "));
      const sharedReceiptId = (await computeWorkspaceCompilationIdentity(workspaceDir, engine)).receiptId;
      expect(cache.getReceipt(sharedReceiptId)?.validation.ok).toBe(true);
      expect(cache.getStats().combinedCacheHits).toBe(1);
      expect(playInspect.artifact.artifactDigestHex).toBe(draftResult.artifactDigestHex);
      expect(validateAndBuildSpy).toHaveBeenCalledTimes(1);

      // Consumer 3: Formal TurnOrchestrator acceptance reuses the EXACT same CompilationReceipt (zero rebuild!)
      const orch = new TurnOrchestrator({
        project,
        workspaceDir,
        ledger,
        store,
        engine,
        compilationProvider: cache.asOrchestratorProvider(),
        session: createDeterministicStudioSession(),
        playtest: createPassingPlaytestExecutor(),
      });
      const now = new Date().toISOString();
      const expires = new Date(Date.now() + 60_000).toISOString();
      const commitRes = await orch.execute(
        {
          commandId: "cmd-formal-v1",
          projectId: project.projectId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: 1,
          kind: "create",
          prompt: "Verify formal acceptance shares CompilationReceipt",
          createdAt: now,
          expiresAt: expires,
        },
        () => {},
      );
      expect(commitRes.committed, commitRes.errorMessage).toBe(true);
      expect(commitRes.revision?.revision).toBe(1);
      expect(commitRes.artifact?.artifactDigestHex).toBe(draftResult.artifactDigestHex);
      // Core invariant: 3 independent consumers (dev-preview + play_session + formal TurnOrchestrator) -> 1 compile total!
      expect(validateAndBuildSpy).toHaveBeenCalledTimes(1);
      expect(validateSpy).toHaveBeenCalledTimes(0);
      expect(cache.getStats().combinedCacheHits).toBeGreaterThanOrEqual(2);

      // Single-byte source mutation MUST invalidate receipt and trigger fresh compile
      const mainPath = path.join(workspaceDir, "src", "main.ts");
      const mainSrc = await readFile(mainPath, "utf8");
      expect(mainSrc).toContain(" ");
      await writeFile(mainPath, mainSrc.replace(" ", "\t"), "utf8");
      const afterByteChange = await cache.validateAndBuildWithReceipt(
        engine,
        workspaceDir,
        path.join(root, "after-byte-out"),
        { timeoutMs: 60_000 },
      );
      expect(afterByteChange.cacheHit).toBe(false);
      expect(afterByteChange.receipt.receiptId).not.toBe(sharedReceiptId);
      expect(validateAndBuildSpy).toHaveBeenCalledTimes(2);

      // Dependency fingerprint mutation MUST invalidate receipt immediately even with identical source bytes
      const fpSpy = vi
        .spyOn(engine as EngineAdapter & { getCompilationFingerprint(): Promise<string> }, "getCompilationFingerprint")
        .mockResolvedValue("dep-fingerprint-v2");
      const afterDepChange = await cache.validateAndBuildWithReceipt(
        engine,
        workspaceDir,
        path.join(root, "after-dep-out"),
        { timeoutMs: 60_000 },
      );
      fpSpy.mockRestore();
      expect(afterDepChange.cacheHit).toBe(false);
      expect(afterDepChange.receipt.receiptId).not.toBe(afterByteChange.receipt.receiptId);
      expect(validateAndBuildSpy).toHaveBeenCalledTimes(3);
    } finally {
      await previewManager.stop();
      await cache.dispose();
      ledger.close();
    }
  }, 60_000);

  it("promotes complete config + editable-document edits via promoteToRevision, embeds cold-boot JSON, survives GC, and rolls back cleanly", async () => {
    const root = await makeTempDir("pm-gap1-promote-rev-");
    const host = new StudioHost({ playtest: createPassingPlaytestExecutor("phase1-promote-v1") });
    try {
      const created = await host.createProject({
        targetDir: path.join(root, "studio-game"),
        name: "Promote Complete Document",
        engineId: "three-3d",
        skeletonId: "reedlight-post",
        autoBootstrapV1: false,
      });
      const req = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };
      const v1 = await host.ensureV1Bootstrapped(req);
      expect(v1?.committed, v1?.errorMessage).toBe(true);
      expect(v1?.revision?.revision).toBe(1);

      const initial = await host.getCreatorSessionState(req);
      const synced = await host.getCreatorSessionState({
        ...req,
        projectSessionEpoch: initial.projectSessionEpoch,
        syncEntities: [
          {
            objectId: "ceramic-vase",
            label: "陶艺花瓶",
            kind: "prop",
            editableProps: [
              { key: "color", label: "釉色", group: "material", type: "color", defaultValue: "#c26d48", applyPolicy: "live" },
              { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.5, max: 3, step: 0.1, defaultValue: 1, applyPolicy: "live" },
            ],
            props: { color: "#c26d48", scale: 1 },
          },
        ],
      });

      const editRes = await host.dispatchEditCommand({
        ...req,
        command: {
          operationId: "op-vase-promote",
          projectSessionEpoch: synced.projectSessionEpoch,
          expectedDocumentRevision: synced.documentRevision,
          target: { kind: "material", entityId: "ceramic-vase" },
          patch: { color: "#38bdf8", scale: 1.6 },
          source: "inspector",
        },
      });
      expect(editRes.result.status).toBe("accepted");
      expect(editRes.snapshot.entityPatchOverlay).toEqual({
        "ceramic-vase": { color: "#38bdf8", scale: 1.6 },
      });

      // Save an unpromoted CAS draft checkpoint first so GC retention covers BOTH draft checkpoints AND promoted revisions
      const draftCkpt = await host.createCreatorCheckpoint({ ...req, label: "Draft before promote" });
      expect(draftCkpt.ok).toBe(true);
      expect(draftCkpt.committedRevision).toBeNull();

      // Promote complete document (object overlay + config) to official v2!
      // Do not await the edit: promotion must capture AFTER an already accepted write settles.
      const queuedEdit = host.dispatchEditCommand({ ...req, command: {
        operationId: "queued-before-promotion", projectSessionEpoch: editRes.snapshot.projectSessionEpoch,
        expectedDocumentRevision: editRes.snapshot.documentRevision,
        target: { kind: "transform", entityId: "ceramic-vase" }, patch: { scale: 1.8 }, source: "inspector",
      } });
      const promotion = host.createCreatorCheckpoint({
        ...req,
        label: "Official v2 with vase material + scale",
        promoteToRevision: true,
      });
      expect((await queuedEdit).result.status).toBe("accepted");
      const promoted = await promotion;
      expect(promoted.ok).toBe(true);
      expect(promoted.committedRevision).toBe(2);
      expect(promoted.snapshot.dirty).toBe(false);
      expect(promoted.snapshot.entityPatchOverlay).toBeUndefined();
      expect(promoted.snapshot.lastCheckpointId).toBe(promoted.checkpointId);
      expect(
        promoted.snapshot.documentView.entities.find((e) => e.entityId === "ceramic-vase")?.props,
      ).toMatchObject({ color: "#38bdf8", scale: 1.8 });

      // Verify sealed CAS v2 source AND built index.html both contain the promoted editable-document!
      const stateAfterV2 = await host.getProjectState();
      expect(stateAfterV2.pointers.previewRev).toBe(2);
      const v2Rev = stateAfterV2.revisions.find((r) => r.revision === 2)!;
      const cas = new LocalCasStore(path.join(created.workspaceDir, ".pressmake", "cas"));
      await cas.init();
      const v2EditableDoc = JSON.parse((await cas.readSourceFile(v2Rev.sourceRev, "src/editable-document.json"))!);
      expect(
        v2EditableDoc.entities.find((e: { entityId: string }) => e.entityId === "ceramic-vase").props,
      ).toMatchObject({ color: "#38bdf8", scale: 1.8 });

      const v2Artifact = await cas.verifySealedArtifact(v2Rev.artifactDigestHex);
      const builtHtml = await readFile(path.join(v2Artifact.filesDir, "index.html"), "utf8");
      expect(builtHtml).toContain('id="pm-editable-document"');
      expect(builtHtml).toContain("#38bdf8");

      // Aggressive GC MUST retain draft checkpoint AND v1/v2 revisions
      await host.pruneProjectCache({ ...req, minAgeMs: 0 });
      expect(await cas.readSourceFile(v2Rev.sourceRev, "src/editable-document.json")).not.toBeNull();

      // Close & cold-reopen project from disk -> clean v2 baseline with promoted object props intact!
      await host.closeProject();
      const reopened = await host.openProject({ projectDir: created.workspaceDir, autoBootstrapV1: false });
      const reopenedReq = {
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      };
      const reopenedSession = await host.getCreatorSessionState(reopenedReq);
      expect(reopenedSession.dirty).toBe(false);
      expect(
        reopenedSession.documentView.entities.find((e) => e.entityId === "ceramic-vase")?.props,
      ).toMatchObject({ color: "#38bdf8", scale: 1.8 });

      // Rollback to v1 restores clean pre-promotion baseline without leaving stale v2 entity props
      const rb = await host.submitRollback({
        ...reopenedReq,
        targetRevision: 1,
        expectedRevision: reopened.pointers.previewRev!,
        expectedCasVersion: reopened.pointers.casVersion,
      });
      expect(rb.committed).toBe(true);
      const afterRollbackSession = await host.getCreatorSessionState(reopenedReq);
      expect(afterRollbackSession.documentView.entities.find((e) => e.entityId === "ceramic-vase")).toBeUndefined();
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it.each([new Three3DEngineAdapter(), new Phaser2DEngineAdapter()])("validates and literally embeds complete documents for $id", async engine => {
    const root = await makeTempDir("pm-document-embed-");
    const workspace = path.join(root, "work");
    await engine.scaffold(workspace, "blank", "Literal document");
    const caption = "$& $` $' </script><div>literal text</div>";
    const doc = { schemaVersion: 1, entities: [{ entityId: "one", label: "One", kind: "prop",
      editableProps: [{ key: "caption", type: "string" }], props: { caption } }] };
    await writeFile(path.join(workspace, "src/editable-document.json"), JSON.stringify(doc));
    const compiled = await engine.validateAndBuild(workspace, path.join(root, "out"), { timeoutMs: 60_000 });
    expect(compiled.validation.ok).toBe(true);
    const html = await readFile(path.join(compiled.artifact!.outDir, "index.html"), "utf8");
    const payload = /<script id="pm-editable-document" type="application\/json">([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(JSON.parse(payload).entities[0].props.caption).toBe(caption);
    await writeFile(path.join(workspace, "src/editable-document.json"), JSON.stringify({ schemaVersion: 1, entities: "invalid" }));
    expect((await engine.validate(workspace, { timeoutMs: 60_000 })).ok).toBe(false);
  }, 60_000);

  it("awaits cleanup of a cancelled last-waiter job before disposing the cache", async () => {
    const root = await makeTempDir("pm-cache-cancel-dispose-");
    const engine = new Three3DEngineAdapter();
    const workspace = path.join(root, "work");
    await engine.scaffold(workspace, "blank", "Cancel lifecycle");
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(engine, "validateAndBuild").mockImplementation(async (_work, _out, limits) => {
      entered();
      await new Promise<void>(resolve => limits.signal!.addEventListener("abort", () => resolve(), { once: true }));
      await gate;
      throw limits.signal!.reason;
    });
    const cache = new CompilationReceiptCache();
    const controller = new AbortController();
    const request = cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "out"), { timeoutMs: 60_000, signal: controller.signal });
    const rejected = expect(request).rejects.toThrow("cancelled");
    try {
      await started;
      controller.abort(new Error("cancelled"));
      await rejected;
      let disposed = false;
      const cleanup = cache.dispose().then(() => { disposed = true; });
      await Promise.resolve();
      expect(disposed).toBe(false);
      release();
      await cleanup;
      expect(cache.getStats().cachedReceiptCount).toBe(0);
    } finally { release(); await cache.dispose(); }
  }, 60_000);

  it("returns a verified artifact while its source snapshot is still locked for deletion", async () => {
    const root = await makeTempDir("pm-cache-locked-snapshot-");
    const engine = new Three3DEngineAdapter();
    const workspace = path.join(root, "work");
    const outDir = path.join(root, "out");
    await engine.scaffold(workspace, "blank", "Locked snapshot");

    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const compile = engine.validateAndBuild.bind(engine);
    let snapshotDir: string | undefined;
    vi.spyOn(engine, "validateAndBuild").mockImplementation((source, out, limits) => {
      snapshotDir = source;
      return compile(source, out, limits);
    });
    let markLocked!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>(resolve => { markLocked = resolve; });
    const unlocked = new Promise<void>(resolve => { releaseLock = resolve; });
    vi.mocked(rm).mockImplementation(async (file, options) => {
      if (file === snapshotDir) {
        markLocked();
        await unlocked;
      }
      await actualFs.rm(file, options);
    });

    const cache = new CompilationReceiptCache();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const request = cache.validateAndBuildWithReceipt(engine, workspace, outDir, { timeoutMs: 45_000 });
      void request.catch(() => {});
      await locked;
      await vi.advanceTimersByTimeAsync(45_000);
      await expect(request).resolves.toMatchObject({ artifact: { outDir }, validation: { ok: true }, cacheHit: false });
      await expect(access(path.join(outDir, "index.html"))).resolves.toBeUndefined();
      await expect(cache.validateWithReceipt(engine, workspace, { timeoutMs: 45_000 }))
        .resolves.toMatchObject({ cacheHit: true, validation: { ok: true } });

      let disposed = false;
      const disposal = cache.dispose().then(() => { disposed = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(disposed).toBe(false);
      releaseLock();
      await disposal;
      await expect(access(snapshotDir!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      releaseLock();
      await cache.dispose();
      vi.mocked(rm).mockReset();
      vi.useRealTimers();
    }
  }, 15_000);

  it("cancels a document promotion by the Workbench turn token and preserves its draft", async () => {
    const root = await makeTempDir("pm-promotion-cancel-");
    const passing = createPassingPlaytestExecutor("promotion-cancel");
    let block = false;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const playtest: PlaytestExecutor = { ...passing, run: async params => {
      if (!block) return passing.run(params);
      entered();
      return new Promise((_resolve, reject) => {
        const abort = () => reject(params.signal?.reason ?? new Error("cancelled"));
        if (params.signal?.aborted) abort();
        else params.signal?.addEventListener("abort", abort, { once: true });
      });
    } };
    const host = new StudioHost({ playtest });
    try {
      const created = await host.createProject({ targetDir: path.join(root, "work"), name: "Cancel promotion",
        engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false });
      const req = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(req))?.committed).toBe(true);
      const session = await host.getCreatorSessionState(req);
      const spec = session.documentView.specs.find(spec => spec.type === "number")!;
      if (spec.type !== "number") throw new Error("Numeric parameter missing");
      const value = session.documentView.values[spec.key] === spec.min ? spec.max : spec.min;
      expect((await host.dispatchEditCommand({ ...req, command: { operationId: "cancel-draft",
        projectSessionEpoch: session.projectSessionEpoch, expectedDocumentRevision: session.documentRevision,
        target: { kind: "param", key: spec.key }, patch: { [spec.key]: value }, source: "slider" } })).result.status).toBe("accepted");
      block = true;
      const promotion = host.createCreatorCheckpoint({ ...req, promoteToRevision: true, turnToken: "save-token" });
      await started;
      expect((await host.cancelActiveTurn({ ...req, turnToken: "save-token" })).outcome).toBe("cancelled");
      expect((await promotion).ok).toBe(false);
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);
      expect((await host.getCreatorSessionState(req)).dirty).toBe(true);
    } finally { await host.closeProject(); }
  }, 60_000);

  it("keeps an artifact alive while a consumer copies it across cache-capacity eviction", async () => {
    const root = await makeTempDir("pm-cache-copy-eviction-");
    const engine = new Three3DEngineAdapter();
    const workspace = path.join(root, "work");
    await engine.scaffold(workspace, "blank", "Cache reader lease");
    const alternatives = await Promise.all([0, 1, 2, 3].map(async index => {
      const dir = path.join(root, `variant-${index}`);
      await copyTrackedWorkspace(workspace, dir);
      await writeFile(path.join(dir, "src/variant.txt"), String(index));
      return dir;
    }));
    const cache = new CompilationReceiptCache({ maxEntries: 4 });
    const limits = { timeoutMs: 60_000 };
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let reader: Promise<unknown> | undefined;
    try {
      await cache.buildWithReceipt(engine, workspace, path.join(root, "first"), limits);
      const injected = cache as unknown as { materializeCachedArtifact(artifact: BuiltArtifact, out: string, signal?: AbortSignal): Promise<BuiltArtifact> };
      const materialize = injected.materializeCachedArtifact.bind(cache);
      vi.spyOn(injected, "materializeCachedArtifact").mockImplementationOnce(async (...args) => {
        entered();
        await gate;
        return materialize(...args);
      });
      reader = cache.buildWithReceipt(engine, workspace, path.join(root, "reader"), limits);
      void reader.catch(() => {});
      await started;
      await Promise.all(alternatives.map((dir, index) => cache.buildWithReceipt(engine, dir, path.join(root, `out-${index}`), limits)));
      release();
      await expect(reader).resolves.toHaveProperty("artifact");
      expect(cache.getStats().cachedReceiptCount).toBeLessThanOrEqual(4);
    } finally { release(); await reader?.catch(() => {}); await cache.dispose(); }
  }, 60_000);

  it("reports a committed promotion honestly if its auxiliary checkpoint index fails", async () => {
    const root = await makeTempDir("pm-promotion-index-failure-");
    const host = new StudioHost({ playtest: createPassingPlaytestExecutor("index-failure") });
    try {
      const created = await host.createProject({ targetDir: path.join(root, "work"), name: "Index failure",
        engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false });
      const req = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(req))?.committed).toBe(true);
      const session = await host.getCreatorSessionState(req);
      const spec = session.documentView.specs.find(spec => spec.type === "number")!;
      if (spec.type !== "number") throw new Error("Numeric parameter missing");
      await host.dispatchEditCommand({ ...req, command: { operationId: "index-draft",
        projectSessionEpoch: session.projectSessionEpoch, expectedDocumentRevision: session.documentRevision,
        target: { kind: "param", key: spec.key }, patch: { [spec.key]: spec.min }, source: "slider" } });
      const indexWrite = vi.spyOn(CreatorSession.prototype, "appendCheckpointRecord").mockRejectedValueOnce(new Error("disk error"));
      try {
        const promoted = await host.createCreatorCheckpoint({ ...req, promoteToRevision: true });
        expect(promoted).toMatchObject({ ok: true, committedRevision: 2 });
        expect(promoted.reason).toContain("disk error");
        expect(promoted.checkpointId).toBeUndefined();
        expect((await host.getProjectState()).pointers.previewRev).toBe(2);
      } finally { indexWrite.mockRestore(); }
    } finally { await host.closeProject(); }
  }, 60_000);

  it("honors explicit short waiter timeoutMs and aborts the last waiter cleanly", async () => {
    const root = await makeTempDir("pm-cache-waiter-timeout-");
    const engine = new Three3DEngineAdapter();
    const workspace = path.join(root, "work");
    await engine.scaffold(workspace, "blank", "Waiter timeout check");
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let aborted = false;
    vi.spyOn(engine, "validateAndBuild").mockImplementation(async (_work, _out, limits) => {
      markStarted();
      await new Promise<void>((resolve) => {
        if (limits.signal?.aborted) {
          aborted = true;
          resolve();
          return;
        }
        limits.signal?.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
      throw limits.signal?.reason ?? new Error("aborted");
    });
    const cache = new CompilationReceiptCache();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const waiter = cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "out"), { timeoutMs: 80 });
      void waiter.catch(() => {});
      await started;
      await vi.advanceTimersByTimeAsync(80);
      await expect(waiter).rejects.toThrow("Compilation waiter timed out after 80ms while running the engine compiler (three-3d)");
      expect(aborted).toBe(true);
      expect(cache.getStats().cachedReceiptCount).toBe(0);
    } finally {
      await cache.dispose();
      vi.useRealTimers();
    }
  }, 30_000);

  it("deduplicates single-hit source cache verification with structured I/O telemetry while failing closed on pre-copy and mid-copy corruption", async () => {
    const root = await makeTempDir("pm-cache-io-dedup-");
    const engine = new Three3DEngineAdapter();
    const workspace = path.join(root, "work");
    await engine.scaffold(workspace, "blank", "Single-hit I/O dedup");

    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const actualProtocolNode = await vi.importActual<typeof import("@pressmake/protocol/node")>("@pressmake/protocol/node");
    const verifyMock = vi.mocked(verifyBuiltArtifactOnDisk);
    const cpMock = vi.mocked(cp);
    verifyMock.mockImplementation((artifact, signal) => actualProtocolNode.verifyBuiltArtifactOnDisk(artifact, signal));
    cpMock.mockImplementation((src, dst, opts) => actualFs.cp(src, dst, opts));
    verifyMock.mockClear();

    const compileSpy = vi.spyOn(engine, "validateAndBuild");
    const cache = new CompilationReceiptCache();
    const limits = { timeoutMs: 60_000 };

    try {
      // 1. Cold compile: verifies cached source ONCE + destination ONCE (no duplicate source re-hash!)
      const outCold = path.join(root, "out-cold");
      const cold = await cache.validateAndBuildWithReceipt(engine, workspace, outCold, limits);
      expect(cold.cacheHit).toBe(false);
      expect(cold.validation.ok).toBe(true);
      expect(cold.artifact).toBeDefined();
      const artifactBytes = cold.artifact!.manifest.files.reduce((sum, f) => sum + f.bytes, 0);
      expect(artifactBytes).toBeGreaterThan(0);

      const cachedArtifactDir = compileSpy.mock.calls[0]![1];
      const coldSourceVerifies = verifyMock.mock.calls.filter(([art]) => art.outDir === cachedArtifactDir);
      const coldDestVerifies = verifyMock.mock.calls.filter(([art]) => art.outDir === outCold);
      expect(coldSourceVerifies).toHaveLength(1);
      expect(coldDestVerifies).toHaveLength(1);
      expect(cold.io.inputDigest.count).toBe(3);
      expect(cold.io.inputDigest.bytes).toBeGreaterThan(0);
      expect(cold.io.cacheValidation.count).toBe(1);
      expect(cold.io.cacheValidation.bytes).toBe(artifactBytes);
      expect(cold.io.cacheValidationDeduped).toEqual({ count: 1, bytes: artifactBytes });
      expect(cold.io.materializeCopy.count).toBe(1);
      expect(cold.io.materializeCopy.bytes).toBe(artifactBytes);
      expect(cold.io.destinationVerification.count).toBe(1);
      expect(cold.io.destinationVerification.bytes).toBe(artifactBytes);

      // 2. Hot cache hit: source cache dir verified ONCE (down from 2x!), destination verified ONCE, identical SHA-256!
      verifyMock.mockClear();
      const outHot = path.join(root, "out-hot");
      const hot = await cache.validateAndBuildWithReceipt(engine, workspace, outHot, limits);
      expect(hot.cacheHit).toBe(true);
      expect(hot.validation).toEqual(cold.validation);
      expect(hot.receipt.receiptId).toBe(cold.receipt.receiptId);
      expect(hot.artifact!.artifactDigestHex).toBe(cold.artifact!.artifactDigestHex);
      expect(hot.artifact!.manifest).toEqual(cold.artifact!.manifest);
      expect(compileSpy).toHaveBeenCalledTimes(1);

      const hotSourceVerifies = verifyMock.mock.calls.filter(([art]) => art.outDir === cachedArtifactDir);
      const hotDestVerifies = verifyMock.mock.calls.filter(([art]) => art.outDir === outHot);
      expect(hotSourceVerifies).toHaveLength(1);
      expect(hotDestVerifies).toHaveLength(1);
      expect(hot.io.inputDigest.count).toBe(1);
      expect(hot.io.inputDigest.durationMs).toBeGreaterThanOrEqual(0);
      expect(hot.io.cacheValidation.count).toBe(1);
      expect(hot.io.cacheValidation.bytes).toBe(artifactBytes);
      expect(hot.io.cacheValidationDeduped).toEqual({ count: 1, bytes: artifactBytes });
      expect(hot.io.materializeCopy.count).toBe(1);
      expect(hot.io.materializeCopy.bytes).toBe(artifactBytes);
      expect(hot.io.destinationVerification.count).toBe(1);
      expect(hot.io.destinationVerification.bytes).toBe(artifactBytes);

      // Cumulative telemetry reflects cold + hot accurately
      const statsAfterHot = cache.getStats();
      expect(statsAfterHot.io.inputDigest.count).toBe(4);
      expect(statsAfterHot.io.cacheValidation.count).toBe(2);
      expect(statsAfterHot.io.cacheValidationDeduped.count).toBe(2);
      expect(statsAfterHot.io.cacheValidationDeduped.bytes).toBe(artifactBytes * 2);
      expect(statsAfterHot.io.materializeCopy.count).toBe(2);
      expect(statsAfterHot.io.destinationVerification.count).toBe(2);

      // 3. Corruption injected DURING copy (after compile() verified source!) MUST still fail closed & evict poisoned entry
      const targetRel = cold.artifact!.manifest.files.find((f) => f.path.endsWith(".html") || f.path.endsWith(".js"))!.path;
      const outCorruptCopy = path.join(root, "out-corrupt-copy");
      cpMock.mockImplementationOnce(async (src, dst, opts) => {
        await actualFs.cp(src, dst, opts);
        await writeFile(path.join(String(dst), targetRel), "CORRUPTED_MID_COPY", "utf8");
      });
      await expect(cache.validateAndBuildWithReceipt(engine, workspace, outCorruptCopy, limits))
        .rejects.toThrow(/mismatch/i);
      // Corrupted destination cleaned up & poisoned cache entry evicted
      await expect(access(outCorruptCopy)).rejects.toMatchObject({ code: "ENOENT" });
      expect(cache.getStats().cachedReceiptCount).toBe(0);

      // 4. Subsequent build recompiles cleanly and restores a fresh verified cache entry
      const outRecovered = path.join(root, "out-recovered");
      const recovered = await cache.validateAndBuildWithReceipt(engine, workspace, outRecovered, limits);
      expect(recovered.cacheHit).toBe(false);
      expect(recovered.artifact!.artifactDigestHex).toBe(cold.artifact!.artifactDigestHex);
      expect(compileSpy).toHaveBeenCalledTimes(2);

      // 5. Corruption injected BEFORE hot hit (in cached source dir) still fails source verify & rebuilds cleanly
      const freshCachedDir = compileSpy.mock.calls[1]![1];
      await writeFile(path.join(freshCachedDir, targetRel), "TAMPERED_BEFORE_HIT", "utf8");
      const outAfterPreTamper = path.join(root, "out-after-pre-tamper");
      const rebuilt = await cache.validateAndBuildWithReceipt(engine, workspace, outAfterPreTamper, limits);
      expect(rebuilt.cacheHit).toBe(false);
      expect(rebuilt.artifact!.artifactDigestHex).toBe(cold.artifact!.artifactDigestHex);
      expect(compileSpy).toHaveBeenCalledTimes(3);

      // 6. Symlink injected into cached source dir AFTER compile() verify and BEFORE copy fails closed via destination verify
      const latestCachedDir = compileSpy.mock.calls[2]![1];
      const outSymlink = path.join(root, "out-symlink");
      cpMock.mockImplementationOnce(async (src, dst, opts) => {
        await symlink(path.join(latestCachedDir, targetRel), path.join(latestCachedDir, "evil-link.txt"));
        await actualFs.cp(src, dst, opts);
      });
      await expect(cache.buildWithReceipt(engine, workspace, outSymlink, limits))
        .rejects.toThrow(/Symlink forbidden|file count mismatch/i);
      await expect(access(outSymlink)).rejects.toMatchObject({ code: "ENOENT" });

      // 7. Concurrent same-key compile after cache clear compiles ONCE and shares verified source across waiters
      compileSpy.mockClear();
      verifyMock.mockClear();
      const [c1, c2, c3] = await Promise.all([
        cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "conc-1"), limits),
        cache.buildWithReceipt(engine, workspace, path.join(root, "conc-2"), limits),
        cache.validateWithReceipt(engine, workspace, limits),
      ]);
      expect(compileSpy).toHaveBeenCalledTimes(1);
      expect(c1.receipt.receiptId).toBe(c2.receipt.receiptId);
      expect(c1.receipt.receiptId).toBe(c3.receipt.receiptId);
      expect(c1.artifact!.artifactDigestHex).toBe(c2.artifact.artifactDigestHex);
      expect(c1.io.destinationVerification.count).toBe(1);
      expect(c2.io.destinationVerification.count).toBe(1);
      expect(c1.io.cacheValidationDeduped.count).toBe(1);
      expect(c2.io.cacheValidationDeduped.count).toBe(1);
      const concurrentCachedDir = compileSpy.mock.calls[0]![1];
      expect(verifyMock.mock.calls.filter(([art]) => art.outDir === concurrentCachedDir)).toHaveLength(1);
    } finally {
      cpMock.mockImplementation((src, dst, opts) => actualFs.cp(src, dst, opts));
      verifyMock.mockImplementation((artifact, signal) => actualProtocolNode.verifyBuiltArtifactOnDisk(artifact, signal));
      await cache.dispose();
    }
  }, 60_000);

  it("keeps a replacement receipt when a concurrent reader finishes verifying the old corrupt entry", async () => {
    const root = await makeTempDir("pm-cache-concurrent-corruption-");
    const workspace = path.join(root, "work");
    const engine = new Three3DEngineAdapter();
    await engine.scaffold(workspace, "blank", "Concurrent cache validation");
    const build = vi.spyOn(engine, "validateAndBuild");
    const cache = new CompilationReceiptCache();
    const limits = { timeoutMs: 60_000 };
    let startChecking!: () => void;
    let finishChecking!: () => void;
    const checking = new Promise<void>((resolve) => { startChecking = resolve; });
    const resume = new Promise<void>((resolve) => { finishChecking = resolve; });
    const verify = vi.mocked(verifyBuiltArtifactOnDisk);
    const actual = await vi.importActual<typeof import("@pressmake/protocol/node")>("@pressmake/protocol/node");
    try {
      const cold = await cache.buildWithReceipt(engine, workspace, path.join(root, "cold"), limits);
      const cachedDir = build.mock.calls[0]![1];
      await writeFile(path.join(cachedDir, cold.artifact.manifest.entry), "corrupt cached output");
      verify.mockImplementationOnce(async (artifact, signal) => {
        startChecking();
        await resume;
        return actual.verifyBuiltArtifactOnDisk(artifact, signal);
      });

      const slow = cache.buildWithReceipt(engine, workspace, path.join(root, "slow"), limits);
      await checking;
      const replacement = await cache.buildWithReceipt(engine, workspace, path.join(root, "replacement"), limits);
      finishChecking();
      const result = await slow;

      expect(replacement.cacheHit).toBe(false);
      expect(result.cacheHit).toBe(true);
      expect(result.artifact.artifactDigestHex).toBe(replacement.artifact.artifactDigestHex);
      expect(build).toHaveBeenCalledTimes(2);
      await expect(access(cachedDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      finishChecking();
      await cache.dispose();
    }
  }, 60_000);
});
