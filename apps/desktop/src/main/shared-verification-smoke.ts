import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TurnExecutionResult } from "@pressmake/core";
import type { PlaytestEvidence } from "@pressmake/protocol";
import type { StudioProjectSnapshot } from "@pressmake/studio-host/main";
import { BrowserWindow } from "electron";
import type { StudioWorkerBridge } from "./worker-bridge.js";

// Add a controlled clock to a normal Phaser fixture while retaining its legacy
// gameplay hook for the existing ship gate. Only trusted input counts.
const verificationFixture = `
{
  const hook = window.__PRESSMAKE__!;
  const readOriginal = hook.getSnapshot.bind(hook);
  let controlled = false, tick = 0, pendingInput = false, hitTick = 0;
  Object.assign(hook, {
    beginDeterministicVerification() {
      controlled = true;
      const button = document.createElement("button");
      button.dataset.action = "verify";
      button.textContent = "Verify";
      button.style.cssText = "position:fixed;z-index:9999;top:8px;left:8px;min-width:64px;min-height:44px";
      button.addEventListener("touchstart", (event) => { pendingInput = event.isTrusted; });
      window.addEventListener("keydown", (event) => {
        if (event.code === "Space") pendingInput = event.isTrusted;
      });
      document.body.append(button);
    },
    getSnapshot() {
      return controlled ? { tick, elapsedSec: tick / 60, metrics: { hitTick } } : readOriginal();
    },
  });
  const stepOriginal = hook.step.bind(hook);
  hook.step = (ticks, input) => {
    if (!controlled) return stepOriginal(ticks, input);
    if (pendingInput && ticks > 0) hitTick = tick + 1;
    pendingInput = false;
    tick += ticks;
  };
}
`;

export async function verifyDesktopSharedShip(worker: StudioWorkerBridge, targetDir: string): Promise<string> {
  const created = await worker.call<StudioProjectSnapshot>("createProject", {
    targetDir, name: "Desktop shared verification smoke", engineId: "phaser-2d",
    skeletonId: "sunlit-cove", autoBootstrapV1: false,
  });
  const projectId = created.project.projectId;
  const project = { projectId, projectSessionId: created.projectSessionId };
  const before = new Set(BrowserWindow.getAllWindows().map((win) => win.id));
  const otherMilestones = ["first_impression", "intentional_error", "success", "failure_recovery", "restart_continue"];
  try {
    const v1 = await worker.call<TurnExecutionResult>("ensureV1Bootstrapped", project);
    if (!v1?.committed) throw new Error(v1?.errorMessage ?? "Could not bootstrap verification fixture");
    const script = await readFile(path.join(targetDir, "src/main.ts"), "utf8");
    const compile = async (expectedHitTick: number, sourceRevision: number) => {
      const current = await worker.call<StudioProjectSnapshot>("getProjectState");
      const contract = {
        schemaVersion: 1,
        seed: 42,
        actionBindings: { verify: { key: "Space" } },
        suite: {
          schemaVersion: 1, suiteId: "packaged-desktop", suiteVersion: "1.0.0", projectId,
          milestones: [{
            milestone: "core_action",
            label: "Trusted input is sampled on the final tick",
            actionTrace: {
              schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 4,
              events: [{ tick: 4, actionId: "verify", value: 1, sourceDevice: "keyboard" }],
            },
            requirementIds: ["trusted-input"],
            assertions: [{
              assertionId: "input-tick", milestone: "core_action", label: "Trusted input on both viewports",
              requirementId: "trusted-input", metricPath: "metrics.hitTick", operator: "eq", expected: expectedHitTick,
            }],
          }, ...otherMilestones.map((milestone) => ({
            milestone,
            label: milestone,
            applicable: false,
            notApplicableReason: "Smoke fixture exercises only the trusted input milestone",
            actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 0, events: [] },
            assertions: [],
          }))],
        },
      };
      const turn = await worker.call<TurnExecutionResult>("submitManualFileEdit", {
        ...project,
        expectedRevision: sourceRevision,
        expectedCasVersion: current.pointers.casVersion,
        summary: "Compile Desktop shared verification fixture",
        edits: [
          ...(sourceRevision === 1 ? [{ path: "src/main.ts", content: script + verificationFixture }] : []),
          { path: "src/verification-suite.json", content: JSON.stringify(contract) },
        ],
      });
      if (!turn.committed || !turn.revision) throw new Error(turn.errorMessage ?? "Could not seal verification fixture");
      return turn.revision.revision;
    };

    const verify = (revision: number) =>
      worker.call<{ ok: boolean; promotable: boolean; reasons: string[] }>(
        "runFullShipVerification", { ...project, revision },
      );
    const passingRev = await compile(4, 1);
    const passing = await verify(passingRev);
    const { evidence } = await worker.call<{ evidence?: PlaytestEvidence }>(
      "getRevisionEvidence", { ...project, revision: passingRev },
    );
    const marker = evidence?.assertions.find((entry) => entry.id === "pressmake.shared-ship-verification");
    if (!passing.ok || !passing.promotable || !marker?.passed || !marker.message) {
      throw new Error(`Shared ship pass was refused: ${JSON.stringify(passing.reasons)}`);
    }
    const share = await worker.call<{ readiness: { verificationStatus: string } }>(
      "getShareSummary", { ...project, revision: passingRev },
    );
    if (share.readiness.verificationStatus !== "gameplay_verified") {
      throw new Error("Worker could not read back the signed shared verification evidence");
    }
    const failingRev = await compile(3, passingRev);
    const failing = await verify(failingRev);
    if (failing.ok || failing.promotable || !failing.reasons.some((reason) => reason.includes("shared_verification"))) {
      throw new Error(`Shared ship assertion failure was not recorded: ${JSON.stringify(failing.reasons)}`);
    }

    // Delivery crash guard check: a broken candidate (startup throw) MUST be rejected before
    // commit so the previously committed playable revision remains untouched.
    const beforeBroken = await worker.call<StudioProjectSnapshot>("getProjectState");
    const mainPath = path.join(targetDir, "src/main.ts");
    const beforeSource = await readFile(mainPath);
    const fault = "Intentional delivery crash guard smoke fault";
    const brokenTurn = await worker.call<TurnExecutionResult>("submitManualFileEdit", {
      ...project,
      expectedRevision: failingRev,
      expectedCasVersion: beforeBroken.pointers.casVersion,
      summary: "Verify delivery crash guard blocks broken candidate",
      edits: [
        {
          path: "src/main.ts",
          content: `throw new Error(${JSON.stringify(fault)});\n${script}`,
        },
      ],
    });
    if (brokenTurn.committed || brokenTurn.keptRevision !== failingRev) {
      throw new Error(
        `Delivery crash guard failed to isolate broken candidate (committed=${String(brokenTurn.committed)}, keptRevision=${String(brokenTurn.keptRevision)})`,
      );
    }
    const afterBroken = await worker.call<StudioProjectSnapshot>("getProjectState");
    if (afterBroken.pointers.previewRev !== failingRev || afterBroken.pointers.casVersion !== beforeBroken.pointers.casVersion ||
        !beforeSource.equals(await readFile(mainPath))) {
      throw new Error("Delivery crash guard changed the playable preview pointer or workspace bytes");
    }
    if (!brokenTurn.evidence?.pageErrors.some((error) => error.includes(fault))) {
      throw new Error("Delivery crash guard did not report the candidate startup exception");
    }

    if (BrowserWindow.getAllWindows().some((win) => !before.has(win.id))) {
      throw new Error("Shared browser verification left an offscreen window open");
    }
    return `Trusted input observed on tick 4 in both viewports, signed evidence ${marker.message}, failing revision refused, broken candidate isolated`;
  } finally {
    await worker.call("closeProject");
  }
}
