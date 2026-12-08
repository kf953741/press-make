import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  MediaJobConflictError,
  MediaJobFingerprintMismatchError,
  MediaJobJournal,
} from "./media-job-journal.js";

const FP_A = sha256Hex("request-a");
const FP_B = sha256Hex("request-b");
const HASH_GLB = sha256Hex("glb-artifact-bytes");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-journal-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("MediaJobJournal", () => {
  it("opens WAL SQLite database with strict pragmas and rejects symlink paths", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "nested", "media-jobs.sqlite");
    const journal = new MediaJobJournal(dbPath);
    expect(journal.isOpen()).toBe(true);

    const claim = journal.claimSubmission({
      projectId: "proj-1",
      kind: "model3d",
      providerId: "tripo",
      model: "v3.0-20250812",
      idempotencyKey: "k-wal",
      requestFingerprint: FP_A,
    });
    expect(claim.action).toBe("submit");
    journal.close();
    expect(journal.isOpen()).toBe(false);

    // Reopen raw DB to verify WAL mode and persisted row
    const inspect = new DatabaseSync(dbPath);
    try {
      const mode = inspect.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");
    } finally {
      inspect.close();
    }

    // Reject symlink leaf or ancestor directory
    const linkDir = path.join(dir, "symlink-dir");
    await symlink(path.join(dir, "nested"), linkDir);
    expect(() => new MediaJobJournal(path.join(linkDir, "other.sqlite"))).toThrow(/symlink/i);
  });

  it("handles initial claim, live owner in_progress, and dead-PID crash recovery to unknown_outcome", () => {
    let alivePids = new Set<number>([process.pid, 42424]);
    const journal = new MediaJobJournal(":memory:", {
      isPidAlive: (pid) => alivePids.has(pid),
    });
    try {
      const first = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "crash-key",
        requestFingerprint: FP_A,
        ownerPid: 42424,
      });
      expect(first.action).toBe("submit");
      expect(first.job.status).toBe("claimed");
      expect(first.job.ownerPid).toBe(42424);
      expect(first.job.version).toBe(1);

      // While owner PID is alive, concurrent claim sees in_progress
      const concurrent = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "crash-key",
        requestFingerprint: FP_A,
        ownerPid: process.pid,
      });
      expect(concurrent.action).toBe("in_progress");
      expect(concurrent.job.version).toBe(1);

      // Simulate SIGKILL of PID 42424 before recording providerJobId
      alivePids.delete(42424);

      const recovered = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "crash-key",
        requestFingerprint: FP_A,
        ownerPid: process.pid,
      });
      expect(recovered.action).toBe("failed_terminal");
      expect(recovered.job.status).toBe("unknown_outcome");
      expect(recovered.job.errorMessage).toBe(
        "Previous owner process exited before recording provider job ID",
      );
      expect(recovered.job.ownerPid).toBeNull();
      expect(recovered.job.version).toBe(2);

      // Retrying again MUST stay failed_terminal (never silent double-charge!)
      const again = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "crash-key",
        requestFingerprint: FP_A,
      });
      expect(again.action).toBe("failed_terminal");
      expect(again.job.status).toBe("unknown_outcome");
      expect(again.job.version).toBe(2);
    } finally {
      journal.close();
    }
  });

  it("detects a real exited OS process via default process.kill(pid, 0) probe", () => {
    const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    expect(typeof child.pid).toBe("number");
    const deadPid = child.pid!;

    const journal = new MediaJobJournal(":memory:");
    try {
      const first = journal.claimSubmission({
        projectId: "proj-real-pid",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "real-dead-pid",
        requestFingerprint: FP_A,
        ownerPid: deadPid,
      });
      expect(first.action).toBe("submit");

      const second = journal.claimSubmission({
        projectId: "proj-real-pid",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "real-dead-pid",
        requestFingerprint: FP_A,
      });
      expect(second.action).toBe("failed_terminal");
      expect(second.job.status).toBe("unknown_outcome");
      expect(second.job.errorMessage).toBe(
        "Previous owner process exited before recording provider job ID",
      );
    } finally {
      journal.close();
    }
  });

  it("throws MediaJobFingerprintMismatchError when idempotencyKey is reused with different fingerprint", () => {
    const journal = new MediaJobJournal(":memory:");
    try {
      journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "meshy",
        model: "meshy-6",
        idempotencyKey: "same-key",
        requestFingerprint: FP_A,
      });

      expect(() =>
        journal.claimSubmission({
          projectId: "proj-1",
          kind: "model3d",
          providerId: "meshy",
          model: "meshy-6",
          idempotencyKey: "same-key",
          requestFingerprint: FP_B,
        }),
      ).toThrow(MediaJobFingerprintMismatchError);

      // Different kind or providerAccountId does not collide
      const otherKind = journal.claimSubmission({
        projectId: "proj-1",
        kind: "image",
        providerId: "openai",
        model: "gpt-image-1",
        idempotencyKey: "same-key",
        requestFingerprint: FP_B,
      });
      expect(otherKind.action).toBe("submit");

      const otherAccount = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "meshy",
        providerAccountId: "acct-2",
        model: "meshy-6",
        idempotencyKey: "same-key",
        requestFingerprint: FP_B,
      });
      expect(otherAccount.action).toBe("submit");
    } finally {
      journal.close();
    }
  });

  it("supports submitted -> poll_remote, unknown_outcome with providerJobId -> poll_remote, and completed -> reuse_completed", () => {
    const journal = new MediaJobJournal(":memory:");
    try {
      const claim = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "happy-key",
        requestFingerprint: FP_A,
      });
      expect(claim.action).toBe("submit");

      const submitted = journal.recordRemoteSubmitted(claim.job.jobId, {
        providerJobId: "tripo-task-001",
        expectedVersion: 1,
      });
      expect(submitted.status).toBe("submitted");
      expect(submitted.providerJobId).toBe("tripo-task-001");
      expect(submitted.version).toBe(2);

      const pollAfterSubmit = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "happy-key",
        requestFingerprint: FP_A,
      });
      expect(pollAfterSubmit.action).toBe("poll_remote");
      expect(pollAfterSubmit.job.providerJobId).toBe("tripo-task-001");

      // Timeout during polling records unknown_outcome WITH providerJobId -> retry MUST poll_remote
      const timedOut = journal.recordUnknownOutcome(claim.job.jobId, {
        errorMessage: "Poll timed out",
        providerJobId: "tripo-task-001",
        expectedVersion: 2,
      });
      expect(timedOut.status).toBe("unknown_outcome");
      expect(timedOut.version).toBe(3);

      const resumePoll = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "happy-key",
        requestFingerprint: FP_A,
      });
      expect(resumePoll.action).toBe("poll_remote");
      expect(resumePoll.job.providerJobId).toBe("tripo-task-001");

      const completed = journal.recordCompleted(claim.job.jobId, {
        localPath: "assets/models/hero.glb",
        contentHash: HASH_GLB,
        mediaType: "model/gltf-binary",
        costUsd: 0.25,
        resultJson: JSON.stringify({ triangles: 4800 }),
        expectedVersion: 3,
      });
      expect(completed.status).toBe("completed");
      expect(completed.localPath).toBe("assets/models/hero.glb");
      expect(completed.contentHash).toBe(HASH_GLB);
      expect(completed.costUsd).toBe(0.25);
      expect(completed.version).toBe(4);

      const reuse = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "happy-key",
        requestFingerprint: FP_A,
      });
      expect(reuse.action).toBe("reuse_completed");
      expect(reuse.job.contentHash).toBe(HASH_GLB);
    } finally {
      journal.close();
    }
  });

  it("reclaims failed jobs ONLY when confirmedNotExecuted is true", () => {
    const journal = new MediaJobJournal(":memory:");
    try {
      // Case 1: confirmedNotExecuted === false -> terminal
      const c1 = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "meshy",
        model: "meshy-6",
        idempotencyKey: "fail-unsafe",
        requestFingerprint: FP_A,
      });
      journal.recordFailed(c1.job.jobId, {
        errorMessage: "Provider 500 error",
        confirmedNotExecuted: false,
        expectedVersion: 1,
      });
      const retry1 = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "meshy",
        model: "meshy-6",
        idempotencyKey: "fail-unsafe",
        requestFingerprint: FP_A,
      });
      expect(retry1.action).toBe("failed_terminal");

      // Case 2: confirmedNotExecuted === true -> safe reclaim
      const c2 = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "meshy",
        model: "meshy-6",
        idempotencyKey: "fail-safe",
        requestFingerprint: FP_A,
      });
      const failedSafe = journal.recordFailed(c2.job.jobId, {
        errorMessage: "HTTP 429 rate limited before execution",
        confirmedNotExecuted: true,
        expectedVersion: 1,
      });
      expect(failedSafe.confirmedNotExecuted).toBe(true);
      expect(failedSafe.version).toBe(2);

      const retry2 = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "meshy",
        model: "meshy-6",
        idempotencyKey: "fail-safe",
        requestFingerprint: FP_A,
        ownerPid: process.pid,
      });
      expect(retry2.action).toBe("submit");
      expect(retry2.job.status).toBe("claimed");
      expect(retry2.job.confirmedNotExecuted).toBe(false);
      expect(retry2.job.errorMessage).toBeNull();
      expect(retry2.job.ownerPid).toBe(process.pid);
      expect(retry2.job.version).toBe(3);
    } finally {
      journal.close();
    }
  });

  it("enforces optimistic version CAS conflicts and forbids downgrading completed jobs", () => {
    const journal = new MediaJobJournal(":memory:");
    try {
      const claim = journal.claimSubmission({
        projectId: "proj-1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "cas-key",
        requestFingerprint: FP_A,
      });
      journal.recordRemoteSubmitted(claim.job.jobId, {
        providerJobId: "t-123",
        expectedVersion: 1,
      });

      expect(() =>
        journal.recordUnknownOutcome(claim.job.jobId, {
          errorMessage: "stale write",
          expectedVersion: 1,
        }),
      ).toThrow(MediaJobConflictError);

      expect(() =>
        journal.recordFailed(claim.job.jobId, {
          errorMessage: "stale fail",
          confirmedNotExecuted: false,
          expectedVersion: 1,
        }),
      ).toThrow(MediaJobConflictError);

      journal.recordCompleted(claim.job.jobId, {
        contentHash: HASH_GLB,
        mediaType: "model/gltf-binary",
        expectedVersion: 2,
      });

      expect(() =>
        journal.recordFailed(claim.job.jobId, {
          errorMessage: "cannot downgrade completed",
          confirmedNotExecuted: false,
          expectedVersion: 3,
        }),
      ).toThrow(MediaJobConflictError);

      expect(() =>
        journal.recordUnknownOutcome(claim.job.jobId, {
          errorMessage: "cannot downgrade completed",
          expectedVersion: 3,
        }),
      ).toThrow(MediaJobConflictError);
    } finally {
      journal.close();
    }
  });

  it("never persists API keys, Bearer tokens, or signed download URLs in SQLite", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "scrub.sqlite");
    const journal = new MediaJobJournal(dbPath);
    try {
      const claim = journal.claimSubmission({
        projectId: "proj-sec",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "sec-key",
        requestFingerprint: FP_A,
      });

      const failed = journal.recordUnknownOutcome(claim.job.jobId, {
        providerJobId: "task-sec-1",
        errorMessage:
          "Failed with Authorization: Bearer topsecret_bearer_token_999 key tsk_secret_tripo_123456 and msy_secret_meshy_654321 at https://cdn.tripo.example/out.glb?X-Amz-Signature=deadbeef9876&Expires=1899999999",
      });
      expect(failed.errorMessage).not.toContain("topsecret_bearer_token_999");
      expect(failed.errorMessage).not.toContain("tsk_secret_tripo_123456");
      expect(failed.errorMessage).not.toContain("msy_secret_meshy_654321");
      expect(failed.errorMessage).not.toContain("deadbeef9876");

      // Reject HTTP URL as localPath
      expect(() =>
        journal.recordCompleted(claim.job.jobId, {
          localPath: "https://cdn.tripo.example/out.glb?X-Amz-Signature=deadbeef",
          contentHash: HASH_GLB,
          mediaType: "model/gltf-binary",
        }),
      ).toThrow(/localPath/i);

      const completed = journal.recordCompleted(claim.job.jobId, {
        localPath: "assets/models/crate.glb",
        contentHash: HASH_GLB,
        mediaType: "model/gltf-binary",
        resultJson: JSON.stringify({
          triangles: 1200,
          apiKey: "sk-proj-supersecretkey1234567890",
          downloadUrl: "https://cdn.meshy.example/m.glb?X-Amz-Signature=cafebabe111",
          note: "Bearer leak_token_abc https://s3.example/x.glb?Signature=secret_sig&Expires=123",
        }),
      });
      expect(completed.resultJson).toContain("1200");
      expect(completed.resultJson).not.toContain("sk-proj-supersecretkey");
      expect(completed.resultJson).not.toContain("cafebabe111");
      expect(completed.resultJson).not.toContain("leak_token_abc");
      expect(completed.resultJson).not.toContain("secret_sig");
      expect(completed.resultJson).not.toContain("downloadUrl");
    } finally {
      journal.close();
    }

    // Verify directly at raw SQLite row level
    const rawDb = new DatabaseSync(dbPath);
    try {
      const rows = rawDb.prepare("SELECT * FROM media_jobs").all();
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain("topsecret_bearer_token_999");
      expect(serialized).not.toContain("tsk_secret_tripo_123456");
      expect(serialized).not.toContain("msy_secret_meshy_654321");
      expect(serialized).not.toContain("deadbeef9876");
      expect(serialized).not.toContain("cafebabe111");
      expect(serialized).not.toContain("secret_sig");
    } finally {
      rawDb.close();
    }
  });

  it("supports getJob, getJobByKey, and filtered listJobs queries", () => {
    const journal = new MediaJobJournal(":memory:");
    try {
      const a = journal.claimSubmission({
        projectId: "p1",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "k1",
        requestFingerprint: FP_A,
      }).job;
      const b = journal.claimSubmission({
        projectId: "p1",
        kind: "sfx",
        providerId: "elevenlabs",
        model: "eleven_text_to_sound_v3",
        idempotencyKey: "k2",
        requestFingerprint: FP_B,
      }).job;
      journal.recordCompleted(b.jobId, {
        contentHash: HASH_GLB,
        mediaType: "audio/mpeg",
      });

      expect(journal.getJob(a.jobId)?.idempotencyKey).toBe("k1");
      expect(
        journal.getJobByKey({ projectId: "p1", kind: "model3d", idempotencyKey: "k1" })?.jobId,
      ).toBe(a.jobId);
      expect(journal.listJobs({ projectId: "p1" })).toHaveLength(2);
      expect(journal.listJobs({ projectId: "p1", kind: "model3d" })).toHaveLength(1);
      expect(journal.listJobs({ status: "completed" })).toHaveLength(1);
      expect(journal.listJobs({ providerId: "tripo", limit: 1 })).toHaveLength(1);
    } finally {
      journal.close();
    }
  });

  it("supports queued crash boundary (safe reclaim after dead PID), collectionOptions, and checkpoint persistence", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "queued-boundary.sqlite");
    const alivePids = new Set<number>([process.pid, 55111]);
    const journal = new MediaJobJournal(dbPath, { isPidAlive: (pid) => alivePids.has(pid) });
    try {
      const enqueued = journal.enqueueSubmission({
        projectId: "proj-q",
        kind: "image",
        providerId: "openai",
        model: "gpt-image-1",
        idempotencyKey: "op-queued-1",
        requestFingerprint: FP_A,
        ownerPid: 55111,
        collectionOptions: {
          outputPath: "assets/hero.png",
          transparentBackground: true,
          appliedArtDirection: true,
          expectedOutputBaseHash: null,
        },
      });
      expect(enqueued.action).toBe("submit");
      expect(enqueued.job.status).toBe("queued");
      expect(enqueued.job.collectionOptions).toEqual({
        outputPath: "assets/hero.png",
        transparentBackground: true,
        appliedArtDirection: true,
        expectedOutputBaseHash: null,
      });

      // Live owner sees in_progress
      const concurrent = journal.claimSubmission({
        projectId: "proj-q",
        kind: "image",
        providerId: "openai",
        model: "gpt-image-1",
        idempotencyKey: "op-queued-1",
        requestFingerprint: FP_A,
        ownerPid: process.pid,
        initialStatus: "queued",
      });
      expect(concurrent.action).toBe("in_progress");

      // Dead owner on queued job safely reclaims as submit (no remote request was ever dispatched!)
      alivePids.delete(55111);
      expect(journal.resumeJob(enqueued.job.jobId)).toMatchObject({
        action: "failed_terminal", job: { status: "failed", confirmedNotExecuted: true },
      });
      const reclaimed = journal.claimSubmission({
        projectId: "proj-q",
        kind: "image",
        providerId: "openai",
        model: "gpt-image-1",
        idempotencyKey: "op-queued-1",
        requestFingerprint: FP_A,
        ownerPid: process.pid,
        initialStatus: "queued",
        collectionOptions: { outputPath: "assets/different.png", expectedOutputBaseHash: FP_B },
      });
      expect(reclaimed.action).toBe("submit");
      expect(reclaimed.job.status).toBe("queued");
      expect(reclaimed.job.ownerPid).toBe(process.pid);
      expect(reclaimed.job.collectionOptions).toEqual(enqueued.job.collectionOptions);
      expect(() => journal.recordRemoteSubmitted(reclaimed.job.jobId, {
        providerJobId: "task-id", expectedVersion: reclaimed.job.version,
      })).toThrow(MediaJobConflictError);

      // Atomic queued -> claimed transition
      const claimed = journal.transitionQueuedToClaimed(reclaimed.job.jobId, {
        expectedVersion: reclaimed.job.version,
      });
      expect(claimed.claimed).toBe(true);
      expect(claimed.job.status).toBe("claimed");

      const secondTransition = journal.transitionQueuedToClaimed(reclaimed.job.jobId, {
        expectedVersion: claimed.job.version,
      });
      expect(secondTransition.claimed).toBe(false);

      // Checkpoint persistence (e.g. Voxa export handle)
      const checkpointed = journal.recordCheckpoint(claimed.job.jobId, {
        checkpoint: { voxaExportId: "exp_abc123", voxaExportPolycount: 10000, voxaExportTextureSize: 1024 },
        expectedVersion: claimed.job.version,
      });
      expect(checkpointed.checkpoint).toEqual({
        voxaExportId: "exp_abc123",
        voxaExportPolycount: 10000,
        voxaExportTextureSize: 1024,
      });
      expect(() => journal.recordCheckpoint(claimed.job.jobId, {
        checkpoint: { voxaExportId: "https://example.test/signed?token=private" }, expectedVersion: checkpointed.version,
      })).toThrow();
      expect(journal.getJob(claimed.job.jobId)?.version).toBe(checkpointed.version);
    } finally {
      journal.close();
    }

    // Reopen from disk and confirm collectionOptions + checkpoint survived
    const reopened = new MediaJobJournal(dbPath);
    try {
      const loaded = reopened.getJobByOperationId("proj-q", "image", "op-queued-1");
      expect(loaded?.collectionOptions?.appliedArtDirection).toBe(true);
      expect(loaded?.checkpoint?.voxaExportId).toBe("exp_abc123");
    } finally {
      reopened.close();
    }
  });

  it("Round 3 Lane C: persists assetProfile collectionOptions across kill/reopen, keeps resumeJob strictly observe/poll without re-submitting, and isolates identical operationIds across projects", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "resume-restart.sqlite");
    const alivePids = new Set<number>([process.pid, 77001, 77002]);
    let jobSubmittedId!: string;
    let jobClaimedId!: string;
    let jobCompletedId!: string;

    const first = new MediaJobJournal(dbPath, { isPidAlive: (pid) => alivePids.has(pid) });
    try {
      // 1. Submitted job with provider receipt & persisted assetProfile="static"
      const sub = first.claimSubmission({
        projectId: "proj-alpha",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "op-shared-id",
        requestFingerprint: FP_A,
        ownerPid: 77001,
        collectionOptions: {
          assetProfile: "static",
          outputPath: "assets/models/crate.glb",
          expectedOutputBaseHash: null,
        },
      });
      first.recordRemoteSubmitted(sub.job.jobId, { providerJobId: "tripo-receipt-1", expectedVersion: sub.job.version });
      jobSubmittedId = sub.job.jobId;

      // 2. Same operationId in a DIFFERENT project -> completely isolated row!
      const beta = first.claimSubmission({
        projectId: "proj-beta",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "op-shared-id",
        requestFingerprint: FP_B,
        ownerPid: process.pid,
        collectionOptions: { assetProfile: "animated-humanoid" },
      });
      first.recordCompleted(beta.job.jobId, {
        contentHash: HASH_GLB,
        mediaType: "model/gltf-binary",
        localPath: "media-cache/beta.glb",
        expectedVersion: beta.job.version,
      });
      jobCompletedId = beta.job.jobId;

      // 3. Claimed job whose owner dies before recording provider receipt -> unknown_outcome
      const claimed = first.claimSubmission({
        projectId: "proj-alpha",
        kind: "model3d",
        providerId: "tripo",
        model: "v3.0-20250812",
        idempotencyKey: "op-crashed-before-receipt",
        requestFingerprint: FP_A,
        ownerPid: 77002,
        collectionOptions: { assetProfile: "articulated-vehicle" },
      });
      jobClaimedId = claimed.job.jobId;
    } finally {
      first.close();
    }

    // Simulate kill & reopen (dead PIDs 77001, 77002)
    alivePids.delete(77001);
    alivePids.delete(77002);
    const reopened = new MediaJobJournal(dbPath, { isPidAlive: (pid) => alivePids.has(pid) });
    try {
      // Cross-project lookup by operationId returns each project's own row and never leaks
      const alphaLookup = reopened.getJobByOperationId("proj-alpha", "model3d", "op-shared-id");
      const betaLookup = reopened.getJobByOperationId("proj-beta", "model3d", "op-shared-id");
      expect(alphaLookup?.jobId).toBe(jobSubmittedId);
      expect(alphaLookup?.collectionOptions?.assetProfile).toBe("static");
      expect(betaLookup?.jobId).toBe(jobCompletedId);
      expect(betaLookup?.collectionOptions?.assetProfile).toBe("animated-humanoid");
      expect(reopened.getJobByOperationId("proj-gamma", "model3d", "op-shared-id")).toBeNull();

      // Submitted receipt resumes strictly as poll_remote (never submit!)
      expect(reopened.resumeJob(jobSubmittedId)).toMatchObject({
        action: "poll_remote",
        job: {
          jobId: jobSubmittedId,
          providerJobId: "tripo-receipt-1",
          collectionOptions: { assetProfile: "static", outputPath: "assets/models/crate.glb" },
        },
      });

      // Completed row resumes strictly as reuse_completed
      expect(reopened.resumeJob(jobCompletedId)).toMatchObject({
        action: "reuse_completed",
        job: { jobId: jobCompletedId, contentHash: HASH_GLB },
      });

      // Crashed before receipt transitions to unknown_outcome & failed_terminal (never auto-resubmits!)
      expect(reopened.resumeJob(jobClaimedId)).toMatchObject({
        action: "failed_terminal",
        job: { jobId: jobClaimedId, status: "unknown_outcome", confirmedNotExecuted: false },
      });
    } finally {
      reopened.close();
    }
  });
});
