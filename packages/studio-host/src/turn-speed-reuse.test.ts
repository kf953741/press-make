import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  type CodingRunRequest,
  type CodingSession,
  type SessionSnapshot,
  type TurnEffortMode,
} from "@pressmake/protocol";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { StudioHost } from "./host.js";

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "mock",
    modelId: "mock-speed",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makeCountingPlaytest(): {
  executor: PlaytestExecutor;
  calls: Array<{ artifactDigestHex: string; viewports: string[] }>;
} {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 170, 240, 255]) });
  const calls: Array<{ artifactDigestHex: string; viewports: string[] }> = [];
  const executor: PlaytestExecutor = {
    suiteVersion: "2.0.0",
    async run(params) {
      calls.push({
        artifactDigestHex: params.artifact.artifactDigestHex,
        viewports: params.profile.viewports.map((vp) => vp.id),
      });
      await mkdir(params.evidenceOutputDir, { recursive: true });
      const formatRel = (absPath: string) =>
        params.evidenceBaseDir
          ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
          : absPath;

      const framePaths = new Map<string, string>();
      for (const vp of params.profile.viewports) {
        const abs = path.join(params.evidenceOutputDir, `${vp.id}-frame.png`);
        await writeFile(abs, png1x1);
        framePaths.set(vp.id, formatRel(abs));
      }
      const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(traceAbs, JSON.stringify({ ok: true }));

      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-speed-${calls.length}-${Math.random().toString(36).slice(2, 8)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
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
            screenshotPath: framePaths.get(vp.id)!,
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => framePaths.get(vp.id)!),
        tracePath: formatRel(traceAbs),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 25,
        createdAt: new Date().toISOString(),
      });
    },
  };
  return { executor, calls };
}

async function tweakConfig(workspaceDir: string, stepIndex: number): Promise<void> {
  const cfgPath = path.join(workspaceDir, "src", "config.json");
  const parsed = JSON.parse(await readFile(cfgPath, "utf8")) as {
    specs?: Array<{ key: string; type: string; min?: number; max?: number; step?: number }>;
    values: Record<string, unknown>;
  };
  const numSpec = parsed.specs?.find((s) => s.key === "cruiseSpeed") ?? parsed.specs?.find((s) => s.type === "number");
  if (!numSpec) throw new Error("Expected numeric config spec");
  const step = numSpec.step ?? 1;
  const base = Number(parsed.values[numSpec.key] ?? numSpec.min ?? 0);
  const nextVal = Math.min(numSpec.max ?? base + step * 10, base + step * stepIndex);
  parsed.values[numSpec.key] = Math.round(nextVal * 1000) / 1000;
  await writeFile(cfgPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("StudioHost in-turn verified playtest reuse & effortMode forwarding", () => {
  it("reuses hash-matched full-viewport candidate playtest evidence, relocates files into CAS, and skips duplicate playtest", async () => {
    const projectDir = await makeTempDir("pm-reuse-hit-");
    const pt = makeCountingPlaytest();
    const seenEffortModes: Array<TurnEffortMode | undefined> = [];

    const host = new StudioHost({
      playtest: pt.executor,
      codingSessionFactory: ({ playtestCandidate }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req: CodingRunRequest) {
            seenEffortModes.push(req.effortMode);
            await tweakConfig(req.workspaceDir, 1);
            // Agent runs full dual-viewport candidate playtest on the final candidate
            const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
            expect(candRes?.ok).toBe(true);
            expect(candRes?.promotable).toBe(true);
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Adjusted config and verified both viewports.",
              inputTokens: 1200,
              contextInputTokens: 205_000,
              outputTokens: 320,
              costUsd: 0.01,
              provider: "openai",
              modelId: "gpt-6.2-sol",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
        return session;
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Reuse Hit Game",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap1 = await host.getProjectState();
    const baselinePlaytestCalls = pt.calls.length;

    const turn = await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Make the boat slightly faster",
      expectedRevision: snap1!.pointers.previewRev ?? 1,
      expectedCasVersion: snap1!.pointers.casVersion,
      effortMode: "auto",
    });

    expect(turn.committed).toBe(true);
    expect(turn.reusedCandidatePlaytest).toBe(true);
    expect(turn.usage?.contextInputTokens).toBe(205_000);
    expect(seenEffortModes).toEqual(["auto"]);
    // Underlying playtest ran ONLY ONCE (during pressmake_playtest_candidate) and was NOT repeated at commit!
    expect(pt.calls.length).toBe(baselinePlaytestCalls + 1);
    expect(turn.evidence?.contactSheetPaths.length).toBeGreaterThanOrEqual(2);
    // Verify relocated frames & evidence bundle are readable via StudioHost.getRevisionEvidence
    const revEv = await host.getRevisionEvidence({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      revision: turn.revision!.revision,
    });
    expect(revEv.evidence.artifactDigestHex).toBe(turn.artifact!.artifactDigestHex);
    expect(revEv.resolvedFramePaths.length).toBeGreaterThanOrEqual(2);
    for (const absPath of revEv.resolvedFramePaths) {
      expect(existsSync(absPath)).toBe(true);
    }
  });

  it("forces a fresh final playtest when code changes after candidate playtest OR when candidate playtest only ran desktop viewport", async () => {
    const projectDir = await makeTempDir("pm-reuse-miss-");
    const pt = makeCountingPlaytest();
    let mode: "edit-after-playtest" | "desktop-only" = "edit-after-playtest";

    const host = new StudioHost({
      playtest: pt.executor,
      codingSessionFactory: ({ playtestCandidate }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req: CodingRunRequest) {
            await tweakConfig(req.workspaceDir, 1);
            if (mode === "edit-after-playtest") {
              const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
              expect(candRes?.promotable).toBe(true);
              // Mutate config AFTER candidate playtest -> artifactDigestHex changes!
              await tweakConfig(req.workspaceDir, 2);
            } else {
              // Run desktop-only debug playtest -> must NOT satisfy full desktop+mobile promotion gate!
              await tweakConfig(req.workspaceDir, 3);
              const candRes = await playtestCandidate?.({
                candidateWorkspaceDir: req.workspaceDir,
                viewports: ["desktop"],
              });
              expect(candRes?.promotable).toBe(true);
            }
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Updated config.",
              inputTokens: 800,
              outputTokens: 180,
              costUsd: 0.004,
              provider: "openai",
              modelId: "gpt-6.2-sol",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
        return session;
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Reuse Miss Game",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snapA = await host.getProjectState();

    // Case A: code mutated after candidate playtest -> MUST re-run playtest
    const beforeA = pt.calls.length;
    const turnA = await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Tweak twice",
      expectedRevision: snapA!.pointers.previewRev ?? 1,
      expectedCasVersion: snapA!.pointers.casVersion,
      effortMode: "fast",
    });
    expect(turnA.committed, turnA.errorMessage).toBe(true);
    expect(turnA.reusedCandidatePlaytest).toBeUndefined();
    expect(pt.calls.length).toBe(beforeA + 2);

    // Case B: candidate playtest only ran desktop -> MUST run full playtest at commit
    mode = "desktop-only";
    const snapB = await host.getProjectState();
    const beforeB = pt.calls.length;
    const turnB = await host.submitAgentTurn({
      projectId: snapB!.project.projectId,
      projectSessionId: snapB!.projectSessionId,
      prompt: "Desktop debug only",
      expectedRevision: snapB!.pointers.previewRev ?? 2,
      expectedCasVersion: snapB!.pointers.casVersion,
      effortMode: "deep",
    });
    expect(turnB.committed, turnB.errorMessage).toBe(true);
    expect(turnB.reusedCandidatePlaytest).toBeUndefined();
    expect(pt.calls.length).toBe(beforeB + 2);
    expect(pt.calls[beforeB]?.viewports).toEqual(["desktop"]);
    expect(pt.calls[beforeB + 1]?.viewports).toEqual(["desktop", "mobile"]);
  });
});
