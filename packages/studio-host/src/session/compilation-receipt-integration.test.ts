import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  type PlaytestExecutor,
} from "@pressmake/core";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import {
  PlaytestEvidenceSchema,
  type EngineAdapter,
  type PlaytestEvidence,
  type ProjectMeta,
} from "@pressmake/protocol";
import { DraftPreviewManager } from "../dev-preview.js";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { CompilationReceiptCache } from "./compilation-receipt-cache.js";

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
    await engine.scaffold(workspaceDir, "skyward-drift", "Shared Receipt Verification");

    const store = new LocalCasStore(casDir);
    await store.init();
    const ledger = new LocalLedger(dbPath);
    const project: ProjectMeta = {
      projectId: "proj-shared-receipt",
      name: "Shared Receipt Verification",
      engineId: "three-3d",
      skeletonId: "skyward-drift",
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
      const playSessionOut = path.join(root, "play-session-out");
      const playInspect = await cache.validateAndBuildWithReceipt(engine, workspaceDir, playSessionOut, {
        timeoutMs: 60_000,
      });
      expect(playInspect.cacheHit).toBe(true);
      expect(playInspect.validation.ok).toBe(true);
      expect(playInspect.artifact?.artifactDigestHex).toBe(draftResult.artifactDigestHex);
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
      await writeFile(mainPath, `${mainSrc}\n// 1-byte tweak\n`, "utf8");
      const afterByteChange = await cache.validateAndBuildWithReceipt(
        engine,
        workspaceDir,
        path.join(root, "after-byte-out"),
        { timeoutMs: 60_000 },
      );
      expect(afterByteChange.cacheHit).toBe(false);
      expect(afterByteChange.receipt.receiptId).not.toBe(playInspect.receipt.receiptId);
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
        skeletonId: "skyward-drift",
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
      const promoted = await host.createCreatorCheckpoint({
        ...req,
        label: "Official v2 with vase material + scale",
        promoteToRevision: true,
      });
      expect(promoted.ok).toBe(true);
      expect(promoted.committedRevision).toBe(2);
      expect(promoted.snapshot.dirty).toBe(false);
      expect(promoted.snapshot.entityPatchOverlay).toBeUndefined();
      expect(
        promoted.snapshot.documentView.entities.find((e) => e.entityId === "ceramic-vase")?.props,
      ).toMatchObject({ color: "#38bdf8", scale: 1.6 });

      // Verify sealed CAS v2 source AND built index.html both contain the promoted editable-document!
      const stateAfterV2 = await host.getProjectState();
      expect(stateAfterV2.pointers.previewRev).toBe(2);
      const v2Rev = stateAfterV2.revisions.find((r) => r.revision === 2)!;
      const cas = new LocalCasStore(path.join(created.workspaceDir, ".pressmake", "cas"));
      await cas.init();
      const v2EditableDoc = JSON.parse((await cas.readSourceFile(v2Rev.sourceRev, "src/editable-document.json"))!);
      expect(
        v2EditableDoc.entities.find((e: { entityId: string }) => e.entityId === "ceramic-vase").props,
      ).toMatchObject({ color: "#38bdf8", scale: 1.6 });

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
      ).toMatchObject({ color: "#38bdf8", scale: 1.6 });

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
});
