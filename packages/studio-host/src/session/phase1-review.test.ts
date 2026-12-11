import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import type { EngineAdapter } from "@pressmake/protocol";
import { LocalCasStore } from "@pressmake/core";
import { StudioHost } from "../host.js";
import { CompilationReceiptCache } from "./compilation-receipt-cache.js";
import { CreatorSession } from "./creator-session.js";
import { materializePhase1FixtureWorkspace, PHASE1_FIXTURES } from "./phase1-fixtures.js";
import { resolveDeclaredNaturalLanguageEdit } from "./natural-language-edit-router.js";

const dirs: string[] = [];
async function temp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-p1-review-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function openModel() {
  const dir = await temp();
  await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
  const session = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 1, engineId: "three-3d" });
  return { dir, session };
}
function edit(session: CreatorSession, operationId: string, value: number) {
  return session.dispatchEditCommand({ operationId, projectSessionEpoch: session.getEpoch(),
    expectedDocumentRevision: session.getDocumentRevision(), source: "slider", target: { kind: "param", key: "topSpeed" }, patch: { topSpeed: value } });
}

describe("Phase 1 architecture review regressions", () => {
  it.each([
    "把相机拉近一点，同时加一个二段跳和 BOSS 关",
    "把镜头拉近一点并把车速调高",
    "把镜头拉近一点，背景改成雪山",
    "把镜头拉近一点然后改成俯视关卡",
    "不要把镜头拉近一点",
    "能否把镜头拉近一点？",
    "把最高车速调到 9999",
    "把主角卡丁车缩放调到 -100",
    "把最高车速调到 2e3",
    "把相机拉近一点加个二段跳",
    "把主角卡丁车改成天蓝色删掉敌人",
    "把镜头拉近一点震动频率提高",
    "把主角卡丁车改成红色蓝色",
    "把主角卡丁车改成磨砂亮面",
    "把最高车速调到 30 40",
  ])("routes the entire unsupported request to the agent: %s", async text => {
    const { session } = await openModel();
    expect(resolveDeclaredNaturalLanguageEdit({ text, documentView: session.getSnapshot().documentView, projectSessionEpoch: 1 }).kind).toBe("not_declared");
  });

  it("serializes duplicate commands, persists idempotency and refuses forged/partial ACKs", async () => {
    const { dir, session } = await openModel();
    const [first, duplicate] = await Promise.all([edit(session, "same-op", 42), edit(session, "same-op", 42)]);
    expect(first.result.documentRevision).toBe(1);
    expect(duplicate.result.documentRevision).toBe(1);
    expect(session.getSnapshot().undoCount).toBe(1);
    expect((await edit(session, "same-op", 43)).result.status).toBe("rejected");
    for (const ack of [
      { operationId: "invented", appliedProps: { topSpeed: 42 } },
      { operationId: "same-op", appliedProps: {} },
      { operationId: "same-op", appliedProps: { topSpeed: 41 } },
    ]) expect((await session.ackStageRevision({ projectSessionEpoch: 1, appliedRevision: 1, ok: true, ...ack })).accepted).toBe(false);
    const validAck = { projectSessionEpoch: 1, appliedRevision: 1, ok: true,
      operationId: "same-op", appliedProps: { topSpeed: 42 } };
    const sessionDir = path.join(dir, ".pressmake/creator-session");
    const journalPath = path.join(sessionDir, "journal.json");
    const draftPath = path.join(sessionDir, "config.draft.json");
    const originalDraft = await stat(draftPath);
    const beforeAck = session.getSnapshot();
    await rename(journalPath, journalPath + ".backup");
    await mkdir(journalPath);
    await expect(session.ackStageRevision(validAck)).rejects.toThrow();
    expect(session.getSnapshot()).toMatchObject({
      lastStageAckRevision: beforeAck.lastStageAckRevision,
      activeRuntimeRevision: beforeAck.activeRuntimeRevision,
    });
    await rm(journalPath, { recursive: true });
    await rename(journalPath + ".backup", journalPath);
    const valid = await session.ackStageRevision(validAck);
    expect(valid.accepted).toBe(true);
    expect(JSON.parse(await readFile(journalPath, "utf8"))).toMatchObject({ lastStageAckRevision: 1, activeRuntimeRevision: 1 });
    expect(await stat(draftPath)).toMatchObject({ ino: originalDraft.ino, mtimeMs: originalDraft.mtimeMs });
    session.close();
    const reopened = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 2, engineId: "three-3d" });
    expect((await edit(reopened, "same-op", 42)).result.documentRevision).toBe(1);
    expect(reopened.getSnapshot().undoCount).toBe(1);
  });

  it("keeps a checkpoint and concurrent edit in distinct durable revisions", async () => {
    const { dir, session } = await openModel();
    await edit(session, "first", 42);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const checkpoint = session.createCheckpoint({ persistToCas: async ({ documentView }) => {
      expect(documentView.documentRevision).toBe(1);
      started();
      await gate;
      return { sourceRev: "a".repeat(64), committedRevision: null };
    } });
    await entered;
    const later = edit(session, "later", 43);
    release();
    expect((await checkpoint).documentRevision).toBe(1);
    expect((await later).snapshot.dirty).toBe(true);
    const journal = JSON.parse(await readFile(path.join(dir, ".pressmake/creator-session/journal.json"), "utf8"));
    expect(journal.documentRevision).toBe(2);
    expect(journal.documentView.values.topSpeed).toBe(43);
    expect(journal.dirty).toBe(true);
  });

  it("rolls back an unpersisted edit when the journal cannot be written", async () => {
    const { dir, session } = await openModel();
    await mkdir(path.join(dir, ".pressmake"), { recursive: true });
    await writeFile(path.join(dir, ".pressmake/creator-session"), "blocks directory creation");
    await expect(edit(session, "failed", 42)).rejects.toThrow();
    expect(session.getSnapshot()).toMatchObject({ documentRevision: 0, undoCount: 0, dirty: false });
    await rm(path.join(dir, ".pressmake/creator-session"));
    expect((await edit(session, "failed", 42)).result.status).toBe("accepted");
  });

  it("archives a stale baseline instead of overriding a legacy commit on reopen", async () => {
    const { dir, session } = await openModel();
    await edit(session, "draft", 42);
    session.close();
    const configPath = path.join(dir, "src/config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.values.topSpeed = 55;
    await writeFile(configPath, JSON.stringify(config));
    const fresh = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 2, engineId: "three-3d" });
    expect(fresh.getSnapshot().documentView.values.topSpeed).toBe(55);
    expect(fresh.getSnapshot().canUndo).toBe(false);
    expect((await readdir(path.join(dir, ".pressmake/creator-session"))).some(file => file.startsWith("journal-before-source-change-"))).toBe(true);
  });

  it("creates a real host checkpoint in CAS and recovers its journal without moving SQLite version pointers", async () => {
    const root = await temp();
    const host = new StudioHost({ playtest: { suiteVersion: "review", run: async () => { throw new Error("Draft checkpoints must not invoke browser gates"); } } });
    try {
      const project = await host.createProject({ targetDir: path.join(root, "game"), name: "Review checkpoint", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      const req = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
      const initial = await host.getCreatorSessionState(req);
      const before = await host.getCreatorSessionState({ ...req, projectSessionEpoch: initial.projectSessionEpoch, syncEntities: [{ objectId: "vase", label: "Vase", kind: "prop",
        editableProps: [{ key: "scale", type: "number", group: "transform", min: 0.5, max: 3, step: 0.1 }], props: { scale: 1 } }] });
      const edited = await host.dispatchEditCommand({ ...req, command: { operationId: "scale", projectSessionEpoch: before.projectSessionEpoch,
        expectedDocumentRevision: 0, target: { kind: "transform", entityId: "vase" }, patch: { scale: 1.5 }, source: "inspector" } });
      expect(edited.result.status).toBe("accepted");
      expect((await host.createCreatorCheckpoint({ ...req, promoteToRevision: true })).ok).toBe(false);
      const checkpoint = await host.createCreatorCheckpoint(req);
      expect(checkpoint.ok).toBe(true);
      const records = JSON.parse(await readFile(path.join(project.workspaceDir, ".pressmake/creator-session/checkpoints.json"), "utf8"));
      const cas = new LocalCasStore(path.join(project.workspaceDir, ".pressmake/cas"));
      await cas.init();
      const saved = JSON.parse((await cas.readSourceFile(records[0].sourceRev, "src/editable-document.json"))!);
      expect(saved.entities.find((entity: { entityId: string }) => entity.entityId === "vase").props.scale).toBe(1.5);
      expect((await host.getProjectState()).pointers).toMatchObject({ ...project.pointers, updatedAt: expect.any(String) });
      await host.pruneProjectCache({ ...req, minAgeMs: 0 });
      expect(await cas.readSourceFile(records[0].sourceRev, "src/editable-document.json")).not.toBeNull();
      await host.closeProject();
      const reopened = await host.openProject({ projectDir: project.workspaceDir, autoBootstrapV1: false });
      const recovered = await host.getCreatorSessionState({ projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId });
      expect(recovered.documentView.entities.find(entity => entity.entityId === "vase")?.props.scale).toBe(1.5);
      expect(recovered.undoCount).toBe(1);
      expect(recovered.lastCheckpointId).toBe(checkpoint.checkpointId);
    } finally { await host.closeProject(); }
  });

  it("shares cold validation/build consumers and invalidates bytes, versions and runtime dependencies", async () => {
    const root = await temp();
    const workspace = path.join(root, "work");
    const { engine } = await materializePhase1FixtureWorkspace("ceramic-studio-3d", workspace);
    const compile = vi.spyOn(engine, "validateAndBuild");
    const cache = new CompilationReceiptCache();
    try {
      const limits = { timeoutMs: 60_000 };
      const [combined, validation, built] = await Promise.all([
        cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "out1"), limits),
        cache.validateWithReceipt(engine, workspace, limits),
        cache.buildWithReceipt(engine, workspace, path.join(root, "out2"), limits),
      ]);
      expect(compile).toHaveBeenCalledTimes(1);
      expect(combined.receipt.receiptId).toBe(validation.receipt.receiptId);
      expect(built.artifact.artifactDigestHex).toBe(combined.artifact?.artifactDigestHex);
      const receiptCopy = cache.getReceipt(combined.receipt.receiptId)!;
      receiptCopy.validation.ok = false;
      expect(cache.getReceipt(combined.receipt.receiptId)?.validation.ok).toBe(true);
      // A same-size source mutation is content-based, independent of timestamps.
      await writeFile(path.join(workspace, "src/review.txt"), "one");
      const changed = await cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "out3"), limits);
      expect(changed.receipt.receiptId).not.toBe(combined.receipt.receiptId);
      await writeFile(path.join(workspace, "src/review.txt"), "two");
      expect((await cache.validateWithReceipt(engine, workspace, limits)).cacheHit).toBe(false);
      const fingerprint = vi.spyOn(engine as EngineAdapter & { getCompilationFingerprint(): Promise<string> }, "getCompilationFingerprint").mockResolvedValue("updated-runtime-pack");
      expect((await cache.validateWithReceipt(engine, workspace, limits)).cacheHit).toBe(false);
      fingerprint.mockRestore();
      await expect(cache.buildWithReceipt(engine, workspace, path.join(root, "limited"), { ...limits, maxOutputBytes: 1 })).rejects.toThrow("maxOutputBytes");
    } finally { await cache.dispose(); }
  }, 60_000);

  it("keeps a shared compile alive when one waiter cancels and discards tampered cached bytes", async () => {
    const root = await temp();
    const workspace = path.join(root, "work");
    const { engine } = await materializePhase1FixtureWorkspace("ceramic-studio-3d", workspace);
    const originalCompile = engine.validateAndBuild!.bind(engine);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const spy = vi.spyOn(engine as Three3DEngineAdapter, "validateAndBuild").mockImplementation(async (...args) => {
      entered();
      await gate;
      return originalCompile(...args);
    });
    const cache = new CompilationReceiptCache();
    const controller = new AbortController();
    try {
      const cancelled = cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "cancelled"), { timeoutMs: 60_000, signal: controller.signal });
      const cancelledAssertion = expect(cancelled).rejects.toThrow("cancelled waiter");
      const retained = cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "retained"), { timeoutMs: 60_000 });
      await started;
      controller.abort(new Error("cancelled waiter"));
      await cancelledAssertion;
      release();
      const result = await retained;
      expect(result.validation.ok).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      const cachedDir = spy.mock.calls[0]![1];
      const entry = result.artifact!.manifest.files.find(file => file.path.endsWith(".js"))!;
      await writeFile(path.join(cachedDir, entry.path), "tampered");
      expect((await cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "rebuilt"), { timeoutMs: 60_000 })).cacheHit).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally { release(); await cache.dispose(); }
  }, 60_000);
});
