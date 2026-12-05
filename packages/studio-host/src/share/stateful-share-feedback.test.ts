import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ReplayBookmarkSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  createRuntimeSession,
  type RuntimeGameDocument,
} from "@pressmake/three-runtime/runtime-session";
import {
  createDriftFeedbackCapability,
  createDrivingPhysicsCapability,
  createFollowCamera3CCapability,
} from "@pressmake/three-runtime/capabilities/action-driving";
import {
  StatefulShareFeedbackService,
  createFixedVersionSharePayload,
  toQualificationDeviceBudgetEvidence,
} from "./stateful-share-feedback.js";
import {
  VerificationScheduler,
  buildFourLayerQualificationReport,
  type SharedVerificationSuite,
} from "../verification/index.js";

const ARTIFACT_DIGEST = sha256Hex("sealed-driving-artifact-v5");
const CODE_HASH = sha256Hex("driving-code-v5");

function makeDrivingSessionAndSuite() {
  const driving = createDrivingPhysicsCapability({ checkpointCount: 4 });
  const followCam = createFollowCamera3CCapability({ drivingModuleId: driving.module.contract.id });
  const feedback = createDriftFeedbackCapability({ drivingModuleId: driving.module.contract.id });

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "proj-share-driving",
    seed: 77,
    artRecipeId: "kinetic-arcade-coastal",
    cameraEntityId: "main-camera",
    entities: [
      {
        entityId: "main-camera",
        sceneId: "coastal-turn-2",
        label: "追尾主镜头",
        kind: "camera",
        tuningKeys: ["chaseDistance", "baseFov"],
        editableProps: [
          { key: "chaseDistance", label: "镜头距离", group: "camera", type: "number", min: 3, max: 14, step: 0.2, defaultValue: 5.8, applyPolicy: "live" },
          { key: "baseFov", label: "基础视野角", group: "camera", type: "number", min: 38, max: 85, step: 1, defaultValue: 60, applyPolicy: "live" },
        ],
        props: { chaseDistance: 5.8, baseFov: 60 },
      },
    ],
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [driving.module, followCam.module, feedback]);

  // Advance 12 ticks into turn 2 so the player bookmark captures mid-play state
  for (let i = 0; i < 12; i += 1) {
    session.step([
      { tick: i + 1, actionId: "throttle", value: 1, sourceDevice: "touch" },
      ...(i >= 6 ? [{ tick: i + 1, actionId: "steer", value: 0.6, sourceDevice: "touch" as const }] : []),
    ]);
  }
  const bookmark = session.createBookmark("core_action", "Turn 2 arch clip");

  const suite: SharedVerificationSuite = {
    schemaVersion: 1,
    suiteId: "share-feedback-driving-suite",
    suiteVersion: "1.0.0",
    projectId: doc.projectId,
    milestones: [
      {
        milestone: "first_impression",
        label: "Camera distance clears arch",
        applicable: true,
        sceneId: "coastal-turn-2",
        entityIds: ["main-camera"],
        requirementIds: ["req-cam-clear"],
        actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "cam-clearance",
            milestone: "first_impression",
            label: "Chase distance pulled back >= 7.0m",
            requirementId: "req-cam-clear",
            metricPath: "paramValues.chaseDistance",
            operator: "gte",
            expected: 7.0,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Driving stays responsive after camera fix",
        applicable: true,
        sceneId: "coastal-turn-2",
        entityIds: ["main-camera"],
        requirementIds: ["req-drive-responsive"],
        actionTrace: {
          schemaVersion: 1,
          seed: 77,
          fixedDt: 1 / 60,
          totalTicks: 10,
          events: Array.from({ length: 10 }, (_, i) => ({
            tick: bookmark.tick + i + 1,
            actionId: "throttle",
            value: 1,
            sourceDevice: "replay" as const,
          })),
        },
        assertions: [
          {
            assertionId: "cam-fov-wide",
            milestone: "core_action",
            label: "FOV widened >= 66 deg",
            requirementId: "req-drive-responsive",
            metricPath: "paramValues.baseFov",
            operator: "gte",
            expected: 66,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Post-fix run advances smoothly without hard errors",
        applicable: true,
        sceneId: "coastal-turn-2",
        entityIds: ["main-camera"],
        requirementIds: ["req-drive-responsive"],
        actionTrace: {
          schemaVersion: 1,
          seed: 77,
          fixedDt: 1 / 60,
          totalTicks: 8,
          events: Array.from({ length: 8 }, (_, i) => ({
            tick: bookmark.tick + i + 1,
            actionId: "throttle",
            value: 1,
            sourceDevice: "replay" as const,
          })),
        },
        assertions: [
          {
            assertionId: "tick-advances",
            milestone: "success",
            label: "Simulation tick advances cleanly",
            requirementId: "req-drive-responsive",
            metricPath: "tick",
            operator: "gt",
            expected: 12,
            severity: "requirement",
          },
        ],
      },
    ],
  };

  return { session, doc, bookmark, suite };
}

describe("Stateful Share Feedback Closed Loop (Phase 3)", () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tmpDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes zero-config lan_qr from credentialed public_static and refuses fake zero-config public cloud hosting", () => {
    const lanPayload = createFixedVersionSharePayload({
      channel: "lan_qr",
      projectId: "proj-1",
      projectTitle: "山谷漂移",
      shareCheckpointId: "chk-v5-abcd",
      documentRevision: 5,
      artifactDigest: ARTIFACT_DIGEST,
      lanUrl: "http://192.168.1.42:41234/s/abc/",
      targetDeviceProfile: "ios_safari_min",
      includeQrSvg: true,
    });

    expect(lanPayload.channel).toBe("lan_qr");
    expect(lanPayload.requiresCredentials).toBe(false);
    expect(lanPayload.isPubliclyReachable).toBe(false);
    expect(lanPayload.hostingProvider).toBe("lan-preview");
    expect(lanPayload.shareUrl).toContain("pm_share_chk=chk-v5-abcd");
    expect(lanPayload.qrSvg).toContain("<svg");

    // Must refuse public_static without configured hosting credentials!
    expect(() =>
      createFixedVersionSharePayload({
        channel: "public_static",
        projectId: "proj-1",
        projectTitle: "山谷漂移",
        shareCheckpointId: "chk-v5-abcd",
        documentRevision: 5,
        artifactDigest: ARTIFACT_DIGEST,
        credentialsConfigured: false,
        deploymentReceipt: null,
      }),
    ).toThrow(/requires explicit hosting provider credentials/);

    // Must refuse public_static with mismatched artifact digest!
    expect(() =>
      createFixedVersionSharePayload({
        channel: "public_static",
        projectId: "proj-1",
        projectTitle: "山谷漂移",
        shareCheckpointId: "chk-v5-abcd",
        documentRevision: 5,
        artifactDigest: ARTIFACT_DIGEST,
        credentialsConfigured: true,
        deploymentReceipt: {
          provider: "cloudflare-pages",
          liveUrl: "https://drift.pages.dev/",
          deploymentId: "dep-99",
          publishedAt: "2026-12-06T00:00:00.000Z",
          verifiedLive: true,
          artifactDigest: sha256Hex("wrong-artifact"),
        },
      }),
    ).toThrow(/does not match checkpoint artifactDigest/);

    // Succeeds honestly when explicit credentials AND verified receipt match!
    const publicPayload = createFixedVersionSharePayload({
      channel: "public_static",
      projectId: "proj-1",
      projectTitle: "山谷漂移",
      shareCheckpointId: "chk-v5-abcd",
      documentRevision: 5,
      artifactDigest: ARTIFACT_DIGEST,
      credentialsConfigured: true,
      deploymentReceipt: {
        provider: "cloudflare-pages",
        liveUrl: "https://drift.pages.dev/",
        deploymentId: "dep-99",
        publishedAt: "2026-12-06T00:00:00.000Z",
        verifiedLive: true,
        artifactDigest: ARTIFACT_DIGEST,
      },
      includeQrSvg: false,
    });
    expect(publicPayload.requiresCredentials).toBe(true);
    expect(publicPayload.isPubliclyReachable).toBe(true);
    expect(publicPayload.hostingProvider).toBe("cloudflare-pages");
    expect(publicPayload.deploymentId).toBe("dep-99");
  });

  it("executes the full QR fixed-version -> real-device stateful feedback -> context restore -> targeted EditCommand -> Scheduler reverification loop", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-share-feedback-"));
    tmpDirs.push(workspaceDir);

    const { session, bookmark, suite } = makeDrivingSessionAndSuite();
    const service = new StatefulShareFeedbackService({ workspaceDir });
    const scheduler = new VerificationScheduler();

    // 1. Register fixed checkpoint LAN QR share payload
    const sharePayload = await service.registerSharePayload(
      createFixedVersionSharePayload({
        channel: "lan_qr",
        projectId: "proj-share-driving",
        projectTitle: "汽水谷漂移",
        shareCheckpointId: "chk-v5-turn2",
        documentRevision: session.getDocumentRevision(),
        artifactDigest: ARTIFACT_DIGEST,
        lanUrl: "http://192.168.1.99:41234/s/turn2/",
        targetDeviceProfile: "ios_safari_min",
        includeQrSvg: false,
      }),
    );

    await service.registerShareBookmark(sharePayload.shareId, "coastal-turn-2", bookmark.bookmarkId, session);

    // Reject feedback bound to wrong checkpoint!
    await expect(
      service.submitFeedback({
        schemaVersion: 1,
        feedbackId: "fb-wrong-chk",
        shareId: sharePayload.shareId,
        shareCheckpointId: "chk-different",
        artifactDigest: ARTIFACT_DIGEST,
        sceneId: "coastal-turn-2",
        replayBookmark: bookmark as any,
        deviceProfile: "ios_safari_min",
        category: "camera_blocked",
        note: "Wrong checkpoint",
        submittedAt: "2026-12-06T00:10:00.000Z",
      }),
    ).rejects.toThrow(/does not match registered share checkpoint/);

    // 2. Real player scans QR on iOS Safari and submits stateful feedback + real-device telemetry
    const stored = await service.submitFeedback({
      schemaVersion: 1,
      feedbackId: "fb-ios-cam-1",
      shareId: sharePayload.shareId,
      shareCheckpointId: "chk-v5-turn2",
      artifactDigest: ARTIFACT_DIGEST,
      sceneId: "coastal-turn-2",
      entityId: "main-camera",
      replayBookmark: bookmark as any,
      deviceProfile: "ios_safari_min",
      category: "camera_blocked",
      note: "Arch pillar blocks view right as I enter turn 2 drift on iPhone!",
      telemetrySample: {
        schemaVersion: 1,
        profileId: "ios_safari_min",
        captureEnvironment: {
          kind: "real_target_device",
          deviceModel: "iPhone 12",
          osName: "iOS",
          osVersion: "18.2",
          browserName: "Safari",
          browserVersion: "18.2",
          viewportWidth: 390,
          viewportHeight: 844,
          isTouchCapable: true,
          gpuRenderer: "Apple GPU",
          renderMode: "hardware",
        },
        rafCadence: {
          metricKind: "raf_callback_cadence",
          isGpuFps: false,
          isEndToEndInputLatency: false,
          intervals: 1200,
          measuredMs: 20_000,
          medianMs: 16.67,
          p95Ms: 20.4,
          worstMs: 42.1,
          over50msCount: 2,
          frameOver50msRatio: Number((2 / 1200).toFixed(6)),
        },
        sustainedMemory: {
          durationMinutes: 10.5,
          heapSnapshotsMb: [
            { minute: 0, usedHeapMb: 48 },
            { minute: 3, usedHeapMb: 49.5 },
            { minute: 6, usedHeapMb: 49.0 },
            { minute: 10, usedHeapMb: 49.8 },
          ],
          monotonicGrowthDetected: false,
        },
        lifecycle: {
          inputActionsTested: 20,
          initialLoadSucceeded: true,
          inputBlockedCount: 0,
          audioUnlockSucceeded: true,
          audioBlockedCount: 0,
          pauseResumeCyclesTested: 2,
          pauseResumeBlockedCount: 0,
        },
        capturedAt: "2026-12-06T00:10:00.000Z",
      },
      submittedBy: "friend-alex",
      submittedAt: "2026-12-06T00:10:30.000Z",
    });

    expect(stored.status).toBe("open");
    expect(stored.telemetryEvaluation?.verdict).toBe("passed");

    // Verify persistence across reload!
    const reloadedService = new StatefulShareFeedbackService({ workspaceDir });
    await reloadedService.loadFromDisk();
    expect(reloadedService.getFeedback("fb-ios-cam-1")?.feedback.note).toContain("Arch pillar blocks view");

    // Advance session away from the feedback bookmark so we prove import restores exact bookmark state!
    for (let i = 0; i < 20; i += 1) {
      session.step();
    }
    expect(session.snapshot().tick).toBe(32);

    // 3. Creator imports feedback & executes a targeted EditCommand round + reverification!
    const roundResult = await reloadedService.applyFeedbackEditRound({
      feedbackId: "fb-ios-cam-1",
      expectedShareCheckpointId: "chk-v5-turn2",
      session,
      editCommands: [
        {
          operationId: "fix-cam-turn2-1",
          target: { kind: "camera", entityId: "main-camera" },
          patch: { chaseDistance: 7.4, baseFov: 68 },
          applyPolicy: "live",
          source: "inspector",
          label: "Pull chase camera back to clear turn 2 arch",
        },
      ],
      verificationSuite: suite,
      verificationScheduler: scheduler,
      codeHash: CODE_HASH,
    });

    // Context was restored to exact bookmark tick=12 before editing!
    expect(roundResult.importedContext.restoredTick).toBe(12);
    expect(roundResult.importedContext.focusedSceneId).toBe("coastal-turn-2");
    expect(roundResult.importedContext.focusedEntityId).toBe("main-camera");
    expect(roundResult.importedContext.candidateEditableTargets.some((t) => t.key === "chaseDistance")).toBe(true);

    // Edit applied live & reverified through fast controlled simulation replay!
    expect(session.getParam("chaseDistance")).toBe(7.4);
    expect(session.getParam("baseFov")).toBe(68);
    expect(session.getTick()).toBe(32);
    expect(roundResult.verification.plan.routingMode).toBe("fast_controlled_replay");
    expect(roundResult.verification.passed).toBe(true);
    expect(roundResult.status).toBe("resolved");
    expect(roundResult.receipt.appliedOperationIds).toEqual(["fix-cam-turn2-1"]);
    expect(roundResult.receipt.reverifiedMilestones).toContain("first_impression");
    expect(roundResult.receipt.reverifiedMilestones).toContain("core_action");
    expect(roundResult.receipt.reverifiedMilestones).toContain("success");
    expect(reloadedService.getFeedback("fb-ios-cam-1")?.status).toBe("resolved");

    // 4. Real-device telemetry attached to feedback integrates directly into Four-Layer Qualification!
    const iosDeviceEvidence = toQualificationDeviceBudgetEvidence(stored.feedback.telemetrySample!);
    const qualification = buildFourLayerQualificationReport({
      projectId: "proj-share-driving",
      checkpointId: "chk-v5-turn2",
      contentIdentity: roundResult.verification.simulationEvidence!.keyInput,
      engineering: {
        buildSucceeded: true,
        assetIntegrityOk: true,
        offlineCompliant: true,
        evidenceRecords: roundResult.verification.allEvidence,
      },
      explicitRequirements: {
        requirements: [{ requirementId: "req-cam-clear", text: "Camera clears turn 2 arch", mustPreserve: true }],
        evidenceRecords: roundResult.verification.allEvidence,
        applicableMilestones: ["first_impression", "core_action", "success"],
      },
      targetDeviceBudget: {
        requiredProfiles: ["ios_safari_min"],
        measurements: [iosDeviceEvidence],
      },
    });
    expect(qualification.layers.target_device_budget.status).toBe("unverified_on_target_device");
    expect(qualification.layers.target_device_budget.perDevice[0]?.profileId).toBe("ios_safari_min");
    // Still not eligible for High-Quality badge because browser integration & blind human preference are unverified!
    expect(qualification.highQualityBadge.eligible).toBe(false);
  });

  it("marks feedback as needs_followup instead of resolved when targeted edit still fails reverification", async () => {
    const { session, bookmark, suite } = makeDrivingSessionAndSuite();
    const service = new StatefulShareFeedbackService();
    const scheduler = new VerificationScheduler();

    const share = await service.registerSharePayload(
      createFixedVersionSharePayload({
        channel: "lan_qr",
        projectId: "proj-share-driving",
        projectTitle: "汽水谷漂移",
        shareCheckpointId: "chk-v5-turn2",
        documentRevision: session.getDocumentRevision(),
        artifactDigest: ARTIFACT_DIGEST,
        lanUrl: "http://192.168.1.99:41234/s/turn2/",
        includeQrSvg: false,
      }),
    );

    await service.registerShareBookmark(share.shareId, "coastal-turn-2", bookmark.bookmarkId, session);

    await service.submitFeedback({
      schemaVersion: 1,
      feedbackId: "fb-cam-insufficient",
      shareId: share.shareId,
      shareCheckpointId: "chk-v5-turn2",
      artifactDigest: ARTIFACT_DIGEST,
      sceneId: "coastal-turn-2",
      entityId: "main-camera",
      replayBookmark: bookmark as any,
      deviceProfile: "android_chrome_min",
      category: "camera_blocked",
      note: "Still clipped!",
      submittedAt: "2026-12-06T00:12:00.000Z",
    });

    // Only pull camera to 6.2 (< 7.0 required by milestone assertion!)
    const result = await service.applyFeedbackEditRound({
      feedbackId: "fb-cam-insufficient",
      expectedShareCheckpointId: "chk-v5-turn2",
      session,
      editCommands: [
        {
          operationId: "fix-cam-too-small",
          target: { kind: "camera", entityId: "main-camera" },
          patch: { chaseDistance: 6.2 },
          applyPolicy: "live",
          source: "slider",
        },
      ],
      verificationSuite: suite,
      verificationScheduler: scheduler,
      codeHash: CODE_HASH,
    });

    expect(result.verification.passed).toBe(false);
    expect(result.status).toBe("needs_followup");
    expect(service.getFeedback("fb-cam-insufficient")?.status).toBe("needs_followup");
  });

  it("isolates the shared bookmark and rejects stale, cross-project or modified feedback and partially invalid edit rounds", async () => {
    const { session, doc, bookmark, suite } = makeDrivingSessionAndSuite();
    const service = new StatefulShareFeedbackService();
    const share = await service.registerSharePayload(createFixedVersionSharePayload({
      channel: "lan_qr", projectId: doc.projectId, projectTitle: "Driving", shareCheckpointId: "fixed",
      documentRevision: session.getDocumentRevision(), artifactDigest: ARTIFACT_DIGEST, lanUrl: "http://192.168.1.99:41234/s/turn2/",
    }));
    await service.registerShareBookmark(share.shareId, "coastal-turn-2", bookmark.bookmarkId, session);
    const raw = {
      schemaVersion: 1 as const, feedbackId: "feedback", shareId: share.shareId, shareCheckpointId: share.shareCheckpointId,
      artifactDigest: share.artifactDigest, replayBookmark: ReplayBookmarkSchema.parse(bookmark),
      sceneId: "coastal-turn-2", entityId: "main-camera", deviceProfile: "ios_safari_min" as const,
      category: "camera_blocked" as const, note: "Camera clipped", submittedAt: "2026-12-06T00:00:00.000Z",
    };
    await expect(service.submitFeedback({ ...raw, sceneId: "foreign-scene" })).rejects.toThrow(/trusted fixed-share capture/);
    await expect(service.submitFeedback({ ...raw, entityId: "constructor" })).rejects.toThrow(/entity is not declared/);
    await expect(service.submitFeedback({ ...raw, replayBookmark: { ...raw.replayBookmark, paramValues: { undeclared: 10 } } })).rejects.toThrow(/trusted fixed-share capture/);
    await expect(service.submitFeedback({ ...raw, replayBookmark: { ...raw.replayBookmark, tick: 25 } })).rejects.toThrow(/trusted fixed-share capture/);
    await Promise.all([service.submitFeedback(raw), service.submitFeedback(raw)]);
    await expect(service.submitFeedback({ ...raw, note: "replace existing feedback" })).rejects.toThrow(/Conflicting feedback ID/);

    session.step();
    const before = session.snapshot();
    await expect(service.importFeedbackToSession(raw.feedbackId, session, "old-checkpoint")).rejects.toThrow(/fixed share checkpoint revision/);
    const other = createRuntimeSession();
    other.load({ schemaVersion: 1, projectId: "different-project" }, []);
    const otherBefore = other.snapshot();
    await expect(service.importFeedbackToSession(raw.feedbackId, other, share.shareCheckpointId)).rejects.toThrow(/active project/);
    expect(other.snapshot()).toEqual(otherBefore);

    const options = {
      feedbackId: raw.feedbackId, session, expectedShareCheckpointId: share.shareCheckpointId, verificationSuite: suite,
      verificationScheduler: new VerificationScheduler(), codeHash: CODE_HASH,
      editCommands: [
        { operationId: "valid", target: { kind: "camera" as const, entityId: "main-camera" }, patch: { chaseDistance: 7.4 }, applyPolicy: "live" as const, source: "inspector" as const },
        { operationId: "bad", target: { kind: "camera" as const, entityId: "main-camera" }, patch: { undeclared: 10 }, applyPolicy: "live" as const, source: "inspector" as const },
      ],
    };
    await expect(service.applyFeedbackEditRound(options)).rejects.toThrow(/undeclared/i);
    expect(session.snapshot()).toEqual(before);
    expect(service.getFeedback(raw.feedbackId)?.status).toBe("open");
    expect((await service.importFeedbackToSession(raw.feedbackId, session, share.shareCheckpointId)).restoredTick).toBe(bookmark.tick);
    expect(session.snapshot()).toEqual(before);
  });
});
