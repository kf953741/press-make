import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import type { BuiltArtifact } from "@pressmake/protocol";
import {
  CasVerificationEvidenceStore,
  VERIFICATION_MILESTONE_KINDS,
  VerificationScheduler,
  buildFourLayerQualificationReport,
  createPlaywrightVerificationDriver,
  verifyEvidenceIntegrity,
  type SharedVerificationSuite,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createSealedPlayableFixture(store: LocalCasStore): Promise<BuiltArtifact> {
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), "pm-browser-verify-stage-"));
  tempDirs.push(stagingDir);

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>PressMake Real Browser Verification Fixture</title>
  <style>
    body { margin: 0; background: #101624; color: #f8fafc; font-family: sans-serif; }
    canvas { display: block; width: 320px; height: 180px; background: #1e293b; }
    .controls { display: flex; gap: 8px; padding: 8px; }
    button { min-width: 64px; min-height: 44px; font-size: 14px; }
  </style>
</head>
<body>
  <canvas id="game" width="320" height="180"></canvas>
  <div class="controls">
    <button data-action="act" type="button">Act</button>
    <button data-action="wrong" type="button">Wrong</button>
    <button data-action="recover" type="button">Recover</button>
    <button data-action="reset_run" type="button">Reset</button>
  </div>
  <script>
    (function () {
      const params = new URLSearchParams(window.location.search);
      const seed = Number(params.get("seed") || "0");
      const scene = params.get("scene") || "main";
      const canvas = document.getElementById("game");
      const ctx = canvas.getContext("2d");

      const state = {
        seed,
        scene,
        tick: 0,
        phase: "playing",
        score: 0,
        errored: false,
        recovered: false,
        lastInputDevice: "none",
        events: [],
      };

      function draw() {
        if (!ctx) return;
        ctx.fillStyle = state.errored ? "#7f1d1d" : "#0f172a";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "#38bdf8";
        ctx.fillRect(20 + (state.score % 240), 60, 48, 48);
      }

      function applyAction(actionId, sourceDevice) {
        state.lastInputDevice = sourceDevice;
        state.tick += 1;
        if (actionId === "act") {
          state.score += 20;
          state.events.push({ kind: "core_act_hit", tick: state.tick, channel: "gameplay" });
        } else if (actionId === "wrong") {
          state.errored = true;
          state.events.push({ kind: "intentional_mistake", tick: state.tick, channel: "error" });
        } else if (actionId === "recover" && state.errored) {
          state.errored = false;
          state.recovered = true;
          state.events.push({ kind: "recovered_cleanly", tick: state.tick, channel: "milestone" });
        } else if (actionId === "reset_run") {
          state.score = 0;
          state.errored = false;
          state.recovered = false;
          state.events.push({ kind: "run_restarted", tick: state.tick, channel: "milestone" });
        }
        draw();
      }

      window.addEventListener("keydown", (e) => {
        if (e.code === "Space") applyAction("act", "keyboard");
        else if (e.code === "KeyX") applyAction("wrong", "keyboard");
        else if (e.code === "KeyR") applyAction("recover", "keyboard");
        else if (e.code === "KeyN") applyAction("reset_run", "keyboard");
      });

      document.querySelectorAll("button[data-action]").forEach((btn) => {
        const actionId = btn.getAttribute("data-action");
        let lastTouch = 0;
        btn.addEventListener("touchstart", (e) => {
          e.preventDefault();
          lastTouch = Date.now();
          applyAction(actionId, "touch");
        }, { passive: false });
        btn.addEventListener("click", () => {
          if (Date.now() - lastTouch < 250) return;
          applyAction(actionId, "mouse");
        });
      });

      draw();

      window.__PRESSMAKE__ = {
        isReady: () => true,
        step: (ticks = 1) => {
          const n = Math.max(1, Math.floor(ticks));
          state.tick += n;
          draw();
        },
        restoreBookmark: (bm) => {
          if (bm && typeof bm === "object") {
            if (typeof bm.score === "number") state.score = bm.score;
            if (typeof bm.errored === "boolean") state.errored = bm.errored;
            if (typeof bm.recovered === "boolean") state.recovered = bm.recovered;
            if (typeof bm.tick === "number") state.tick = bm.tick;
          }
          draw();
        },
        getEvents: () => state.events.slice(),
        getSnapshot: () => ({
          seed: state.seed,
          scene: state.scene,
          phase: state.phase,
          tick: state.tick,
          elapsedSec: Number((state.tick / 60).toFixed(4)),
          metrics: {
            score: state.score,
            errored: state.errored,
            recovered: state.recovered,
            lastInputDevice: state.lastInputDevice,
          },
          events: state.events.slice(),
        }),
      };
    })();
  </script>
</body>
</html>
`;
  await writeFile(path.join(stagingDir, "index.html"), html, "utf8");

  return store.sealBuiltOutput({
    rawOutDir: stagingDir,
    engineId: "phaser-2d",
    entry: "index.html",
    servingProfile: "standard-static",
    durationMs: 12,
  });
}

function makeBrowserSuite(projectId: string): SharedVerificationSuite {
  return {
    schemaVersion: 1,
    suiteId: "real-chromium-six-milestones",
    suiteVersion: "1.0.0",
    projectId,
    milestones: [
      {
        milestone: "first_impression",
        label: "Initial readable frame and tick advance",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-start"],
        actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "b-first-tick",
            milestone: "first_impression",
            label: "Tick advances in browser",
            requirementId: "req-start",
            metricPath: "tick",
            operator: "gte",
            expected: 2,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Real browser action changes score from idle baseline",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-core"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [{ tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "keyboard" }],
        },
        assertions: [
          {
            assertionId: "b-core-diverge",
            milestone: "core_action",
            label: "Score diverges from idle in Chromium",
            requirementId: "req-core",
            metricPath: "metrics.score",
            operator: "changed_from_idle",
            severity: "requirement",
          },
          {
            assertionId: "b-core-event",
            milestone: "core_action",
            label: "Emits core_act_hit event",
            requirementId: "req-core",
            metricPath: "events",
            operator: "contains_event",
            expected: "core_act_hit",
            severity: "requirement",
          },
          {
            assertionId: "b-mobile-verified",
            milestone: "core_action",
            label: "Mobile CDP touch viewport also verified",
            requirementId: "req-core",
            metricPath: "metrics.mobileViewportVerified",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "intentional_error",
        label: "Real browser intentional error input",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-error"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 3,
          events: [{ tick: 1, actionId: "wrong", value: 1, pressed: true, sourceDevice: "keyboard" }],
        },
        assertions: [
          {
            assertionId: "b-error-flag",
            milestone: "intentional_error",
            label: "Error state recorded",
            requirementId: "req-error",
            metricPath: "metrics.errored",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Real browser win score achieved",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-win"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 5,
          events: [
            { tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "keyboard" },
            { tick: 2, actionId: "act", value: 1, pressed: true, sourceDevice: "keyboard" },
          ],
        },
        assertions: [
          {
            assertionId: "b-win-score",
            milestone: "success",
            label: "Score reaches >= 40 via real keyboard & touch inputs",
            requirementId: "req-win",
            metricPath: "metrics.score",
            operator: "gte",
            expected: 40,
            severity: "requirement",
          },
          {
            assertionId: "b-mobile-win-score",
            milestone: "success",
            label: "Mobile CDP touch input also reaches score >= 40",
            requirementId: "req-win",
            metricPath: "metrics.mobileMetrics.score",
            operator: "gte",
            expected: 40,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "failure_recovery",
        label: "Recover cleanly from error state restored via bookmark",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-recover"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 3,
          events: [{ tick: 2, actionId: "recover", value: 1, pressed: true, sourceDevice: "keyboard" }],
        },
        assertions: [
          {
            assertionId: "b-recover-flag",
            milestone: "failure_recovery",
            label: "Recovered flag becomes true",
            requirementId: "req-recover",
            metricPath: "metrics.recovered",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "restart_continue",
        label: "Restart clears score cleanly",
        applicable: true,
        entityIds: [],
        requirementIds: ["req-restart"],
        actionTrace: {
          schemaVersion: 1,
          seed: 42,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [
            { tick: 1, actionId: "act", value: 1, pressed: true, sourceDevice: "keyboard" },
            { tick: 2, actionId: "reset_run", value: 1, pressed: true, sourceDevice: "keyboard" },
          ],
        },
        assertions: [
          {
            assertionId: "b-restart-zero",
            milestone: "restart_continue",
            label: "Score resets to 0",
            requirementId: "req-restart",
            metricPath: "metrics.score",
            operator: "eq",
            expected: 0,
            severity: "requirement",
          },
        ],
      },
    ],
  };
}

describe("Production Playwright Verification Adapter & CAS Persistent Signed Evidence", () => {
  it(
    "runs real sandboxed Chromium (desktop keyboard + mobile CDP touch), persists signed evidence to CAS, verifies across restart, rejects 1-byte tamper, and feeds honest Four-Layer Qualification",
    async () => {
      const storeRoot = await mkdtemp(path.join(os.tmpdir(), "pm-browser-verify-cas-"));
      tempDirs.push(storeRoot);

      const store = new LocalCasStore(storeRoot);
      await store.init();
      const artifact = await createSealedPlayableFixture(store);
      const projectId = "proj-real-chromium";
      const requirementVersion = `intent-v1:${sha256Hex("req-start|req-core|req-error|req-win|req-recover|req-restart").slice(0, 16)}`;

      const evidenceStore = new CasVerificationEvidenceStore({ store, projectId });
      const scheduler = new VerificationScheduler({ evidenceStore });

      const browserDriver = createPlaywrightVerificationDriver({
        artifact,
        startSceneId: "main",
        bookmarksByMilestone: {
          failure_recovery: { errored: true, score: 20, tick: 1 },
        },
      });

      const contentIdentity = {
        documentHash: sha256Hex("doc-chromium-v1"),
        codeHash: sha256Hex("code-chromium-v1"),
        runtimePackVersion: "phaser-2d-runtime@2.0.0",
        assetSetHash: sha256Hex("assets-chromium-v1"),
        artifactDigest: artifact.artifactDigestHex,
        requirementVersion,
      };
      const suite = makeBrowserSuite(projectId);

      // 1. Real Chromium execution through VerificationScheduler
      const runResult = await scheduler.executePlan({
        suite,
        contentIdentity,
        seed: 42,
        planInput: {
          impactScopes: ["behavior_code"],
          moduleContracts: [
            {
              id: "game.chromium.fixture",
              version: "1.0.0",
              stateSchemaVersion: 1,
              capabilityMode: "opaque_unknown",
              declaredCapabilities: ["fixture.browser"],
              declaredEditableProps: [],
              declaredParameters: [],
              conservativeReason: "Requires real Playwright dual-viewport verification",
            },
          ],
          forceFullIntegration: true,
        },
        browserDriver,
        instantChecker: () => ({ ok: true, hardDefects: [] }),
      });

      expect(runResult.passed).toBe(true);
      const [observed] = await browserDriver.runMilestones({ suite, milestones: suite.milestones.slice(0, 1), seed: 42 });
      expect(observed?.metrics.uiLayoutAudit).toMatchObject({
        viewport: "desktop", artifactDigestHex: artifact.artifactDigestHex, dimensions: { contractDeclaration: "unverified" },
      });
      expect(observed?.mobileObservation?.metrics.uiLayoutAudit).toMatchObject({
        viewport: "mobile", artifactDigestHex: artifact.artifactDigestHex, dimensions: { safeArea: "unverified" },
      });
      expect(runResult.browserEvidence).not.toBeNull();
      const evidence = runResult.browserEvidence!;
      expect(evidence.driverKind).toBe("browser_playwright");
      expect(evidence.taskScope).toBe("full_integration");
      expect(evidence.keyInput.artifactDigest).toBe(artifact.artifactDigestHex);
      expect(evidence.keyInput.requirementVersion).toBe(requirementVersion);
      expect(evidence.milestoneResults.map((m) => m.milestone)).toEqual([...VERIFICATION_MILESTONE_KINDS]);
      expect(verifyEvidenceIntegrity(evidence).valid).toBe(true);

      // A fresh Node process has never seen the process-local evidence signing key.
      const moduleUrl = new URL("../../dist/verification/browser-verification-adapter.js", import.meta.url).href;
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
        const [url, storeRoot, projectId, evidenceId] = process.argv.slice(1);
        const { CasVerificationEvidenceStore } = await import(url);
        const result = await new CasVerificationEvidenceStore({ storeRoot, projectId }).loadAndVerifyEvidence(evidenceId);
        if (!result.valid) throw new Error(result.reason);
        process.stdout.write(JSON.stringify({ pid: process.pid, id: result.evidence.evidenceId, seal: result.evidence.evidenceSeal }));
      `, moduleUrl, storeRoot, projectId, evidence.evidenceId], { timeout: 10_000 });
      const child = JSON.parse(stdout);
      expect(child.pid).not.toBe(process.pid);
      expect(child.id).toBe(evidence.evidenceId);
      expect(child.seal).not.toBe(evidence.evidenceSeal);

      // The cache also works with fresh store/scheduler instances.
      const restartedStore = new CasVerificationEvidenceStore({ storeRoot, projectId });
      const loaded = await restartedStore.loadAndVerifyEvidence(evidence.evidenceId);
      expect(loaded.valid).toBe(true);
      expect(loaded.evidence?.evidenceId).toBe(evidence.evidenceId);
      expect(loaded.envelope?.provenance.artifactDigest).toBe(artifact.artifactDigestHex);
      expect(loaded.envelope?.provenance.requirementVersion).toBe(requirementVersion);
      expect(verifyEvidenceIntegrity(loaded.evidence).valid).toBe(true);

      // Fresh scheduler backed by restartedStore reuses persisted CAS evidence without relaunching Chromium!
      const spyDriver = {
        ...browserDriver,
        prepareRun: undefined,
        runMilestones: vi.fn(async () => {
          throw new Error("Should have hit persisted CAS verification cache after restart");
        }),
      };
      // Use identical prepareRun bookmarkDigest so cacheKey matches 100%
      const originalPrepare = browserDriver.prepareRun!.bind(browserDriver);
      const restartedDriver = {
        ...browserDriver,
        prepareRun(milestones: Parameters<NonNullable<typeof browserDriver.prepareRun>>[0]) {
          const prep = originalPrepare(milestones);
          return {
            bookmarkDigest: prep.bookmarkDigest,
            runMilestones: spyDriver.runMilestones,
          };
        },
      };
      const restartedScheduler = new VerificationScheduler({ evidenceStore: restartedStore });
      const cachedRun = await restartedScheduler.executePlan({
        suite,
        contentIdentity,
        seed: 42,
        planInput: {
          impactScopes: ["behavior_code"],
          moduleContracts: [
            {
              id: "game.chromium.fixture",
              version: "1.0.0",
              stateSchemaVersion: 1,
              capabilityMode: "opaque_unknown",
              declaredCapabilities: ["fixture.browser"],
              declaredEditableProps: [],
              declaredParameters: [],
              conservativeReason: "Requires real Playwright dual-viewport verification",
            },
          ],
          forceFullIntegration: true,
        },
        browserDriver: restartedDriver,
        instantChecker: () => ({ ok: true, hardDefects: [] }),
      });
      expect(cachedRun.passed).toBe(true);
      expect(cachedRun.cacheHits).toBe(1);
      expect(cachedRun.cacheMisses).toBe(0);
      expect(cachedRun.browserEvidence?.reusedFromCache).toBe(true);
      expect(spyDriver.runMilestones).not.toHaveBeenCalled();
      await expect(scheduler.executePlan({
        suite, contentIdentity, seed: 43,
        planInput: { impactScopes: ["behavior_code"], moduleContracts: [] },
        browserDriver,
      })).rejects.toThrow(/trace seed does not match/);
      await expect(scheduler.executePlan({
        suite,
        contentIdentity: { ...contentIdentity, artifactDigest: sha256Hex("different artifact") },
        seed: 42,
        planInput: { impactScopes: ["behavior_code"], moduleContracts: [] },
        browserDriver,
      })).rejects.toThrow(/served artifact digest/);

      // 3. Honest Four-Layer Qualification from CAS-verified real Chromium evidence
      const report = buildFourLayerQualificationReport({
        projectId,
        checkpointId: "chk-browser-1",
        contentIdentity,
        engineering: {
          buildSucceeded: true,
          assetIntegrityOk: true,
          offlineCompliant: true,
          evidenceRecords: [loaded.evidence!],
        },
        explicitRequirements: {
          requirements: [
            { requirementId: "req-start", text: "Initial readable start", mustPreserve: true },
            { requirementId: "req-core", text: "Core action changes state", mustPreserve: true },
            { requirementId: "req-error", text: "Intentional error triggers state", mustPreserve: true },
            { requirementId: "req-win", text: "Score target reachable on desktop & mobile", mustPreserve: true },
            { requirementId: "req-recover", text: "Error recovery works", mustPreserve: true },
            { requirementId: "req-restart", text: "Restart resets state cleanly", mustPreserve: true },
          ],
          evidenceRecords: [loaded.evidence!],
        },
        targetDeviceBudget: { measurements: [] },
        humanPreference: null,
      });

      expect(report.layers.engineering_runnable.status).toBe("passed");
      expect(report.layers.engineering_runnable.fullBrowserIntegrationVerified).toBe(true);
      expect(report.layers.explicit_requirements.status).toBe("passed");
      expect(report.layers.target_device_budget.status).toBe("unverified_on_target_device");
      expect(report.layers.human_preference.status).toBe("unverified");
      expect(report.layers.human_preference.verificationState).toBe("pending_human_eval");
      expect(report.highQualityBadge.eligible).toBe(false);

      const desktopOnlySuite = structuredClone(suite);
      desktopOnlySuite.milestones.find((spec) => spec.milestone === "core_action")!.assertions.push({
        assertionId: "desktop-only", milestone: "core_action", label: "Desktop-only assertion",
        metricPath: "metrics.lastInputDevice", operator: "eq", expected: "keyboard", severity: "requirement",
      });
      const viewportRegression = await scheduler.executePlan({
        suite: desktopOnlySuite, contentIdentity, seed: 42,
        planInput: { impactScopes: ["declared_param"], moduleContracts: [], forceFullIntegration: true },
        instantChecker: () => ({ ok: true, hardDefects: [] }),
        browserDriver,
      });
      expect(viewportRegression.browserEvidence?.assertionResults.filter((a) => a.assertionId === "desktop-only")
        .map((a) => a.passed)).toEqual([true, false]);
      expect(viewportRegression.browserEvidence?.passed).toBe(false);

      // Mismatched requirementVersion is rejected by Four-Layer Qualification
      const staleReqReport = buildFourLayerQualificationReport({
        projectId,
        contentIdentity: { ...contentIdentity, requirementVersion: "intent-v2:changed" },
        engineering: {
          buildSucceeded: true,
          assetIntegrityOk: true,
          offlineCompliant: true,
          evidenceRecords: [loaded.evidence!],
        },
        explicitRequirements: {
          requirements: [{ requirementId: "req-start", text: "Initial start", mustPreserve: true }],
          evidenceRecords: [loaded.evidence!],
        },
        targetDeviceBudget: { measurements: [] },
      });
      expect(staleReqReport.layers.engineering_runnable.status).toBe("unverified");
      expect(staleReqReport.layers.engineering_runnable.rejectedEvidenceReasons).toHaveLength(1);

      // 4. 1-byte tamper in persisted envelope JSON is strictly rejected!
      const envelopePath = restartedStore.getEnvelopePath(evidence.evidenceId);
      const originalEnvelopeBytes = await readFile(envelopePath);
      const tamperedEnvelopeBytes = Buffer.from(originalEnvelopeBytes);
      // Flip 1 byte inside the file
      tamperedEnvelopeBytes[tamperedEnvelopeBytes.length - 3] =
        tamperedEnvelopeBytes[tamperedEnvelopeBytes.length - 3] === 0x20 ? 0x09 : 0x20;
      await writeFile(envelopePath, tamperedEnvelopeBytes);

      const tamperedEnvelopeResult = await restartedStore.loadAndVerifyEvidence(evidence.evidenceId);
      expect(tamperedEnvelopeResult.valid).toBe(false);
      expect(tamperedEnvelopeResult.reason).toBeTruthy();

      // Restore envelope, then flip 1 byte inside the immutable CAS blob -> ALSO rejected!
      await writeFile(envelopePath, originalEnvelopeBytes);
      const blobPath = restartedStore.getBlobPath(loaded.envelope!.payloadSha256);
      const originalBlobBytes = await readFile(blobPath);
      const tamperedBlobBytes = Buffer.from(originalBlobBytes);
      tamperedBlobBytes[0] = tamperedBlobBytes[0]! ^ 0x01;
      await writeFile(blobPath, tamperedBlobBytes);

      const tamperedBlobResult = await restartedStore.loadAndVerifyEvidence(evidence.evidenceId);
      expect(tamperedBlobResult.valid).toBe(false);
      expect(tamperedBlobResult.reason).toMatch(/CAS blob|mismatch/i);
    },
    60_000,
  );
});
