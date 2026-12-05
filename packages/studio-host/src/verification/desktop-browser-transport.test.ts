import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { StudioHost } from "../host.js";
import {
  CasVerificationEvidenceStore,
  createTransportBrowserVerificationDriver,
  hasVerifiedSharedShipEvidence,
  SHARED_SHIP_ASSERTION_ID,
  VERIFICATION_SUITE_REL_PATH,
  type SharedBrowserVerificationTransport,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer): number => {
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

function makePassingPlaytest(): PlaytestExecutor {
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(
        params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), makeSolidPng(2, 2, [20, 140, 220]))),
      );
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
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
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function makeDeclaredSuiteContract(projectId: string) {
  return {
    schemaVersion: 1,
    requirementVersion: "req-desktop-transport-v1",
    suite: {
      schemaVersion: 1,
      suiteId: "desktop-shared-suite",
      suiteVersion: "1.0.0",
      projectId,
      milestones: [
        {
          milestone: "first_impression",
          label: "First frame ready",
          applicable: true,
          entityIds: [],
          requirementIds: ["REQ-BOOT"],
          actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 10, events: [] },
          assertions: [
            {
              assertionId: "boot_ready",
              milestone: "first_impression",
              label: "Hook ready on desktop & mobile",
              requirementId: "REQ-BOOT",
              metricPath: "metrics.mobileViewportVerified",
              operator: "eq",
              expected: true,
              severity: "hard_defect",
            },
          ],
        },
        {
          milestone: "core_action",
          label: "Core action responds",
          applicable: true,
          entityIds: [],
          requirementIds: ["REQ-ACTION"],
          actionTrace: {
            schemaVersion: 1,
            seed: 42,
            fixedDt: 1 / 60,
            totalTicks: 20,
            events: [{ tick: 5, actionId: "act", value: 1, sourceDevice: "keyboard" }],
          },
          assertions: [
            {
              assertionId: "score_grew",
              milestone: "core_action",
              label: "Score advances after input",
              requirementId: "REQ-ACTION",
              metricPath: "metrics.score",
              operator: "gt",
              expected: 0,
              severity: "requirement",
            },
          ],
        },
        {
          milestone: "intentional_error",
          label: "No error penalty mechanic",
          applicable: false,
          notApplicableReason: "Test fixture has no error penalty state",
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
          assertions: [],
        },
        {
          milestone: "success",
          label: "Success target reached",
          applicable: false,
          notApplicableReason: "Covered by core_action in fixture",
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
          assertions: [],
        },
        {
          milestone: "failure_recovery",
          label: "Failure recovery",
          applicable: false,
          notApplicableReason: "No terminal failure state in fixture",
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
          assertions: [],
        },
        {
          milestone: "restart_continue",
          label: "Restart continue",
          applicable: false,
          notApplicableReason: "Single-run fixture",
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
          assertions: [],
        },
      ],
    },
  };
}

describe("Desktop SharedBrowserVerificationTransport & StudioHost production wiring", () => {
  it("validates driverKind and honesty invariants on createTransportBrowserVerificationDriver", async () => {
    const spoofedTransport: SharedBrowserVerificationTransport = {
      driverKind: "browser_electron",
      driverVersion: "electron-shared-verification@1.0.0",
      async resolveEnvironmentProfile() {
        return {
          driverKind: "browser_electron",
          os: process.platform,
          browserVersion: "electron-35/chromium-134",
          deviceClass: "desktop_viewport_emulation",
          viewport: "desktop_and_mobile",
          renderMode: "unknown",
          gpuRenderer: "electron-osr",
          inputMode: "keyboard_mouse_and_touch",
          isRealTargetDevice: true,
        };
      },
      async runMilestones() {
        return [
          {
            driverKind: "browser_playwright",
            milestone: "first_impression",
            tick: 10,
            elapsedSec: 0.2,
            metrics: { score: 1 },
            events: [],
          },
        ];
      },
    };
    const driver = createTransportBrowserVerificationDriver({
      transport: spoofedTransport,
      artifact: {
        artifactDigestHex: "a".repeat(64),
        artifactDigestLabel: "aaaaaaaaaaaa",
        outDir: "/tmp/nonexistent",
        durationMs: 1,
        warnings: [],
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          totalBytes: 0,
          files: [],
        },
      },
    });
    await expect(driver.resolveEnvironmentProfile!()).rejects.toThrow(/isRealTargetDevice=false/);
    await expect(
      driver.runMilestones({
        suite: makeDeclaredSuiteContract("p1").suite as never,
        milestones: [],
        seed: 42,
      }),
    ).rejects.toThrow(/mismatched driverKind/);
  });

  it("runs StudioHost.runFullShipVerification through injected browser_electron transport and verifies signed CAS evidence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-desktop-transport-ship-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "sunlit-cove");

    let scoreToReturn = 150;
    const resolveEnvSpy = vi.fn(async () => ({
      driverKind: "browser_electron" as const,
      os: process.platform,
      browserVersion: "electron-35.0.0/chromium-134.0.0.0",
      deviceClass: "desktop_viewport_emulation" as const,
      viewport: "desktop_and_mobile" as const,
      renderMode: "unknown" as const,
      gpuRenderer: "electron-osr;fixture",
      inputMode: "keyboard_mouse_and_touch" as const,
      isRealTargetDevice: false,
    }));
    const runMilestonesSpy = vi.fn(async (req: Parameters<SharedBrowserVerificationTransport["runMilestones"]>[0]) =>
      req.milestones
        .filter((m) => m.applicable)
        .map((m) => ({
          driverKind: "browser_electron" as const,
          milestone: m.milestone,
          tick: m.actionTrace.totalTicks,
          elapsedSec: m.actionTrace.totalTicks / 60,
          metrics: {
            mobileViewportVerified: true,
            score: scoreToReturn,
            viewportsVerified: 2,
          },
          events: [],
          mobileObservation: {
            driverKind: "browser_electron" as const,
            milestone: m.milestone,
            tick: m.actionTrace.totalTicks,
            elapsedSec: m.actionTrace.totalTicks / 60,
            metrics: { mobileViewportVerified: true, score: scoreToReturn },
            events: [],
          },
        })),
    );

    const transport: SharedBrowserVerificationTransport = {
      driverKind: "browser_electron",
      driverVersion: "electron-shared-verification@1.0.0",
      resolveEnvironmentProfile: resolveEnvSpy,
      runMilestones: runMilestonesSpy,
    };

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      browserVerificationTransport: transport,
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Desktop Shared Verify",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      const v1 = await host.ensureV1Bootstrapped({ projectId });
      expect(v1?.committed).toBe(true);
      const snapV1 = await host.getProjectState();
      const v2 = await host.submitManualFileEdit({
        projectId,
        projectSessionId: created.projectSessionId,
        expectedRevision: 1,
        expectedCasVersion: snapV1.pointers.casVersion,
        summary: "Declare shared verification suite",
        edits: [
          {
            path: VERIFICATION_SUITE_REL_PATH,
            content: `${JSON.stringify(makeDeclaredSuiteContract(projectId), null, 2)}\n`,
          },
        ],
      });
      expect(v2.committed, v2.errorMessage).toBe(true);

      // 1. Passing shared verification via injected browser_electron transport (zero Playwright)
      const passShip = await host.runFullShipVerification({ projectId, revision: 2 });
      expect(passShip.ok).toBe(true);
      expect(passShip.promotable).toBe(true);
      expect(passShip.needsFullShipCheck).toBe(false);
      expect(resolveEnvSpy).toHaveBeenCalledTimes(1);
      expect(runMilestonesSpy).toHaveBeenCalledTimes(1);

      const latestShared = host.getLatestSharedVerification(2);
      expect(latestShared?.passed).toBe(true);
      expect(latestShared?.schedulerResult.browserEvidence?.driverKind).toBe("browser_electron");
      expect(latestShared?.qualificationReport.layers.target_device_budget.status).toBe(
        "unverified_on_target_device",
      );

      // Verify signed CAS evidence directly + via hasVerifiedSharedShipEvidence
      const evRecord = latestShared!.schedulerResult.browserEvidence!;
      const evStore = new CasVerificationEvidenceStore({
        store: (host as unknown as { activeProject: { store: never } }).activeProject.store,
        projectId,
      });
      const verified = await evStore.loadAndVerifyEvidence(evRecord.evidenceId);
      expect(verified.valid).toBe(true);
      expect(verified.evidence?.driverKind).toBe("browser_electron");

      const revEvidence = await host.getRevisionEvidence({ projectId, revision: 2 });
      expect(
        revEvidence.evidence?.assertions.find((a) => a.id === SHARED_SHIP_ASSERTION_ID),
      ).toMatchObject({ passed: true, message: evRecord.evidenceId });

      const activeCtx = (host as unknown as { activeProject: Parameters<typeof hasVerifiedSharedShipEvidence>[0] }).activeProject;
      expect(
        await hasVerifiedSharedShipEvidence(activeCtx, passShip.revisionRecord, revEvidence.evidence),
      ).toBe(true);

      // 2. New revision v3 with failing milestone via transport MUST fail closed and invalidate share readiness
      scoreToReturn = 0;
      const snapV2 = await host.getProjectState();
      const v3 = await host.submitManualFileEdit({
        projectId,
        projectSessionId: created.projectSessionId,
        expectedRevision: 2,
        expectedCasVersion: snapV2.pointers.casVersion,
        summary: "Bump verification requirement version for failure test",
        edits: [
          {
            path: VERIFICATION_SUITE_REL_PATH,
            content: `${JSON.stringify({ ...makeDeclaredSuiteContract(projectId), requirementVersion: "req-desktop-transport-v2" }, null, 2)}\n`,
          },
        ],
      });
      expect(v3.committed, v3.errorMessage).toBe(true);
      const failShip = await host.runFullShipVerification({ projectId, revision: 3 });
      expect(failShip.ok).toBe(false);
      expect(failShip.promotable).toBe(false);
      expect(failShip.needsFullShipCheck).toBe(true);
      expect(failShip.reasons.join(" ")).toContain("shared_verification");
      const failRevEvidence = await host.getRevisionEvidence({ projectId, revision: 3 });
      expect(
        await hasVerifiedSharedShipEvidence(activeCtx, failShip.revisionRecord, failRevEvidence.evidence),
      ).toBe(false);
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 60_000);
});
