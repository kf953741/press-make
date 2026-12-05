import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba, MediaJobJournal } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { initStudioProject, openStudioProject } from "../project-lifecycle.js";
import type { StudioMediaProviderHandle } from "../host/types.js";
import { DirectorAsyncMediaBridge } from "./director-async-media-bridge.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubPlaytest() {
  return {
    suiteVersion: "2.0.0",
    async run() {
      return PlaytestEvidenceSchema.parse({
        evidenceId: "ev-bridge",
        artifactDigestHex: "a".repeat(64),
        testSuiteVersion: "2.0.0",
        seed: 42,
        startSceneId: "main",
        gameplayMode: "generic-interactive",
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
        durationMs: 1,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("DirectorAsyncMediaBridge — project-level async jobs, provenance & undoable slot adoption", () => {
  it("queues non-blocking project jobs into MediaJobJournal, survives turn cancellation, and supports undo/redo slot adoption", async () => {
    const projectDir = await makeTempDir("pm-dir-media-proj-");
    const stagedWorkspace = await makeTempDir("pm-dir-media-stage-");
    await initStudioProject({
      targetDir: projectDir,
      name: "Ceramic Wheel",
      engineId: "three-3d",
      skeletonId: "blank",
      playtestSuiteVersion: "2.0.0",
    });
    const opened = await openStudioProject({ projectDir, playtest: makeStubPlaytest() });
    cleanups.push(() => opened.ledger.close());

    await mkdir(path.join(stagedWorkspace, "src"), { recursive: true });
    const manifestRel = "src/assets.manifest.json";
    await writeFile(
      path.join(stagedWorkspace, manifestRel),
      await readFile(path.join(projectDir, manifestRel)),
    );

    const pngBytes = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(200) });
    let resolveProvider!: () => void;
    const providerGate = new Promise<void>((r) => {
      resolveProvider = r;
    });
    const generateImage = vi.fn(async () => {
      await providerGate;
      return {
        outcome: "completed" as const,
        bytes: pngBytes,
        mediaType: "image/png" as const,
        provider: "mock-studio-art",
        model: "ceramic-v1",
      };
    });

    const mediaProviderFactory = (): StudioMediaProviderHandle => ({
      providerAccountId: "acct-1",
      modelName: "ceramic-v1",
      provider: {
        id: "mock-studio-art",
        displayName: "MockStudioArt",
        kind: "local-library",
        guaranteesIdempotencyKeyDedup: true,
        async isAvailable() {
          return true;
        },
        generateImage,
      },
    });

    const journal = new MediaJobJournal(path.join(projectDir, ".pressmake", "director-media.sqlite"));
    const bridge = new DirectorAsyncMediaBridge({
      journal,
      detachFromTurnCancellation: true,
    });
    cleanups.push(async () => {
      await bridge.close();
      journal.close();
    });

    const turnAbort = new AbortController();
    const assetPlan = [
      {
        id: "mood-1",
        kind: "image",
        role: "Sunlit terracotta studio backdrop",
        targetPath: "assets/director/ceramic-backdrop.png",
        fallback: "Procedural warm plaster studio wall",
      },
    ];

    // 1. Enqueue returns synchronously without blocking first-playable!
    const enqueued = bridge.enqueuePlannedArtwork({
      projectId: opened.project.projectId,
      ledger: opened.ledger,
      store: opened.store,
      mediaProviderFactory,
      assetPlan,
      creatorRequest: "3D 阳光陶艺工作室",
      signal: turnAbort.signal,
    });
    expect(enqueued.blocksFirstPlayable).toBe(false);
    expect(enqueued.jobs).toHaveLength(1);
    expect(enqueued.guidance).toContain("assets/director/ceramic-backdrop.png");
    expect(enqueued.guidance).toContain("Procedural warm plaster studio wall");

    const jobId = enqueued.jobs[0]!.jobId;

    // 2. Duplicate enqueue is idempotent (no double-billing!)
    const dedup = bridge.enqueuePlannedArtwork({
      projectId: opened.project.projectId,
      ledger: opened.ledger,
      store: opened.store,
      mediaProviderFactory,
      assetPlan,
      creatorRequest: "3D 阳光陶艺工作室",
    });
    expect(dedup.jobs[0]!.jobId).toBe(jobId);

    // 3. Aborting the originating turn waiter MUST NOT kill the project-level background job!
    turnAbort.abort();
    resolveProvider();

    const completed = await bridge.waitForJob(jobId);
    expect(completed.status).toBe("candidate_ready");
    expect(completed.provenance).toMatchObject({
      source: "generated",
      provider: "mock-studio-art",
      model: "ceramic-v1",
    });
    expect(completed.provenance.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(generateImage).toHaveBeenCalledTimes(1);

    // Durable project MediaJobJournal recorded completion!
    const journalRows = bridge.listJournalRecords(opened.project.projectId);
    expect(journalRows).toHaveLength(1);
    expect(journalRows[0]!.status).toBe("completed");
    expect(journalRows[0]!.contentHash).toBe(completed.provenance.contentHash);

    // 4. Explicit verified slot adoption -> writes PNG + provenance to staged workspace only (projectDir untouched)
    const adoption = await bridge.adoptReadyCandidate({
      jobId,
      workspaceDir: stagedWorkspace,
    });
    expect(adoption.state).toBe("adopted");
    expect(adoption.impactScope).toBe("asset_slot");
    expect(adoption.provenance).toMatchObject({
      source: "generated",
      provider: "mock-studio-art",
      model: "ceramic-v1",
    });
    expect(await readFile(path.join(stagedWorkspace, adoption.targetPath))).toEqual(Buffer.from(pngBytes));
    expect(existsSync(path.join(projectDir, adoption.targetPath))).toBe(false);
    const adoptedManifest = JSON.parse(await readFile(path.join(stagedWorkspace, manifestRel), "utf8"));
    expect(adoptedManifest.slots.some((s: { slotId: string }) => s.slotId === adoption.slotId)).toBe(true);

    // 5. Undo slot adoption -> cleanly reverts manifest & removes staged asset, restoring procedural fallback!
    const undone = await bridge.undoSlotAdoption(adoption.adoptionId);
    expect(undone.undone).toBe(true);
    expect(undone.restoredToFallback).toBe(true);
    expect(undone.fallback).toBe("Procedural warm plaster studio wall");
    expect(existsSync(path.join(stagedWorkspace, adoption.targetPath))).toBe(false);
    const revertedManifest = JSON.parse(await readFile(path.join(stagedWorkspace, manifestRel), "utf8"));
    expect(revertedManifest.slots.some((s: { slotId: string }) => s.slotId === adoption.slotId)).toBe(false);
    expect(bridge.getJob(jobId)?.status).toBe("reverted");
    expect((await bridge.undoSlotAdoption(adoption.adoptionId)).undone).toBe(false);

    // 6. Redo slot adoption -> restores verified candidate with ZERO extra provider call!
    const redone = await bridge.redoSlotAdoption(adoption.adoptionId);
    expect(redone.state).toBe("adopted");
    expect(await readFile(path.join(stagedWorkspace, adoption.targetPath))).toEqual(Buffer.from(pngBytes));
    expect(generateImage).toHaveBeenCalledTimes(1);

    // Later user edits are never overwritten by a stale undo or redo.
    const newerBytes = Buffer.from(pngBytes); newerBytes[newerBytes.length - 1] = newerBytes[newerBytes.length - 1]! ^ 1;
    await writeFile(path.join(stagedWorkspace, adoption.targetPath), newerBytes);
    await expect(bridge.undoSlotAdoption(adoption.adoptionId)).rejects.toThrow("stale undo");
    expect(await readFile(path.join(stagedWorkspace, adoption.targetPath))).toEqual(newerBytes);
    const newer = bridge.enqueuePlannedArtwork({
      projectId: opened.project.projectId, ledger: opened.ledger, store: opened.store,
      mediaProviderFactory, assetPlan: [{ ...assetPlan[0]!, role: "New user-approved backdrop plan" }],
    });
    await bridge.waitForJob(newer.jobs[0]!.jobId);
    await expect(bridge.adoptReadyCandidate({ jobId, workspaceDir: stagedWorkspace })).rejects.toThrow("superseded");

    // A provider completing after teardown begins must remain collectable and never be billed again.
    let releaseLate!: () => void;
    let markStarted!: () => void;
    const lateGate = new Promise<void>((r) => { releaseLate = r; });
    const lateStarted = new Promise<void>((r) => { markStarted = r; });
    const late = bridge.enqueuePlannedArtwork({
      projectId: opened.project.projectId, ledger: opened.ledger, store: opened.store,
      mediaProviderFactory: () => {
        const handle = mediaProviderFactory();
        return { ...handle, provider: { ...handle.provider, async generateImage() {
          markStarted(); await lateGate;
          return { outcome: "completed", bytes: pngBytes, mediaType: "image/png", provider: "mock-studio-art", model: "ceramic-v1" };
        } } };
      },
      assetPlan: [{ ...assetPlan[0]!, targetPath: "assets/director/late.png" }],
    });
    await lateStarted;
    const closing = bridge.close(); releaseLate(); await closing;
    expect(bridge.getJob(late.jobs[0]!.jobId)?.status).toBe("candidate_ready");
    expect(bridge.listJournalRecords(opened.project.projectId).find((r) => r.collectionOptions?.outputPath === "assets/director/late.png")?.status).toBe("completed");
  });

  it("handles missing provider gracefully with explicit fallback and never blocks first playable", async () => {
    const projectDir = await makeTempDir("pm-dir-media-noprov-");
    await initStudioProject({
      targetDir: projectDir,
      name: "No Provider",
      engineId: "phaser-2d",
      skeletonId: "blank",
      playtestSuiteVersion: "2.0.0",
    });
    const opened = await openStudioProject({ projectDir, playtest: makeStubPlaytest() });
    const bridge = new DirectorAsyncMediaBridge();
    cleanups.push(async () => {
      await bridge.close();
      opened.ledger.close();
    });

    const enqueued = bridge.enqueuePlannedArtwork({
      projectId: opened.project.projectId,
      ledger: opened.ledger,
      store: opened.store,
      assetPlan: [
        {
          id: "bg",
          kind: "image",
          role: "Ink desk backdrop",
          targetPath: "assets/director/ink-desk.png",
          fallback: "Procedural warm rice-paper texture",
        },
      ],
    });
    expect(enqueued.blocksFirstPlayable).toBe(false);
    expect(enqueued.jobs[0]!.status).toBe("unavailable");
    expect(enqueued.jobs[0]!.provenance.source).toBe("fallback_procedural");
    expect(enqueued.jobs[0]!.fallback).toBe("Procedural warm rice-paper texture");
  });
});
