import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalCasStore, type PlaytestExecutor } from "@pressmake/core";
import { resolveChromiumBinary } from "@pressmake/playtest";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  EditableEntityBindingSchema,
  PlaytestEvidenceSchema,
  type BuiltArtifact,
} from "@pressmake/protocol";
import { StudioHost } from "../host.js";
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
  startLanFeedbackServer,
  type LanFeedbackServerHandle,
} from "./index.js";
import { VerificationScheduler, type SharedVerificationSuite } from "../verification/index.js";
import { CreatorSession } from "../session/creator-session.js";

const tempDirs: string[] = [];
const activeServers: LanFeedbackServerHandle[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createSealedMobileLanGame(store: LocalCasStore): Promise<BuiltArtifact> {
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), "pm-lan-e2e-stage-"));
  tempDirs.push(stagingDir);

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Coastal Drift LAN Playtest</title>
  <style>
    body { margin: 0; background: #0f172a; color: #f8fafc; font-family: sans-serif; }
    canvas { display: block; width: 100%; height: 220px; background: #1e293b; }
    button#throttle { margin: 12px; min-width: 120px; min-height: 48px; font-size: 16px; }
  </style>
</head>
<body>
  <canvas id="game" width="390" height="220"></canvas>
  <button id="throttle" type="button">Drive Forward</button>
  <script>
    (function () {
      const state = {
        scene: "coastal-turn-2",
        focusedEntityId: "main-camera",
        phase: "playing",
        tick: 0,
        speed: 0,
      };
      const btn = document.getElementById("throttle");
      function stepDrive() {
        state.tick += 3;
        state.speed += 12;
      }
      btn.addEventListener("touchstart", (e) => { e.preventDefault(); stepDrive(); }, { passive: false });
      btn.addEventListener("click", () => { stepDrive(); });

      window.__PRESSMAKE__ = {
        isReady: () => true,
        getSnapshot: () => ({
          scene: state.scene,
          focusedEntityId: state.focusedEntityId,
          phase: state.phase,
          tick: state.tick,
          elapsedSec: Number((state.tick / 60).toFixed(4)),
          metrics: { speed: state.speed },
        }),
      };
    })();
  </script>
</body>
</html>
`;
  await writeFile(path.join(stagingDir, "index.html"), html, "utf8");
  await writeFile(path.join(stagingDir, "asset.bin"), "0123456789");
  return store.sealBuiltOutput({
    rawOutDir: stagingDir,
    engineId: "three-3d",
    entry: "index.html",
    servingProfile: "standard-static",
    durationMs: 10,
  });
}

function makeDrivingRuntimeAndSuite() {
  const driving = createDrivingPhysicsCapability({ checkpointCount: 4 });
  const followCam = createFollowCamera3CCapability({ drivingModuleId: driving.module.contract.id });
  const feedback = createDriftFeedbackCapability({ drivingModuleId: driving.module.contract.id });

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "proj-lan-e2e",
    seed: 77,
    artRecipeId: "kinetic-arcade-coastal",
    cameraEntityId: "main-camera",
    entities: [
      {
        entityId: "main-camera",
        sceneId: "coastal-turn-2",
        label: "Follow Camera",
        kind: "camera",
        tuningKeys: ["chaseDistance", "baseFov"],
        editableProps: [
          { key: "chaseDistance", label: "Chase Distance", group: "camera", type: "number", min: 3, max: 14, step: 0.2, defaultValue: 5.8, applyPolicy: "live" },
          { key: "baseFov", label: "Base FOV", group: "camera", type: "number", min: 38, max: 85, step: 1, defaultValue: 60, applyPolicy: "live" },
        ],
        props: { chaseDistance: 5.8, baseFov: 60 },
      },
    ],
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [driving.module, followCam.module, feedback]);
  for (let i = 0; i < 6; i += 1) {
    session.step([{ tick: i + 1, actionId: "throttle", value: 1, sourceDevice: "touch" }]);
  }
  const baseBookmark = session.createBookmark("core_action", "Coastal turn 2 baseline");

  const suite: SharedVerificationSuite = {
    schemaVersion: 1,
    suiteId: "lan-e2e-suite",
    suiteVersion: "1.0.0",
    projectId: doc.projectId,
    milestones: [
      {
        milestone: "first_impression",
        label: "Camera clears arch",
        applicable: true,
        sceneId: "coastal-turn-2",
        entityIds: ["main-camera"],
        requirementIds: ["req-cam-clear"],
        actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "lan-cam-dist",
            milestone: "first_impression",
            label: "Camera chaseDistance raised to >= 7.2",
            requirementId: "req-cam-clear",
            metricPath: "entityProps.main-camera.chaseDistance",
            operator: "gte",
            expected: 7.2,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Throttle drives forward",
        applicable: true,
        sceneId: "coastal-turn-2",
        entityIds: ["main-camera"],
        requirementIds: ["req-drive"],
        actionTrace: {
          schemaVersion: 1,
          seed: 77,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [{ tick: 7, actionId: "throttle", value: 1, sourceDevice: "touch" }],
        },
        assertions: [
          {
            assertionId: "lan-drive-tick",
            milestone: "core_action",
            label: "Tick advances during throttle",
            requirementId: "req-drive",
            metricPath: "tick",
            operator: "gte",
            expected: 10,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Camera FOV widened",
        applicable: true,
        sceneId: "coastal-turn-2",
        entityIds: ["main-camera"],
        requirementIds: ["req-fov"],
        actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "lan-cam-fov",
            milestone: "success",
            label: "Camera FOV widened >= 66",
            requirementId: "req-fov",
            metricPath: "entityProps.main-camera.baseFov",
            operator: "gte",
            expected: 66,
            severity: "requirement",
          },
        ],
      },
    ],
  };

  return { doc, session, baseBookmark, suite };
}

describe("Real HTTP LAN Feedback Server & Mobile Playwright E2E Closed Loop", () => {
  it(
    "plays sealed LAN page in real mobile Chromium viewport, submits live-state feedback via HTTP overlay, persists to inbox, imports into session, fixes & re-verifies, and rejects forged/expired/oversized/cross-project submissions",
    async () => {
      const storeRoot = await mkdtemp(path.join(os.tmpdir(), "pm-lan-e2e-cas-"));
      const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-lan-e2e-ws-"));
      tempDirs.push(storeRoot, workspaceDir);

      const cas = new LocalCasStore(storeRoot);
      await cas.init();
      const artifact = await createSealedMobileLanGame(cas);
      const { doc, session, baseBookmark, suite } = makeDrivingRuntimeAndSuite();
      const creator = await CreatorSession.open({
        workspaceDir, projectId: doc.projectId, projectSessionEpoch: 1, engineId: "three-3d",
        initialEntities: (doc.entities ?? []).map((entity) => EditableEntityBindingSchema.parse(entity)),
      });
      const checkpoint = await creator.createCheckpoint();
      expect(checkpoint.ok).toBe(true);
      const shareCheckpointId = checkpoint.checkpointId!;

      const feedbackService = new StatefulShareFeedbackService({
        workspaceDir,
        projectId: doc.projectId,
      });

      let fakeNow = Date.now();
      const lanServer = await startLanFeedbackServer({
        artifact,
        projectId: doc.projectId,
        projectTitle: "Coastal Drift",
        shareCheckpointId,
        documentRevision: session.getDocumentRevision(),
        trustedSession: session,
        baseBookmarkId: baseBookmark.bookmarkId,
        allowedSceneIds: ["coastal-turn-2"],
        defaultEntityId: "main-camera",
        feedbackService,
        targetDeviceProfile: "ios_safari_min",
        lanHost: "192.168.1.88",
        bindHost: "127.0.0.1",
        ttlMs: 10 * 60 * 1000,
        maxBodyBytes: 64 * 1024,
        now: () => fakeNow,
      });
      activeServers.push(lanServer);

      expect(lanServer.sharePayload.channel).toBe("lan_qr");
      expect(lanServer.sharePayload.isPubliclyReachable).toBe(false);
      expect(lanServer.sharePayload.shareUrl).toContain("192.168.1.88");
      expect(lanServer.sharePayload.qrSvg).toContain("<svg");
      const assetUrl = new URL("asset.bin", lanServer.localUrl);
      const head = await fetch(assetUrl, { method: "HEAD" });
      expect(head.headers.get("content-length")).toBe("10");
      const range = await fetch(assetUrl, { headers: { Range: "bytes=2-4" } });
      expect(range.status).toBe(206);
      expect(range.headers.get("content-range")).toBe("bytes 2-4/10");
      expect(await range.text()).toBe("234");

      // 1. Open real LAN share page in Playwright mobile viewport, play, and submit live-state feedback via overlay UI!
      const resolvedBin = await resolveChromiumBinary();
      const browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
      });
      let capturedFeedbackId = "";
      try {
        const mobileCtx = await browser.newContext({
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 2,
        });
        const page = await mobileCtx.newPage();
        await page.goto(lanServer.localUrl, { waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-pm-feedback-trigger="true"]');

        // Play the game in mobile viewport first so live state advances
        await page.click("#throttle");
        await page.click("#throttle");
        const liveCaptured = await page.evaluate(() => {
          const fb = (window as unknown as { __PRESSMAKE_FEEDBACK__?: { captureState: () => Record<string, unknown> } })
            .__PRESSMAKE_FEEDBACK__;
          return fb?.captureState();
        });
        expect(liveCaptured).toMatchObject({
          projectId: doc.projectId,
          shareCheckpointId,
          sceneId: "coastal-turn-2",
          entityId: "main-camera",
        });
        expect((liveCaptured?.replayBookmark as { tick?: number })?.tick).toBe(6);
        expect(liveCaptured?.replayBookmark).not.toHaveProperty("milestone");
        const uncaptured = await page.evaluate(() => {
          const host = window as unknown as {
            __PRESSMAKE__?: unknown;
            __PRESSMAKE_FEEDBACK__?: { captureState: () => Record<string, unknown> };
          };
          const game = host.__PRESSMAKE__;
          delete host.__PRESSMAKE__;
          try {
            return host.__PRESSMAKE_FEEDBACK__?.captureState();
          } finally {
            host.__PRESSMAKE__ = game;
          }
        });
        expect(uncaptured).not.toHaveProperty("replayBookmark");

        // Open non-blocking mobile feedback overlay and submit via real UI click -> real HTTP POST!
        await page.click('[data-pm-feedback-trigger="true"]');
        await page.selectOption('[data-pm-feedback-category="true"]', "camera_blocked");
        await page.fill('[data-pm-feedback-note="true"]', "Arch clips the camera on turn 2 on phone");
        await page.click('[data-pm-feedback-submit="true"]');

        await page.waitForFunction(() => {
          const root = document.getElementById("pm-lan-feedback-root");
          return Boolean(root && root.getAttribute("data-pm-last-feedback-id"));
        });
        capturedFeedbackId =
          (await page.getAttribute("#pm-lan-feedback-root", "data-pm-last-feedback-id")) ?? "";
        expect(capturedFeedbackId).toBeTruthy();
        await mobileCtx.close();
      } finally {
        await browser.close();
      }

      // 2. Verify atomic persistence to project inbox (reload fresh service from disk!)
      expect(lanServer.receivedFeedbackIds).toContain(capturedFeedbackId);
      const reloadedInbox = new StatefulShareFeedbackService({
        workspaceDir,
        projectId: doc.projectId,
      });
      await reloadedInbox.loadFromDisk();
      const storedFeedback = reloadedInbox.getFeedback(capturedFeedbackId);
      expect(storedFeedback).not.toBeNull();
      expect(storedFeedback?.status).toBe("open");
      expect(storedFeedback?.feedback.sceneId).toBe("coastal-turn-2");
      expect(storedFeedback?.feedback.entityId).toBe("main-camera");
      expect(storedFeedback?.feedback.category).toBe("camera_blocked");
      expect(storedFeedback?.feedback.telemetrySample).toBeUndefined();
      expect(storedFeedback?.feedback.reportedPlayState?.tick).toBe(6);
      expect(storedFeedback?.feedback.replayBookmark.tick).toBe(baseBookmark.tick);

      // 3. Complete the closed loop: import -> targeted EditCommand -> Scheduler re-verification -> resolved!
      const imported = await reloadedInbox.importFeedbackToSession(
        capturedFeedbackId,
        session,
        shareCheckpointId,
      );
      expect(imported.focusedSceneId).toBe("coastal-turn-2");
      expect(imported.focusedEntityId).toBe("main-camera");

      const scheduler = new VerificationScheduler();
      const round = await reloadedInbox.applyFeedbackEditRound({
        feedbackId: capturedFeedbackId,
        expectedShareCheckpointId: shareCheckpointId,
        session,
        creatorSession: creator,
        editCommands: [
          {
            operationId: "op-lan-fix-cam",
            target: { kind: "camera", entityId: "main-camera" },
            patch: { chaseDistance: 7.4, baseFov: 68 },
            applyPolicy: "live",
            source: "inspector",
            label: "Pull camera back and widen FOV per mobile LAN feedback",
          },
        ],
        verificationSuite: suite,
        verificationScheduler: scheduler,
        codeHash: sha256Hex("coastal-code-v1"),
      });
      expect(round.verification.passed).toBe(true);
      expect(round.status).toBe("resolved");
      const props = creator.getSnapshot().documentView.entities.find((entity) => entity.entityId === "main-camera")?.props;
      expect(props).toMatchObject({ chaseDistance: 7.4, baseFov: 68 });
      expect(session.getDocumentRevision()).toBe(checkpoint.documentRevision);
      const stage = session.applyEditCommand({
        operationId: "op-lan-fix-cam", projectSessionEpoch: 1, expectedDocumentRevision: checkpoint.documentRevision,
        target: { kind: "camera", entityId: "main-camera" }, patch: { chaseDistance: 7.4, baseFov: 68 },
        applyPolicy: "live", source: "inspector",
      });
      expect((await creator.ackStageRevision({ ...stage.ack, projectSessionEpoch: 1 })).accepted).toBe(true);
      expect(session.snapshot().entityProps["main-camera"]?.chaseDistance).toBe(7.4);
      expect(session.snapshot().entityProps["main-camera"]?.baseFov).toBe(68);

      // 4. Security & anti-forgery rejections via real HTTP POST requests
      const validBody = {
        schemaVersion: 1,
        projectId: doc.projectId,
        shareId: lanServer.sharePayload.shareId,
        shareCheckpointId,
        artifactDigest: artifact.artifactDigestHex,
        sceneId: "coastal-turn-2",
        entityId: "main-camera",
        deviceProfile: "ios_safari_min",
        category: "feel_issue",
        note: "Valid baseline submission shape",
      };

      // 4a. Forged token rejected (401)
      const tamperedLastHex = lanServer.feedbackToken.endsWith("0") ? "1" : "0";
      const forgedTokenRes = await fetch(lanServer.rootFeedbackEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PressMake-Feedback-Token": `${lanServer.feedbackToken.slice(0, -1)}${tamperedLastHex}`,
        },
        body: JSON.stringify(validBody),
      });
      expect(forgedTokenRes.status).toBe(401);

      // 4b. Cross-project submission rejected (403)
      const crossProjectRes = await fetch(lanServer.rootFeedbackEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PressMake-Feedback-Token": lanServer.feedbackToken,
        },
        body: JSON.stringify({ ...validBody, projectId: "proj-other-attacker" }),
      });
      expect(crossProjectRes.status).toBe(403);

      // 4c. Disallowed sceneId rejected (403)
      const badSceneRes = await fetch(lanServer.rootFeedbackEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PressMake-Feedback-Token": lanServer.feedbackToken,
        },
        body: JSON.stringify({ ...validBody, sceneId: "secret-admin-scene" }),
      });
      expect(badSceneRes.status).toBe(403);

      // 4d. Oversized payload (> 64 KiB) rejected (413)
      const oversizedRes = await fetch(lanServer.rootFeedbackEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PressMake-Feedback-Token": lanServer.feedbackToken,
        },
        body: JSON.stringify({ ...validBody, note: "x".repeat(70 * 1024) }),
      });
      expect(oversizedRes.status).toBe(413);

      // 4e. Wrong artifactDigest rejected (403)
      const badArtifactRes = await fetch(lanServer.rootFeedbackEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PressMake-Feedback-Token": lanServer.feedbackToken,
        },
        body: JSON.stringify({ ...validBody, artifactDigest: sha256Hex("tampered-artifact") }),
      });
      expect(badArtifactRes.status).toBe(403);

      // 4f. Expired checkpoint rejected (403) once clock passes expiresAt
      fakeNow += 15 * 60 * 1000;
      const expiredRes = await fetch(lanServer.rootFeedbackEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PressMake-Feedback-Token": lanServer.feedbackToken,
        },
        body: JSON.stringify(validBody),
      });
      expect(expiredRes.status).toBe(403);
      const expiredJson = (await expiredRes.json()) as { code?: string };
      expect(expiredJson.code).toBe("expired_checkpoint");
      await Promise.all([lanServer.close(), lanServer.close()]);
      await expect(fetch(lanServer.localUrl)).rejects.toThrow();
      creator.close();
    },
    60_000,
  );

  it(
    "wires StudioHost.startLanPreview production entry to startLanFeedbackServer with overlay injection and inbox persistence",
    async () => {
      const projDir = await mkdtemp(path.join(os.tmpdir(), "pm-host-lan-e2e-"));
      tempDirs.push(projDir);

      const passPlaytest: PlaytestExecutor = {
        suiteVersion: "1.0.0",
        async run(params) {
          const frameDir = path.join(params.evidenceOutputDir, "frames");
          await mkdir(frameDir, { recursive: true });
          const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
          await Promise.all(
            params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), Buffer.from("png-placeholder"))),
          );
          return PlaytestEvidenceSchema.parse({
            evidenceId: `ev-${Date.now().toString(36)}`,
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
                screenshotPath: frameFor(vp.id),
              })),
            ),
            contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
            consoleErrors: [],
            waivedConsoleErrors: [],
            pageErrors: [],
            durationMs: 12,
            createdAt: new Date().toISOString(),
          });
        },
      };

      const hasLanIpv4 = Object.values(os.networkInterfaces()).some((entries) =>
        (entries ?? []).some(
          (addr) =>
            addr.family === "IPv4" &&
            !addr.internal &&
            !addr.address.startsWith("127.") &&
            !addr.address.startsWith("169.254."),
        ),
      );
      const netSpy = !hasLanIpv4
        ? vi.spyOn(os, "networkInterfaces").mockReturnValue({
            en0: [
              {
                address: "192.168.50.12",
                netmask: "255.255.255.0",
                family: "IPv4",
                mac: "aa:bb:cc:dd:ee:ff",
                internal: false,
                cidr: "192.168.50.12/24",
              },
            ],
          })
        : null;

      const host = new StudioHost({ playtest: passPlaytest });
      try {
        const created = await host.createProject({
          targetDir: projDir,
          name: "LAN Production Smoke",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId });
        expect(v1?.committed).toBe(true);
        const draft = await host.getCreatorSessionState({ projectId });
        const toggle = draft.documentView.specs.find((spec) => spec.type === "boolean")!;
        expect(toggle).toBeDefined();
        const changed = await host.dispatchEditCommand({ projectId, command: {
          operationId: "lan-production-toggle", projectSessionEpoch: draft.projectSessionEpoch,
          expectedDocumentRevision: draft.documentRevision, target: { kind: "param", key: toggle.key },
          patch: { [toggle.key]: !draft.documentView.values[toggle.key] }, source: "inspector",
        } });
        expect(changed.result.status).toBe("accepted");
        const checkpoint = await host.createCreatorCheckpoint({ projectId, promoteToRevision: true });
        expect(checkpoint.ok, checkpoint.reason).toBe(true);

        const lan = await host.startLanPreview({
          projectId,
          seed: 77,
          sceneId: "cove-main",
        });
        expect(lan.active).toBe(true);
        expect(lan.url).toMatch(new RegExp(`:${lan.port}/s/[a-f0-9]{32}/\\?seed=77&scene=cove-main$`));
        expect(lan.qrSvg).toContain("<svg");

        const fbCtx = host.getActiveLanFeedbackContext();
        expect(fbCtx).not.toBeNull();
        expect(fbCtx!.allowedSceneIds).toContain("cove-main");
        expect(fbCtx!.runtimeSession.getBookmark(fbCtx!.baseBookmarkId)).not.toBeNull();
        const fixed = await host.createFixedVersionSharePayload({ channel: "lan_qr", projectId,
          projectTitle: created.project.name, shareCheckpointId: checkpoint.checkpointId!,
          documentRevision: checkpoint.documentRevision, artifactDigest: fbCtx!.handle.sharePayload.artifactDigest,
          lanUrl: lan.url });
        expect(fixed.shareId).toBe(fbCtx!.handle.sharePayload.shareId);

        // Wrong/missing session token must return 403 (preserving lan-preview security contract)
        expect((await fetch(`http://127.0.0.1:${lan.port}/`)).status).toBe(403);
        expect((await fetch(`http://127.0.0.1:${lan.port}/s/deadbeef/`)).status).toBe(403);

        // Production LAN page injects the non-blocking mobile feedback overlay script
        const token = fbCtx!.handle.sessionToken;
        const pageRes = await fetch(`http://127.0.0.1:${lan.port}/s/${token}/?seed=77&scene=cove-main`);
        expect(pageRes.status).toBe(200);
        const pageHtml = await pageRes.text();
        expect(pageHtml).toContain(`/s/${token}/__pm_lan_feedback.js`);

        const overlayRes = await fetch(`http://127.0.0.1:${lan.port}/s/${token}/__pm_lan_feedback.js`);
        expect(overlayRes.status).toBe(200);
        const overlayJs = await overlayRes.text();
        expect(overlayJs).toContain(fbCtx!.handle.sharePayload.shareCheckpointId);

        // Signed feedback POST lands directly in the project's real StatefulShareFeedbackService inbox
        const submitRes = await fetch(fbCtx!.handle.localFeedbackEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-PressMake-Feedback-Token": fbCtx!.handle.feedbackToken,
          },
          body: JSON.stringify({
            schemaVersion: 1,
            projectId,
            shareId: fbCtx!.handle.sharePayload.shareId,
            shareCheckpointId: fbCtx!.handle.sharePayload.shareCheckpointId,
            artifactDigest: fbCtx!.handle.sharePayload.artifactDigest,
            sceneId: "cove-main",
            deviceProfile: "ios_safari_min",
            category: "feel_issue",
            note: "Steering felt slightly twitchy on mobile LAN test",
          }),
        });
        expect(submitRes.status).toBe(201);
        const submitJson = (await submitRes.json()) as { ok: boolean; feedbackId: string };
        expect(submitJson.ok).toBe(true);
        expect(submitJson.feedbackId).toBeTruthy();

        const inbox = await host.createShareFeedbackService();
        const stored = inbox.getFeedback(submitJson.feedbackId);
        expect(stored).not.toBeNull();
        expect(stored?.feedback.sceneId).toBe("cove-main");
        expect(stored?.feedback.note).toContain("Steering felt slightly twitchy");

        // Fresh disk reload verifies atomic inbox durability + import into trusted RuntimeSession
        const reloaded = new StatefulShareFeedbackService({
          storeDir: path.join(projDir, ".pressmake", "cas", "share-feedback"),
          projectId,
        });
        await reloaded.loadFromDisk();
        expect(reloaded.getFeedback(submitJson.feedbackId)).not.toBeNull();
        const imported = await reloaded.importFeedbackToSession(
          submitJson.feedbackId,
          fbCtx!.runtimeSession,
          fbCtx!.handle.sharePayload.shareCheckpointId,
        );
        expect(imported.focusedSceneId).toBe("cove-main");

        // Security checks remain enforced on the production StudioHost LAN server
        const badScene = await fetch(fbCtx!.handle.localFeedbackEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-PressMake-Feedback-Token": fbCtx!.handle.feedbackToken,
          },
          body: JSON.stringify({
            schemaVersion: 1,
            projectId,
            shareId: fbCtx!.handle.sharePayload.shareId,
            shareCheckpointId: fbCtx!.handle.sharePayload.shareCheckpointId,
            artifactDigest: fbCtx!.handle.sharePayload.artifactDigest,
            sceneId: "unlisted-scene",
            deviceProfile: "ios_safari_min",
            category: "bug",
            note: "Should be rejected",
          }),
        });
        expect(badScene.status).toBe(403);

        const replaced = await host.startLanPreview({ projectId, seed: 77, sceneId: "unlisted-scene" });
        expect(new URL(replaced.url).searchParams.get("scene")).toBe("unlisted-scene");
        expect(host.getActiveLanFeedbackContext()?.allowedSceneIds).not.toContain("unlisted-scene");
        await expect(fetch(`http://127.0.0.1:${lan.port}/s/${token}/`)).rejects.toThrow();
        await host.stopLanPreview();
        expect(host.getActiveLanFeedbackContext()).toBeNull();
        await expect(fetch(`http://127.0.0.1:${lan.port}/s/${token}/`)).rejects.toThrow();
      } finally {
        netSpy?.mockRestore();
        await host.closeProject().catch(() => {});
      }
    },
    60_000,
  );
});
