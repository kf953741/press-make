import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { StudioHost } from "../host.js";
import {
  CasVerificationEvidenceStore,
  type DeclaredProjectVerificationContract,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makePassingPlaytest(): PlaytestExecutor {
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(
        params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), Buffer.from("png"))),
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

const CONTROLLED_BRIDGE_GAME_TS = `
const state = {
  tick: 0,
  seed: 77,
  sceneId: "bridge-arena",
  phase: "playing",
  score: 0,
  boostCount: 0,
};

const btn = document.createElement("button");
btn.id = "boost-btn";
btn.setAttribute("data-action", "boost");
btn.textContent = "Boost";
btn.style.cssText = "position:fixed;left:24px;top:24px;width:140px;height:60px;z-index:50;font-size:18px;";
document.body.appendChild(btn);

function triggerBoost() {
  state.boostCount += 1;
  state.score += 25;
}

btn.addEventListener("touchstart", (e) => {
  e.preventDefault();
  triggerBoost();
}, { passive: false });
btn.addEventListener("click", () => triggerBoost());
window.addEventListener("keydown", (e) => {
  if (e.code === "Space") triggerBoost();
});

(window as unknown as Record<string, unknown>).__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => true,
  start: () => { state.phase = "playing"; },
  reset: (nextSeed?: number) => {
    if (typeof nextSeed === "number") state.seed = nextSeed;
    state.tick = 0;
    state.score = 0;
    state.boostCount = 0;
    state.phase = "playing";
  },
  step: (ticks = 1) => {
    const count = Math.max(0, Math.floor(ticks));
    for (let i = 0; i < count; i += 1) {
      state.tick += 1;
    }
    return (window as unknown as { __PRESSMAKE__: { getSnapshot: () => unknown } }).__PRESSMAKE__.getSnapshot();
  },
  restoreBookmark: (bm: { tick?: number; seed?: number; score?: number }) => {
    if (!bm || typeof bm.tick !== "number" || !Number.isSafeInteger(bm.tick) || bm.tick < 0) return false;
    state.tick = bm.tick;
    if (typeof bm.seed === "number") state.seed = bm.seed;
    state.score = typeof bm.score === "number" ? bm.score : 0;
    state.boostCount = 0;
    state.phase = "playing";
    return true;
  },
  getSnapshot: () => ({
    schemaVersion: 1,
    phase: state.phase,
    sceneId: state.sceneId,
    tick: state.tick,
    elapsedSec: Number((state.tick / 60).toFixed(4)),
    seed: state.seed,
    metrics: {
      score: state.score,
      boostCount: state.boostCount,
    },
    recentEvents: [],
    objects: [],
  }),
};
`;

describe("StudioHost.runFullShipVerification -> VerificationScheduler + Playwright + CAS Evidence Bridge", () => {
  it(
    "executes dual-viewport Playwright VerificationScheduler bound to CompilationReceipt, persists verifiable CAS evidence across restarts, and produces honest Four-Layer Qualification",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-verify-bridge-"));
      tempDirs.push(root);
      const projectDir = path.join(root, "verified-game");
      const host = new StudioHost({ playtest: makePassingPlaytest() });

      try {
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Shared Verification Game",
          engineId: "three-3d",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId });
        expect(v1?.committed).toBe(true);

        const contract: DeclaredProjectVerificationContract = {
          schemaVersion: 1,
          seed: 77,
          startSceneId: "bridge-arena",
          requiresWebGL: false,
          requirementVersion: "req-v1-controlled",
          bookmarksByMilestone: {
            core_action: {
              bookmarkId: "bm-core-t10",
              tick: 10,
              seed: 77,
              score: 10,
            },
          },
          actionBindings: {
            boost: {
              key: "Space",
              selector: "#boost-btn",
            },
          },
          suite: {
            schemaVersion: 1,
            suiteId: "host-bridge-suite",
            suiteVersion: "1.0.0",
            projectId,
            milestones: [
              {
                milestone: "first_impression",
                label: "Game boots deterministically",
                applicable: true,
                sceneId: "bridge-arena",
                entityIds: [],
                requirementIds: ["req-boot"],
                actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 3, events: [] },
                assertions: [
                  {
                    assertionId: "boot-tick",
                    milestone: "first_impression",
                    label: "Deterministic tick advances on desktop & mobile",
                    requirementId: "req-boot",
                    metricPath: "tick",
                    operator: "gte",
                    expected: 3,
                    severity: "requirement",
                  },
                ],
              },
              {
                milestone: "core_action",
                label: "Boost input raises score from bookmark",
                applicable: true,
                sceneId: "bridge-arena",
                bookmarkId: "bm-core-t10",
                entityIds: [],
                requirementIds: ["req-boost"],
                actionTrace: {
                  schemaVersion: 1,
                  seed: 77,
                  fixedDt: 1 / 60,
                  totalTicks: 4,
                  events: [{ tick: 12, actionId: "boost", value: 1, sourceDevice: "keyboard" }],
                },
                assertions: [
                  {
                    assertionId: "boost-changed-from-idle",
                    milestone: "core_action",
                    label: "Score diverges from idle pass on both viewports",
                    requirementId: "req-boost",
                    metricPath: "metrics.score",
                    operator: "changed_from_idle",
                    severity: "requirement",
                  },
                  {
                    assertionId: "boost-score-gte",
                    milestone: "core_action",
                    label: "Score reaches >= 35 after bookmark + boost",
                    requirementId: "req-boost",
                    metricPath: "metrics.score",
                    operator: "gte",
                    expected: 35,
                    severity: "requirement",
                  },
                ],
              },
              {
                milestone: "intentional_error",
                label: "No fail-state penalty mechanic in score-attack boost sandbox",
                applicable: false,
                notApplicableReason: "Score-attack boost arena has no error penalty state.",
                entityIds: [],
                requirementIds: [],
                actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                assertions: [],
              },
              {
                milestone: "success",
                label: "Double boost achieves target score >= 50",
                applicable: true,
                sceneId: "bridge-arena",
                entityIds: [],
                requirementIds: ["req-success"],
                actionTrace: {
                  schemaVersion: 1,
                  seed: 77,
                  fixedDt: 1 / 60,
                  totalTicks: 4,
                  events: [
                    { tick: 1, actionId: "boost", value: 1, sourceDevice: "keyboard" },
                    { tick: 3, actionId: "boost", value: 1, sourceDevice: "keyboard" },
                  ],
                },
                assertions: [
                  {
                    assertionId: "success-score-gte",
                    milestone: "success",
                    label: "Two boosts score >= 50 on desktop & mobile",
                    requirementId: "req-success",
                    metricPath: "metrics.score",
                    operator: "gte",
                    expected: 50,
                    severity: "requirement",
                  },
                ],
              },
              {
                milestone: "failure_recovery",
                label: "No failure screen in continuous boost sandbox",
                applicable: false,
                notApplicableReason: "Continuous boost sandbox has no terminal failure state.",
                entityIds: [],
                requirementIds: [],
                actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                assertions: [],
              },
              {
                milestone: "restart_continue",
                label: "Fresh run starts cleanly at tick >= 2",
                applicable: true,
                sceneId: "bridge-arena",
                entityIds: [],
                requirementIds: ["req-restart"],
                actionTrace: { schemaVersion: 1, seed: 77, fixedDt: 1 / 60, totalTicks: 2, events: [] },
                assertions: [
                  {
                    assertionId: "restart-clean-score",
                    milestone: "restart_continue",
                    label: "Fresh run begins with score 0",
                    requirementId: "req-restart",
                    metricPath: "metrics.score",
                    operator: "eq",
                    expected: 0,
                    severity: "requirement",
                  },
                ],
              },
            ],
          },
        };

        const stateV1 = await host.getProjectState();
        const editRes = await host.submitManualFileEdit({
          projectId,
          expectedRevision: stateV1.pointers.previewRev!,
          expectedCasVersion: stateV1.pointers.casVersion,
          edits: [
            { path: "src/main.ts", content: CONTROLLED_BRIDGE_GAME_TS },
            { path: "src/verification-suite.json", content: `${JSON.stringify(contract, null, 2)}\n` },
          ],
          summary: "Wire controlled verification hooks and shared suite",
        });
        expect(editRes.committed).toBe(true);
        const rev2 = editRes.revision!.revision;
        expect((await host.getShareSummary({ projectId, revision: rev2 })).readiness.readyForInstantShare).toBe(false);
        await expect(host.markRevisionPublished({ projectId, revision: rev2 })).rejects.toThrow(/signed shared browser/);
        await expect(host.readSealedArtifactEntries({ projectId, revision: rev2, publication: "public" })).rejects.toThrow(/signed shared browser/);

        // 1. Production entry: StudioHost.runFullShipVerification executes real Playwright VerificationScheduler + CAS persistence!
        const firstRun = await host.runFullShipVerification({
          projectId,
          revision: rev2,
          skipIfAlreadyVerified: false,
        });
        expect({ ok: firstRun.ok, reasons: firstRun.reasons }).toEqual({ ok: true, reasons: [] });
        expect(firstRun.promotable).toBe(true);

        const shared1 = host.getLatestSharedVerification(rev2);
        expect(shared1).not.toBeNull();
        expect(shared1!.passed).toBe(true);
        expect(shared1!.schedulerResult.cacheMisses).toBe(1);
        expect(shared1!.schedulerResult.cacheHits).toBe(0);
        expect(shared1!.compilationReceipt.validation.ok).toBe(true);
        expect(shared1!.compilationReceipt.sourceRev).toBe(editRes.revision!.sourceRev);
        expect(shared1!.compilationReceipt.artifactDigestHex).toBe(editRes.revision!.artifactDigestHex);
        expect(shared1!.contentIdentity.artifactDigest).toBe(shared1!.artifactDigestHex);
        expect(shared1!.contentIdentity.requirementVersion).toBe("req-v1-controlled");

        const browserEv = shared1!.schedulerResult.browserEvidence!;
        expect(browserEv.driverKind).toBe("browser_playwright");
        expect(browserEv.passed).toBe(true);
        expect(browserEv.milestoneResults.length).toBe(6);
        expect(
          browserEv.milestoneResults.every(
            (m) => m.status === "passed" || m.status === "not_applicable",
          ),
        ).toBe(true);
        expect(browserEv.assertionResults.every((a) => a.passed)).toBe(true);

        // 2. Honest Four-Layer Qualification: target_device_budget MUST remain unverified_on_target_device!
        const qual = shared1!.qualificationReport;
        expect(qual.layers.engineering_runnable.status).toBe("passed");
        expect(qual.layers.engineering_runnable.fullBrowserIntegrationVerified).toBe(true);
        expect(qual.layers.explicit_requirements.status).toBe("passed");
        expect(qual.layers.target_device_budget.status).toBe("unverified_on_target_device");
        expect(qual.layers.human_preference.status).toBe("unverified");
        expect(qual.highQualityBadge.eligible).toBe(false);

        // An independent process verifies the signed evidence before a fresh StudioHost reuses it.
        const moduleUrl = new URL("../../dist/verification/browser-verification-adapter.js", import.meta.url).href;
        const storeRoot = path.join(projectDir, ".pressmake", "cas");
        const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
          const [url, storeRoot, projectId, cacheKey] = process.argv.slice(1);
          const { CasVerificationEvidenceStore } = await import(url);
          const loaded = await new CasVerificationEvidenceStore({storeRoot, projectId}).loadVerifiedByCacheKey(cacheKey);
          if (!loaded.valid) throw new Error(loaded.reason);
          process.stdout.write(JSON.stringify({ id: loaded.evidence.evidenceId, seal: loaded.evidence.evidenceSeal }));
        `, moduleUrl, storeRoot, projectId, browserEv.cacheKey], { timeout: 10_000 });
        const child = JSON.parse(stdout) as { id: string; seal: string };
        expect(child.id).toBe(browserEv.evidenceId);
        expect(child.seal).not.toBe(browserEv.evidenceSeal);
        const freshCasStore = new CasVerificationEvidenceStore({
          storeRoot,
          projectId,
        });
        const reloaded = await freshCasStore.loadVerifiedByCacheKey(browserEv.cacheKey);
        expect(reloaded.valid).toBe(true);
        expect(reloaded.evidence?.evidenceId).toBe(browserEv.evidenceId);
        expect(reloaded.evidence?.keyInput.artifactDigest).toBe(shared1!.artifactDigestHex);
        expect(reloaded.evidence?.keyInput.requirementVersion).toBe("req-v1-controlled");
        expect(reloaded.evidence?.keyInput.compilationReceiptId).toBe(shared1!.compilationReceipt.receiptId);
        expect(reloaded.evidence?.keyInput.sourceRev).toBe(editRes.revision!.sourceRev);

        // 4. Reopening project in a brand-new StudioHost reuses persisted verified CAS evidence (cacheHit = 1!)
        await host.closeProject();
        const host2 = new StudioHost({ playtest: makePassingPlaytest() });
        try {
          await host2.openProject({ projectDir, autoBootstrapV1: false });
          const secondRun = await host2.runFullShipVerification({
            projectId,
            revision: rev2,
          });
          expect(secondRun.ok).toBe(true);
          const shared2 = host2.getLatestSharedVerification(rev2);
          expect(shared2).not.toBeNull();
          expect(shared2!.passed).toBe(true);
          expect(shared2!.schedulerResult.cacheHits).toBe(1);
          expect(shared2!.schedulerResult.cacheMisses).toBe(0);
          expect(shared2!.schedulerResult.browserEvidence?.evidenceId).toBe(browserEv.evidenceId);
          expect((await host2.getShareSummary({ projectId, revision: rev2 })).readiness.readyForInstantShare).toBe(true);
          const state = await host2.getProjectState();
          const failedContract = structuredClone(contract);
          failedContract.suite.milestones[0]!.assertions[0]!.expected = 999_999;
          const next = await host2.submitManualFileEdit({ projectId, expectedRevision: rev2,
            expectedCasVersion: state.pointers.casVersion,
            edits: [{ path: "src/verification-suite.json", content: JSON.stringify(failedContract) }],
            summary: "Inject a failing shared ship assertion" });
          expect(next.committed).toBe(true);
          const failed = await host2.runFullShipVerification({ projectId, revision: next.revision!.revision, skipIfAlreadyVerified: true });
          expect(failed.promotable).toBe(false);
          expect(failed.verificationLevel).toBe("failed");
          expect(failed.revisionRecord.needsFullShipCheck).toBe(true);
          expect(failed.reasons.join(" ")).toMatch(/shared-ship-verification|shared_verification/);
          await expect(host2.markRevisionPublished({ projectId, revision: next.revision!.revision })).rejects.toThrow(/signed shared browser/);
        } finally {
          await host2.closeProject().catch(() => {});
        }
      } finally {
        await host.closeProject().catch(() => {});
      }
    },
    90_000,
  );

  it("seamlessly falls back to PlaytestExecutor for traditional templates without src/verification-suite.json", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-verify-fallback-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "legacy-template");
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Legacy Sunlit Cove",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
      expect(v1?.committed).toBe(true);

      const res = await host.runFullShipVerification({
        projectId: created.project.projectId,
        skipIfAlreadyVerified: false,
      });
      expect(res.ok).toBe(true);
      expect(res.promotable).toBe(true);
      expect(host.getLatestSharedVerification()).toBeNull();
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});
