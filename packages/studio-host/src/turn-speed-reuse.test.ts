import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  evaluatePromotionGate,
  type CodingRunRequest,
  type CodingSession,
  type PlaytestEvidence,
  type PlaytestProfile,
  type SessionSnapshot,
  type TurnEffortMode,
  type UiCraftFinding,
  type UiCraftFrame,
  type UiCraftMeasurement,
  type UiCraftReport,
  type ViewportId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { LocalLedger, encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { StudioHost } from "./host.js";
import { createInTurnEvidenceCache } from "./host/turn-helpers/director-and-media.js";
import {
  canonicalProfileFingerprint,
  extractCandidatePlaytestUiCraftHints,
  relocateVerifiedPlaytestEvidence,
} from "./host/turn-helpers/playtest-evidence.js";
import type { CachedVerifiedCandidatePlaytest } from "./host/types.js";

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
              // Run desktop-only debug playtest -> clearly labeled partial, non-promotable, and MUST NOT satisfy full promotion gate!
              await tweakConfig(req.workspaceDir, 3);
              const candRes = await playtestCandidate?.({
                candidateWorkspaceDir: req.workspaceDir,
                viewports: ["desktop"],
              });
              expect(candRes?.ok).toBe(true);
              expect(candRes?.promotable).toBe(false);
              expect(candRes?.partial).toBe(true);
              expect(candRes?.evaluatedViewports).toEqual(["desktop"]);
              expect(candRes?.requiredViewports).toEqual(["desktop", "mobile"]);
              expect(candRes?.summary).toContain("局部诊断");
              expect(candRes?.gateReasons?.some((r) => r.includes("Partial diagnostic playtest"))).toBe(true);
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

  it("forces a fresh formal playtest when cached candidate uiCraft evidence fails relocation integrity checks", async () => {
    const projectDir = await makeTempDir("pm-reuse-failclosed-");
    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([90, 140, 220, 255]) });
    const calls: Array<{ artifactDigestHex: string; viewports: string[] }> = [];
    const executor: PlaytestExecutor = {
      suiteVersion: "2.0.0",
      async run(params) {
        calls.push({
          artifactDigestHex: params.artifact.artifactDigestHex,
          viewports: params.profile.viewports.map((vp) => vp.id),
        });
        await mkdir(path.join(params.evidenceOutputDir, "frames"), { recursive: true });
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

        // On the candidate playtest call (call #2, right after v1 bootstrap call #1),
        // attach an advisory uiCraft frame whose recorded SHA-256 does NOT match the bytes on disk!
        // Relocation MUST fail closed and force a fresh formal playtest (call #3).
        const isCandidateCall = calls.length === 2;
        const craftAbs = path.join(params.evidenceOutputDir, "frames", "ui-craft-desktop-title.png");
        await writeFile(craftAbs, png1x1);
        const uiCraft: UiCraftReport = {
          policyVersion: "ui-craft-v1",
          profile: "advisory",
          status: "measured",
          verdict: "advisory",
          artifactDigestHex: params.artifact.artifactDigestHex,
          viewports: [
            {
              viewportId: "desktop",
              phase: "menu",
              status: "measured",
              findings: [],
              frames: [
                {
                  role: "title",
                  path: formatRel(craftAbs),
                  sha256Hex: isCandidateCall ? "f".repeat(64) : sha256Hex(png1x1),
                  tick: 5,
                  seed: params.seed,
                  sceneId: params.startSceneId,
                },
              ],
            },
          ],
          findings: [],
        };

        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-fc-${calls.length}-${Math.random().toString(36).slice(2, 8)}`,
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
          uiCraft,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({
      playtest: executor,
      codingSessionFactory: ({ playtestCandidate }) => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest) {
          await tweakConfig(req.workspaceDir, 1);
          const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
          expect(candRes?.ok).toBe(true);
          expect(candRes?.promotable).toBe(true);
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Adjusted config.",
            inputTokens: 600,
            outputTokens: 120,
            costUsd: 0.002,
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
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Reuse FailClosed Game",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    const beforeCalls = calls.length;

    const turn = await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Adjust speed",
      expectedRevision: snap!.pointers.previewRev ?? 1,
      expectedCasVersion: snap!.pointers.casVersion,
    });

    expect(turn.committed, turn.errorMessage).toBe(true);
    expect(turn.reusedCandidatePlaytest).toBeUndefined();
    expect(calls.length).toBe(beforeCalls + 2);
  });
});

function makeDistinctPng(seedByte: number): Buffer {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array([
      (seedByte * 17) & 255, (seedByte * 31) & 255, (seedByte * 47) & 255, 255,
      (seedByte * 53) & 255, (seedByte * 71) & 255, (seedByte * 89) & 255, 255,
      (seedByte * 97) & 255, (seedByte * 113) & 255, (seedByte * 131) & 255, 255,
      (seedByte * 149) & 255, (seedByte * 167) & 255, (seedByte * 191) & 255, 255,
    ]),
  });
}

async function createFighting3ViewportCandidateFixture(opts?: {
  uiCraftPlacement?: "both" | "visualAssessment-only" | "top-level-only";
}): Promise<{
  tempBaseDir: string;
  tempEvDir: string;
  profile: PlaytestProfile;
  cached: CachedVerifiedCandidatePlaytest;
  expectedHashesByRelPath: Map<string, { sha256: string; bytes: Buffer }>;
}> {
  const tempBaseDir = await makeTempDir("pm-fighting-cand-");
  const tempEvDir = path.join(tempBaseDir, "evidence");
  const framesDir = path.join(tempEvDir, "frames");
  await mkdir(framesDir, { recursive: true });

  const artifactDigestHex = "d".repeat(64);
  const seed = 77;
  const startSceneId = "dojo-arena";
  const testSuiteVersion = "2.0.0";
  const viewports: ReadonlyArray<{ id: ViewportId; width: number; height: number; isMobile: boolean; hasTouch: boolean }> = [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    { id: "mobile-landscape", width: 844, height: 390, isMobile: true, hasTouch: true },
  ];
  const profile: PlaytestProfile = {
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    lookPreset: "stylized-cel",
    uiCraftProfile: "fighting-ui-v1",
    viewports: [...viewports],
    bootTimeoutMs: 10_000,
    requiresWebGL: true,
    requiresPressMakeHook: true,
    mandatoryAssertions: ["boot_no_errors"],
    defaultSeed: seed,
    defaultSceneId: startSceneId,
  };

  let pngSeq = 1;
  const expectedHashesByRelPath = new Map<string, { sha256: string; bytes: Buffer }>();
  const writeTrackedPng = async (relInsideEvDir: string): Promise<{ storedRel: string; absPath: string; sha256: string }> => {
    const bytes = makeDistinctPng(pngSeq++);
    const absPath = path.join(tempEvDir, relInsideEvDir);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, bytes);
    const storedRel = path.relative(tempBaseDir, absPath).split(path.sep).join("/");
    const sha256 = sha256Hex(bytes);
    expectedHashesByRelPath.set(relInsideEvDir.split(path.sep).join("/"), { sha256, bytes });
    return { storedRel, absPath, sha256 };
  };

  const contactSheetPaths: string[] = [];
  const assertions: PlaytestEvidence["assertions"] = [];
  const viewportEvidence: NonNullable<NonNullable<PlaytestEvidence["visualAssessment"]>["viewportEvidence"]> = [];
  const uiCraftViewports: UiCraftReport["viewports"] = [];
  const uiLayoutAudit: NonNullable<PlaytestEvidence["uiLayoutAudit"]> = [];

  for (const vp of viewports) {
    const sheet = await writeTrackedPng(`${vp.id}-contact.png`);
    contactSheetPaths.push(sheet.storedRel);
    assertions.push({
      id: "boot_no_errors",
      viewportId: vp.id,
      name: "boot_no_errors",
      mandatory: true,
      passed: true,
      screenshotPath: sheet.storedRel,
      screenshotSha256Hex: sheet.sha256,
    });

    const playing = await writeTrackedPng(`frames/quality-${vp.id}-playing.png`);
    const action = await writeTrackedPng(`frames/quality-${vp.id}-action.png`);
    viewportEvidence.push({
      viewportId: vp.id,
      telemetry: {
        lookPreset: "stylized-cel",
        postProcessActive: true,
        iblLoaded: true,
        heroAssetKind: "glb",
        foregroundBoxCityRatio: 0.08,
        renderCapabilityTier: vp.id === "desktop" ? "high-desktop" : vp.id === "mobile" ? "mobile-portrait" : "mobile-landscape",
        degraded: false,
      },
      playing: { path: playing.storedRel, sha256Hex: playing.sha256, tick: 12 },
      action: { path: action.storedRel, sha256Hex: action.sha256, tick: 36 },
    });

    const titleFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-title.png`);
    const titleWorldFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-title-world.png`);
    const beforeHitFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-before-hit.png`);
    const noTimerFrame = vp.id === "desktop" ? await writeTrackedPng(`frames/ui-craft-${vp.id}-before-hit-no-timer.png`) : undefined;
    const holdFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-hold.png`);
    const settledFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-settled.png`);

    const menuFrames: UiCraftFrame[] = [
      { role: "title", path: titleFrame.storedRel, sha256Hex: titleFrame.sha256, tick: 18, seed, sceneId: startSceneId },
      { role: "title-world", path: titleWorldFrame.storedRel, sha256Hex: titleWorldFrame.sha256, tick: 18, seed, sceneId: startSceneId },
    ];
    const playingFrames: UiCraftFrame[] = [
      { role: "before-hit", path: beforeHitFrame.storedRel, sha256Hex: beforeHitFrame.sha256, tick: 18, seed, sceneId: startSceneId },
      ...(noTimerFrame ? [{ role: "before-hit-no-timer" as const, path: noTimerFrame.storedRel, sha256Hex: noTimerFrame.sha256, tick: 18, seed, sceneId: startSceneId }] : []),
      { role: "hold", path: holdFrame.storedRel, sha256Hex: holdFrame.sha256, tick: 27, seed, sceneId: startSceneId },
      { role: "settled", path: settledFrame.storedRel, sha256Hex: settledFrame.sha256, tick: 44, seed, sceneId: startSceneId },
    ];

    const layoutAuditFrame = await writeTrackedPng(`frames/layout-${vp.id}-playing.png`);
    uiLayoutAudit.push({
      viewportId: vp.id,
      tick: 36,
      phase: "playing",
      safeRectCss: [0, 0, vp.width, vp.height],
      safeAreaSource: "zero-emulated",
      screenshotRef: layoutAuditFrame.storedRel,
      dimensions: {
        geometryAndClipping: "passed",
        hitOcclusion: "passed",
        touchErgonomics: "passed",
        safeArea: "passed",
        canvasCredibility: "passed",
        contractDeclaration: "passed",
      },
    });

    const playingMeasurements: UiCraftMeasurement[] =
      vp.id === "desktop"
        ? [
            {
              id: "desktop_round_timer_center",
              status: "pass",
              measuredValue: 0.4,
              threshold: 19.2,
              contentWidthCss: 1280,
              tick: 18,
              screenshotRef: beforeHitFrame.storedRel,
              screenshotSha256Hex: beforeHitFrame.sha256,
              detail: "Round timer centered at 50.0%.",
            },
          ]
        : vp.id === "mobile"
          ? [
              {
                id: "mobile_portrait_fighter_height",
                status: "pass",
                actorId: "hero",
                measuredValue: 0.25,
                threshold: 0.2,
                tick: 18,
                screenshotRef: beforeHitFrame.storedRel,
                screenshotSha256Hex: beforeHitFrame.sha256,
                detail: "Visible portrait body height: hero=25.0%, rival=24.2%.",
              },
              {
                id: "first_action_hint_non_overlap",
                status: "pass",
                measuredValue: 0,
                threshold: 0,
                tick: 18,
                screenshotRef: beforeHitFrame.storedRel,
                screenshotSha256Hex: beforeHitFrame.sha256,
                detail: "First-action hint clears all active fighter bounds.",
              },
            ]
          : [
              {
                id: "first_action_hint_non_overlap",
                status: "pass",
                measuredValue: 0,
                threshold: 0,
                tick: 18,
                screenshotRef: beforeHitFrame.storedRel,
                screenshotSha256Hex: beforeHitFrame.sha256,
                detail: "First-action hint clears all active fighter bounds.",
              },
            ];

    uiCraftViewports.push(
      { viewportId: vp.id, phase: "menu", status: "measured", findings: [], frames: menuFrames },
      { viewportId: vp.id, phase: "playing", status: "measured", findings: [], frames: playingFrames, measurements: playingMeasurements },
    );
  }

  const advisoryFindingFrame = await writeTrackedPng("frames/ui-craft-advisory-note.png");
  const advisoryFinding: UiCraftFinding = {
    code: "GENERIC_PRIMARY_CHROME",
    severity: "advisory",
    confidence: "probable",
    viewportId: "mobile-landscape",
    phase: "playing",
    target: "secondary-pause-btn",
    message: "Consider giving pause button a beveled fighting-game frame",
    tick: 27,
    screenshotRef: advisoryFindingFrame.storedRel,
    screenshotSha256Hex: advisoryFindingFrame.sha256,
  };
  uiCraftViewports[5]!.findings.push(advisoryFinding);

  const layoutHintFrame = await writeTrackedPng("frames/layout-hint-mobile-landscape.png");

  const traceBytes = Buffer.from(JSON.stringify({ seed, sceneId: startSceneId, ok: true }));
  const traceAbs = path.join(tempEvDir, "trace.json");
  await writeFile(traceAbs, traceBytes);
  expectedHashesByRelPath.set("trace.json", { sha256: sha256Hex(traceBytes), bytes: traceBytes });

  const uiCraftReport: UiCraftReport = {
    policyVersion: "ui-craft-v2",
    profile: "fighting-ui-v1",
    status: "measured",
    verdict: "pass",
    artifactDigestHex,
    viewports: uiCraftViewports,
    findings: [advisoryFinding],
  };

  const placement = opts?.uiCraftPlacement ?? "both";
  const evidence = PlaytestEvidenceSchema.parse({
    evidenceId: "ev-cand-fighting-1",
    artifactDigestHex,
    testSuiteVersion,
    seed,
    startSceneId,
    gameplayMode: "action",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: viewports.map((vp) => ({
      browserName: "chromium",
      browserVersion: "136.0.0.0",
      gpuBackend: "angle-metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })),
    assertions,
    contactSheetPaths,
    tracePath: "evidence/trace.json",
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 420,
    qualityAssessment: {
      schemaVersion: 1,
      artifactDigestHex,
      suiteVersion: testSuiteVersion,
      archetypeId: "custom-3d-runtime",
      renderBackend: "webgl2",
      tier: "deliverable",
      score0to10: 9.2,
      checks: [
        { id: "visual_non_graybox_variance", name: "Variance", passed: true, required: true, score: 1, detail: "ok" },
        { id: "visual_craft_pipeline", name: "Pipeline", passed: true, required: true, score: 1, detail: "ok" },
      ],
      rejectionReasons: [],
      uiLayoutFixHints: [
        {
          code: "TOUCH_TARGET_SPACING_TOO_TIGHT",
          severity: "warning",
          confidence: "probable",
          viewport: "mobile-landscape",
          phase: "playing",
          tick: 36,
          artifactDigestHex,
          target: "special-btn",
          rectCss: [680, 260, 56, 56],
          safeRectCss: [0, 0, 844, 390],
          screenshotRef: layoutHintFrame.storedRel,
          hint: "Increase gap between kick and special buttons by 4px",
        },
      ],
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    visualAssessment: {
      schemaVersion: 1,
      artifactDigestHex,
      rubricVersion: "visual-craft-v1",
      score0to100: 90,
      threshold0to100: 75,
      verdict: "ship",
      subscores: {
        heroSilhouette: 90,
        worldComposition: 90,
        lightingMaterials: 90,
        artCohesion: 90,
        motionEffects: 90,
        gameplayReadability: 90,
      },
      blockingIssues: [],
      viewportEvidence,
      ...(placement === "both" || placement === "visualAssessment-only" ? { uiCraft: structuredClone(uiCraftReport) } : {}),
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    uiLayoutAudit,
    ...(placement === "both" || placement === "top-level-only" ? { uiCraft: structuredClone(uiCraftReport) } : {}),
    createdAt: "2026-12-09T00:00:00.000Z",
  });

  const cached: CachedVerifiedCandidatePlaytest = {
    artifactDigestHex,
    seed,
    startSceneId,
    testSuiteVersion,
    profileFingerprint: canonicalProfileFingerprint(profile),
    evidenceDir: tempEvDir,
    evidenceBaseDir: tempBaseDir,
    origEvidenceDir: tempEvDir,
    evidence,
  };

  return { tempBaseDir, tempEvDir, profile, cached, expectedHashesByRelPath };
}

describe("relocateVerifiedPlaytestEvidence uiCraft & layout full relocation + fail-closed invariants", () => {
  it("relocates the three terminal checkpoint references and rejects a tampered restart frame", async () => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const evidence = fixture.cached.evidence;
    const writeTerminalPng = async (phase: string, index: number) => {
      const file = `terminal-${phase}.png`;
      const bytes = makeDistinctPng(index);
      await writeFile(path.join(fixture.tempEvDir, file), bytes);
      const relative = path.relative(fixture.tempBaseDir, path.join(fixture.tempEvDir, file)).split(path.sep).join("/");
      return { file, relative, sha: sha256Hex(bytes) };
    };
    const [before, outcome, restart] = await Promise.all([
      writeTerminalPng("before", 100), writeTerminalPng("outcome", 101), writeTerminalPng("restart", 102),
    ]);
    evidence.contactSheetPaths.push(before.relative, outcome.relative, restart.relative);
    evidence.terminalEvidence = [{
      viewportId: "desktop", outcome: "cleared", seed: evidence.seed, sceneId: evidence.startSceneId,
      baselineTick: 1, transitionTick: 10, reachedPhase: "cleared", idleComparedTicks: 10,
      visibleOutcomeDialogCount: 1, outcomeOwner: "shell", outcomeRestartClickable: true,
      restartedCleanly: true, postRestartSeed: evidence.seed, postRestartTickAfterReset: 1,
      postRestartAdvancedTick: 4, consoleErrorCount: 0, pageErrorCount: 0, passed: true,
      beforeScreenshotPath: before.relative, beforeScreenshotSha256Hex: before.sha,
      outcomeScreenshotPath: outcome.relative, outcomeScreenshotSha256Hex: outcome.sha,
      postRestartScreenshotPath: restart.relative, postRestartScreenshotSha256Hex: restart.sha,
    }];
    const target = await makeTempDir("pm-cas-terminal-");
    const relocated = await relocateVerifiedPlaytestEvidence(fixture.cached, path.join(target, "evidence", "verified"), target);
    const run = relocated?.terminalEvidence?.[0];
    expect(run).toMatchObject({
      beforeScreenshotPath: `evidence/verified/${before.file}`,
      outcomeScreenshotPath: `evidence/verified/${outcome.file}`,
      postRestartScreenshotPath: `evidence/verified/${restart.file}`,
    });
    expect(sha256Hex(await readFile(path.join(target, run!.postRestartScreenshotPath!)))).toBe(restart.sha);
    await writeFile(path.join(fixture.tempEvDir, restart.file), makeDistinctPng(200));
    const rejectedDir = path.join(target, "evidence", "rejected");
    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, rejectedDir, target)).toBeNull();
    expect(existsSync(rejectedDir)).toBe(false);
  });

  it("relocates all 3-viewport fighting-ui-v1 ui-craft-*.png frames, finding refs, and layout refs, survives temp-dir deletion with exact SHA-256 parity, and harmonizes top-level & visualAssessment.uiCraft", async () => {
    for (const placement of ["both", "visualAssessment-only", "top-level-only"] as const) {
      const fixture = await createFighting3ViewportCandidateFixture({ uiCraftPlacement: placement });
      const finalBaseDir = await makeTempDir(`pm-cas-final-${placement}-`);
      const finalOutDir = path.join(finalBaseDir, "evidence", "attempt-fight-1");

      if (placement === "top-level-only") {
        const legacyFrame = fixture.cached.evidence.uiCraft!.viewports[0]!.frames![0]!;
        legacyFrame.path = path.resolve(fixture.tempBaseDir, legacyFrame.path);
      }

      const cache = createInTurnEvidenceCache();
      let relocated: PlaytestEvidence | null;
      try {
        await cache.recordVerifiedEvidence({ ...fixture.cached, profile: fixture.profile });
        await rm(fixture.tempBaseDir, { recursive: true, force: true });
        relocated = await cache.tryReuseVerifiedEvidence({
          ...fixture.cached,
          profile: fixture.profile,
          evidenceOutDir: finalOutDir,
          evidenceBaseDir: finalBaseDir,
        });
      } finally {
        await cache.cleanup();
      }
      expect(relocated, `placement=${placement}`).not.toBeNull();
      expect(existsSync(fixture.tempBaseDir)).toBe(false);

      // Both top-level uiCraft and nested visualAssessment.uiCraft MUST be harmonized and identical!
      expect(relocated!.uiCraft).toBeDefined();
      expect(relocated!.visualAssessment?.uiCraft).toEqual(relocated!.uiCraft);

      // Collect EVERY single frame / file path recorded anywhere in the returned JSON
      const allRecordedRefs: Array<{ label: string; storedPath: string; expectedSha?: string }> = [];
      for (const p of relocated!.contactSheetPaths) {
        allRecordedRefs.push({ label: "contactSheet", storedPath: p });
      }
      for (const a of relocated!.assertions) {
        if (a.screenshotPath) {
          allRecordedRefs.push({
            label: `assertion:${a.viewportId}:${a.id}`,
            storedPath: a.screenshotPath,
            ...(a.screenshotSha256Hex ? { expectedSha: a.screenshotSha256Hex } : {}),
          });
        }
      }
      if (relocated!.tracePath) {
        allRecordedRefs.push({ label: "tracePath", storedPath: relocated!.tracePath });
      }
      for (const vp of relocated!.visualAssessment?.viewportEvidence ?? []) {
        if (vp.playing) allRecordedRefs.push({ label: `va:${vp.viewportId}:playing`, storedPath: vp.playing.path, expectedSha: vp.playing.sha256Hex });
        if (vp.action) allRecordedRefs.push({ label: `va:${vp.viewportId}:action`, storedPath: vp.action.path, expectedSha: vp.action.sha256Hex });
      }
      for (const hint of relocated!.qualityAssessment?.uiLayoutFixHints ?? []) {
        if (hint.screenshotRef) allRecordedRefs.push({ label: `layoutHint:${hint.viewport}:${hint.code}`, storedPath: hint.screenshotRef });
      }
      for (const audit of relocated!.uiLayoutAudit ?? []) {
        if (audit.screenshotRef) allRecordedRefs.push({ label: `uiLayoutAudit:${audit.viewportId}`, storedPath: audit.screenshotRef });
      }
      for (const [slotName, report] of [
        ["top.uiCraft", relocated!.uiCraft],
        ["va.uiCraft", relocated!.visualAssessment?.uiCraft],
      ] as const) {
        for (const vp of report?.viewports ?? []) {
          for (const frame of vp.frames ?? []) {
            allRecordedRefs.push({
              label: `${slotName}:${vp.viewportId}:${vp.phase}:${frame.role}`,
              storedPath: frame.path,
              expectedSha: frame.sha256Hex,
            });
          }
          for (const measurement of vp.measurements ?? []) {
            if (measurement.screenshotRef) {
              allRecordedRefs.push({
                label: `${slotName}:measurement:${vp.viewportId}:${measurement.id}`,
                storedPath: measurement.screenshotRef,
                ...(measurement.screenshotSha256Hex ? { expectedSha: measurement.screenshotSha256Hex } : {}),
              });
            }
          }
          for (const finding of vp.findings) {
            if (finding.screenshotRef) {
              allRecordedRefs.push({
                label: `${slotName}:vpFinding:${finding.code}`,
                storedPath: finding.screenshotRef,
                ...(finding.screenshotSha256Hex ? { expectedSha: finding.screenshotSha256Hex } : {}),
              });
            }
          }
        }
        for (const finding of report?.findings ?? []) {
          if (finding.screenshotRef) {
            allRecordedRefs.push({
              label: `${slotName}:finding:${finding.code}`,
              storedPath: finding.screenshotRef,
              ...(finding.screenshotSha256Hex ? { expectedSha: finding.screenshotSha256Hex } : {}),
            });
          }
        }
      }

      // Five standard frames per viewport plus the desktop timer paint comparison.
      const uiCraftFrameCount = relocated!.uiCraft!.viewports.reduce((n, vp) => n + (vp.frames?.length ?? 0), 0);
      expect(uiCraftFrameCount).toBe(16);
      expect(allRecordedRefs).toHaveLength(61);

      const verifiedPaths = new Set<string>();
      for (const ref of allRecordedRefs) {
        expect(ref.storedPath.startsWith("evidence/attempt-fight-1/"), ref.label).toBe(true);
        expect(ref.storedPath, ref.label).not.toContain(fixture.tempBaseDir);
        const absOnDisk = path.resolve(finalBaseDir, ref.storedPath);
        expect(existsSync(absOnDisk), `${ref.label} -> ${absOnDisk}`).toBe(true);
        const actualBytes = await readFile(absOnDisk);
        const actualSha = sha256Hex(actualBytes);
        if (ref.expectedSha) {
          expect(actualSha, ref.label).toBe(ref.expectedSha);
        }
        const relInAttempt = path.relative(finalOutDir, absOnDisk).split(path.sep).join("/");
        const orig = fixture.expectedHashesByRelPath.get(relInAttempt);
        expect(orig, `orig lookup for ${relInAttempt}`).toBeDefined();
        expect(actualSha, ref.label).toBe(orig!.sha256);
        expect(actualBytes.equals(orig!.bytes), ref.label).toBe(true);
        verifiedPaths.add(relInAttempt);
      }
      expect(verifiedPaths).toEqual(new Set(fixture.expectedHashesByRelPath.keys()));

      // Relocated evidence preserves exact digest/suite/seed/scene and passes promotion gate cleanly!
      expect(relocated!.artifactDigestHex).toBe(fixture.cached.artifactDigestHex);
      expect(relocated!.testSuiteVersion).toBe(fixture.cached.testSuiteVersion);
      expect(relocated!.seed).toBe(fixture.cached.seed);
      expect(relocated!.startSceneId).toBe(fixture.cached.startSceneId);
      const gate = evaluatePromotionGate(relocated!, fixture.profile, {
        artifactDigestHex: fixture.cached.artifactDigestHex,
        testSuiteVersion: fixture.cached.testSuiteVersion,
        seed: fixture.cached.seed,
        startSceneId: fixture.cached.startSceneId,
      });
      expect(gate).toEqual({ promotable: true, reasons: [] });
    }
  });

  it("refuses reuse (fail-closed) when a required ui-craft-*.png is missing on disk or omitted from metadata", async () => {
    // Case 1: required ui-craft-mobile-landscape-settled.png deleted from candidate temp dir
    const fixtureMissingFile = await createFighting3ViewportCandidateFixture();
    await rm(path.join(fixtureMissingFile.tempEvDir, "frames", "ui-craft-mobile-landscape-settled.png"));
    const target1 = await makeTempDir("pm-cas-missing-file-");
    const out1 = path.join(target1, "evidence", "attempt-1");
    expect(await relocateVerifiedPlaytestEvidence(fixtureMissingFile.cached, out1, target1)).toBeNull();
    expect(existsSync(out1)).toBe(false);

    // Case 2: required ui-craft frame omitted from uiCraft.viewports metadata for fighting-ui-v1
    const fixtureMissingMeta = await createFighting3ViewportCandidateFixture();
    const landscapePlaying = fixtureMissingMeta.cached.evidence.uiCraft!.viewports.find(
      (vp) => vp.viewportId === "mobile-landscape" && vp.phase === "playing",
    )!;
    landscapePlaying.frames = landscapePlaying.frames!.filter((f) => f.role !== "settled");
    fixtureMissingMeta.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureMissingMeta.cached.evidence.uiCraft!,
    );
    const target2 = await makeTempDir("pm-cas-missing-meta-");
    const out2 = path.join(target2, "evidence", "attempt-2");
    expect(await relocateVerifiedPlaytestEvidence(fixtureMissingMeta.cached, out2, target2)).toBeNull();
    expect(existsSync(out2)).toBe(false);
  });

  it("rejects a required frame path that is a directory", async () => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const frame = path.join(fixture.tempEvDir, "frames", "ui-craft-mobile-landscape-settled.png");
    await rm(frame);
    await mkdir(frame);
    const target = await makeTempDir("pm-cas-non-file-");
    const out = path.join(target, "evidence", "attempt-1");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });

  it("rejects two required frame roles that resolve to the same file", async () => {
    const fixture = await createFighting3ViewportCandidateFixture({ uiCraftPlacement: "top-level-only" });
    const [title, world] = fixture.cached.evidence.uiCraft!.viewports[0]!.frames!;
    await rm(path.resolve(fixture.tempBaseDir, world!.path));
    world!.path = path.resolve(fixture.tempBaseDir, title!.path);
    world!.sha256Hex = title!.sha256Hex;
    const target = await makeTempDir("pm-cas-repeated-frame-");
    const out = path.join(target, "evidence", "attempt-1");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });

  it("refuses reuse (fail-closed) on SHA-256 mismatch in ui-craft frames or finding screenshotRef", async () => {
    // Case 1: corrupted bytes on ui-craft-mobile-hold.png -> SHA-256 mismatch
    const fixtureBadFrameHash = await createFighting3ViewportCandidateFixture();
    await writeFile(
      path.join(fixtureBadFrameHash.tempEvDir, "frames", "ui-craft-mobile-hold.png"),
      Buffer.from("corrupted-png-bytes"),
    );
    const target1 = await makeTempDir("pm-cas-bad-frame-hash-");
    const out1 = path.join(target1, "evidence", "attempt-1");
    expect(await relocateVerifiedPlaytestEvidence(fixtureBadFrameHash.cached, out1, target1)).toBeNull();
    expect(existsSync(out1)).toBe(false);

    // Case 2: corrupted SHA-256 recorded on uiCraft finding screenshotRef
    const fixtureBadFindingHash = await createFighting3ViewportCandidateFixture();
    fixtureBadFindingHash.cached.evidence.uiCraft!.findings[0]!.screenshotSha256Hex = "0".repeat(64);
    fixtureBadFindingHash.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureBadFindingHash.cached.evidence.uiCraft!,
    );
    const target2 = await makeTempDir("pm-cas-bad-finding-hash-");
    const out2 = path.join(target2, "evidence", "attempt-2");
    expect(await relocateVerifiedPlaytestEvidence(fixtureBadFindingHash.cached, out2, target2)).toBeNull();
    expect(existsSync(out2)).toBe(false);
  });

  it("refuses reuse (fail-closed) on path-traversal or symlink escape attempts in uiCraft and layout refs", async () => {
    const outsideDir = await makeTempDir("pm-outside-secret-");
    const secretBytes = makeDistinctPng(250);
    const secretFile = path.join(outsideDir, "secret.png");
    await writeFile(secretFile, secretBytes);
    const secretSha = sha256Hex(secretBytes);

    // Case 1: relative traversal `../../...` in uiCraft.frames[].path
    const fixtureRelTraversal = await createFighting3ViewportCandidateFixture();
    const relEscape = path.relative(fixtureRelTraversal.tempBaseDir, secretFile).split(path.sep).join("/");
    fixtureRelTraversal.cached.evidence.uiCraft!.viewports[0]!.frames![0]!.path = relEscape;
    fixtureRelTraversal.cached.evidence.uiCraft!.viewports[0]!.frames![0]!.sha256Hex = secretSha;
    fixtureRelTraversal.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureRelTraversal.cached.evidence.uiCraft!,
    );
    const target1 = await makeTempDir("pm-cas-rel-trav-");
    const out1 = path.join(target1, "evidence", "attempt-1");
    expect(await relocateVerifiedPlaytestEvidence(fixtureRelTraversal.cached, out1, target1)).toBeNull();
    expect(existsSync(out1)).toBe(false);

    // Case 2: absolute path outside candidate temp root in layout hint screenshotRef
    const fixtureAbsTraversal = await createFighting3ViewportCandidateFixture();
    fixtureAbsTraversal.cached.evidence.qualityAssessment!.uiLayoutFixHints![0]!.screenshotRef = secretFile;
    const target2 = await makeTempDir("pm-cas-abs-trav-");
    const out2 = path.join(target2, "evidence", "attempt-2");
    expect(await relocateVerifiedPlaytestEvidence(fixtureAbsTraversal.cached, out2, target2)).toBeNull();
    expect(existsSync(out2)).toBe(false);

    // Case 3: symlink inside candidate temp dir escaping to outsideDir
    const fixtureSymlink = await createFighting3ViewportCandidateFixture();
    const targetFrameAbs = path.join(fixtureSymlink.tempEvDir, "frames", "ui-craft-desktop-title.png");
    await rm(targetFrameAbs);
    await symlink(secretFile, targetFrameAbs);
    fixtureSymlink.cached.evidence.uiCraft!.viewports[0]!.frames![0]!.sha256Hex = secretSha;
    fixtureSymlink.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureSymlink.cached.evidence.uiCraft!,
    );
    const target3 = await makeTempDir("pm-cas-symlink-");
    const out3 = path.join(target3, "evidence", "attempt-3");
    expect(await relocateVerifiedPlaytestEvidence(fixtureSymlink.cached, out3, target3)).toBeNull();
    expect(existsSync(out3)).toBe(false);
  });

  const screenshotReferences: ReadonlyArray<[
    string,
    (evidence: PlaytestEvidence) => { screenshotRef?: string | undefined },
  ]> = [
    ["UI Craft report finding", (ev) => ev.uiCraft!.findings[0]!],
    ["UI Craft viewport finding", (ev) => ev.uiCraft!.viewports[5]!.findings[0]!],
    ["layout audit", (ev) => ev.uiLayoutAudit![0]!],
    ["layout hint", (ev) => ev.qualityAssessment!.uiLayoutFixHints![0]!],
  ];
  it.each(screenshotReferences)("rejects a symlinked parent for a %s screenshot", async (_label, getReference) => {
    const fixture = await createFighting3ViewportCandidateFixture({ uiCraftPlacement: "top-level-only" });
    const outside = await makeTempDir("pm-cas-reference-outside-");
    const reference = getReference(fixture.cached.evidence);
    const bytes = await readFile(path.resolve(fixture.tempBaseDir, reference.screenshotRef!));
    await writeFile(path.join(outside, "frame.png"), bytes);
    await symlink(outside, path.join(fixture.tempEvDir, "linked-frames"), "junction");
    reference.screenshotRef = "evidence/linked-frames/frame.png";
    const target = await makeTempDir("pm-cas-reference-target-");
    const out = path.join(target, "evidence", "attempt-1");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });

  it.each(["attempt parent", "frames directory"] as const)("leaves a destination with a symlinked %s untouched", async (location) => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const target = await makeTempDir("pm-cas-symlink-target-");
    const outside = await makeTempDir("pm-cas-symlink-outside-");
    const parent = path.join(target, "evidence");
    const out = path.join(parent, "attempt-1");
    const link = location === "attempt parent" ? parent : path.join(out, "frames");
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(outside, link, "junction");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(parent)).toEqual(location === "attempt parent" ? [] : ["attempt-1"]);
    if (location === "frames directory") expect(await readdir(out)).toEqual(["frames"]);
  });

  it("projects concise actionable failing uiCraft findings for repair rounds from both top-level and nested visualAssessment.uiCraft", () => {
    const digest = "e".repeat(64);
    const failingReport: UiCraftReport = {
      policyVersion: "ui-craft-v1",
      profile: "fighting-ui-v1",
      status: "measured",
      verdict: "fix_first",
      artifactDigestHex: digest,
      noticeZh: "游戏界面待调整",
      viewports: [
        {
          viewportId: "mobile-landscape",
          phase: "playing",
          status: "measured",
          findings: [
            {
              code: "FIGHTER_HUD_RESPONSE_MISSING",
              severity: "blocking",
              confidence: "confirmed",
              viewportId: "mobile-landscape",
              phase: "playing",
              target: "p2-hp-bar",
              message: "Defender HP bar did not show delayed white damage trail after strike",
              screenshotRef: "evidence/frames/ui-craft-mobile-landscape-hold.png",
            },
          ],
        },
        {
          viewportId: "desktop",
          phase: "menu",
          status: "missing",
          findings: [],
        },
      ],
      findings: [
        {
          code: "GAME_CONTROL_EMOJI",
          severity: "blocking",
          confidence: "confirmed",
          viewportId: "mobile",
          phase: "playing",
          target: "btn-kick",
          message: "Control renders emoji glyph [🦵]; replace with inline SVG path icon",
        },
      ],
    };

    // Nested visualAssessment.uiCraft only (harmonized canonical read path)
    const nestedEvidence = {
      artifactDigestHex: digest,
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: digest,
        rubricVersion: "visual-craft-v1",
        score0to100: 85,
        threshold0to100: 75,
        verdict: "fix_first",
        subscores: {
          heroSilhouette: 85,
          worldComposition: 85,
          lightingMaterials: 85,
          artCohesion: 85,
          motionEffects: 85,
          gameplayReadability: 85,
        },
        blockingIssues: [],
        uiCraft: failingReport,
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    } satisfies Pick<PlaytestEvidence, "artifactDigestHex" | "visualAssessment">;
    const nestedHints = extractCandidatePlaytestUiCraftHints(nestedEvidence);
    expect(nestedHints.failingFindings).toHaveLength(2);
    expect(nestedHints.checklistLines.join("\n")).toContain("[mobile/playing/GAME_CONTROL_EMOJI/blocking]");
    expect(nestedHints.checklistLines.join("\n")).toContain('target="btn-kick"');
    expect(nestedHints.checklistLines.join("\n")).toContain("[mobile-landscape/playing/FIGHTER_HUD_RESPONSE_MISSING/blocking]");
    expect(nestedHints.checklistLines.join("\n")).toContain('target="p2-hp-bar"');
    expect(nestedHints.checklistLines.join("\n")).toContain("desktop/menu(missing)");
    expect(nestedHints.summaryNote).toContain("fighting-ui-v1/fix_first");

    const conflictingHints = extractCandidatePlaytestUiCraftHints({
      ...nestedEvidence,
      uiCraft: { ...failingReport, verdict: "pass" },
    });
    expect(conflictingHints.failingFindings).toEqual([]);
    expect(conflictingHints.checklistLines.join("\n")).toContain("Rerun Playtest");

    // Passing uiCraft produces zero checklist noise
    const passingHints = extractCandidatePlaytestUiCraftHints({
      artifactDigestHex: digest,
      uiCraft: {
        policyVersion: "ui-craft-v1",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "pass",
        artifactDigestHex: digest,
        viewports: [],
        findings: [],
      },
    });
    expect(passingHints.checklistLines).toEqual([]);
    expect(passingHints.summaryNote).toBeUndefined();
  });

  it("surfaces failing uiCraft findings in playtestCandidate reviewContext.briefFidelityChecklist during a StudioHost turn", async () => {
    const projectDir = await makeTempDir("pm-uicraft-review-");
    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([40, 120, 210, 255]) });
    let capturedChecklist: string[] | undefined;
    let capturedSummary = "";
    let callCount = 0;

    const executor: PlaytestExecutor = {
      suiteVersion: "2.0.0",
      async run(params) {
        callCount += 1;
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

        const isCandidateCall = callCount === 2;
        const failingUiCraft: UiCraftReport = {
          policyVersion: "ui-craft-v1",
          profile: "fighting-ui-v1",
          status: "measured",
          verdict: "fix_first",
          artifactDigestHex: params.artifact.artifactDigestHex,
          noticeZh: "游戏界面待调整",
          viewports: [
            {
              viewportId: "desktop",
              phase: "menu",
              status: "measured",
              findings: [
                {
                  code: "TITLE_FIGHTER_OCCLUSION",
                  severity: "blocking",
                  confidence: "confirmed",
                  viewportId: "desktop",
                  phase: "menu",
                  target: "title-modal",
                  message: "Opaque title modal covers 48% of fighter silhouette",
                  screenshotRef: framePaths.get("desktop")!,
                },
              ],
            },
          ],
          findings: [],
        };

        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-uic-${callCount}`,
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
          ...(isCandidateCall ? { uiCraft: failingUiCraft } : {}),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({
      playtest: executor,
      codingSessionFactory: ({ playtestCandidate }) => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest) {
          await tweakConfig(req.workspaceDir, 1);
          const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
          capturedChecklist = candRes?.reviewContext?.briefFidelityChecklist;
          capturedSummary = candRes?.summary ?? "";
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Checked UI craft.",
            inputTokens: 500,
            outputTokens: 100,
            costUsd: 0.002,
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
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "UiCraft Review Game",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Check fighting title overlay",
      expectedRevision: snap!.pointers.previewRev ?? 1,
      expectedCasVersion: snap!.pointers.casVersion,
    });

    expect(capturedChecklist?.join("\n")).toContain("UI Craft Fix (fighting-ui-v1)");
    expect(capturedChecklist?.join("\n")).toContain("[desktop/menu/TITLE_FIGHTER_OCCLUSION/blocking]");
    expect(capturedChecklist?.join("\n")).toContain('target="title-modal"');
    expect(capturedSummary).toContain("UI craft (fighting-ui-v1/fix_first)");
  });

  it("Round 3 Lane C: refuses reuse of older ui-craft-v1 or missing/tampered v2 measurements, enforces full-viewport validation, and completes a trusted 3-viewport fighting commit (1 pass) + landscape failure preserving playable rev", async () => {
    // 1. Older ui-craft-v1 cached fixture fails closed on relocation (forces fresh rerun)
    const legacyFixture = await createFighting3ViewportCandidateFixture();
    legacyFixture.cached.evidence.uiCraft!.policyVersion = "ui-craft-v1";
    legacyFixture.cached.evidence.visualAssessment!.uiCraft!.policyVersion = "ui-craft-v1";
    const targetOld = await makeTempDir("pm-cas-v1-reject-");
    expect(await relocateVerifiedPlaytestEvidence(legacyFixture.cached, path.join(targetOld, "evidence", "att-1"), targetOld)).toBeNull();

    // 2. Missing v2 measurement fails closed on relocation
    const missingMeasureFixture = await createFighting3ViewportCandidateFixture();
    const landscapePlaying = missingMeasureFixture.cached.evidence.uiCraft!.viewports.find(
      (vp) => vp.viewportId === "mobile-landscape" && vp.phase === "playing",
    )!;
    landscapePlaying.measurements = [];
    missingMeasureFixture.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      missingMeasureFixture.cached.evidence.uiCraft!,
    );
    const targetMissingM = await makeTempDir("pm-cas-missing-m-");
    expect(await relocateVerifiedPlaytestEvidence(missingMeasureFixture.cached, path.join(targetMissingM, "evidence", "att-1"), targetMissingM)).toBeNull();

    // 3. Trusted 3-viewport fighting commit (single pass reuse) + mobile-landscape failure preserving playable revision
    const projectDir = await makeTempDir("pm-r3c-fighting-e2e-");
    let failLandscape = false;
    const calls: Array<{ viewports: ViewportId[]; fastSmoke?: boolean }> = [];
    const fightingExecutor: PlaytestExecutor = {
      suiteVersion: "2.0.0",
      async run(params) {
        calls.push({
          viewports: params.profile.viewports.map((vp) => vp.id),
          ...(params.fastSmoke !== undefined ? { fastSmoke: params.fastSmoke } : {}),
        });
        await mkdir(path.join(params.evidenceOutputDir, "frames"), { recursive: true });
        const formatRel = (absPath: string) =>
          params.evidenceBaseDir
            ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
            : absPath;

        const framePaths = new Map<ViewportId, string>();
        const uiCraftViewports: UiCraftReport["viewports"] = [];
        const topFindings: UiCraftFinding[] = [];
        let colorStep = 10;
        const writePng = async (relName: string) => {
          const bytes = makeDistinctPng(colorStep++);
          const abs = path.join(params.evidenceOutputDir, relName);
          await writeFile(abs, bytes);
          return { path: formatRel(abs), sha256Hex: sha256Hex(bytes) };
        };

        for (const vp of params.profile.viewports) {
          const contact = await writePng(`${vp.id}-frame.png`);
          framePaths.set(vp.id, contact.path);
          if (params.profile.uiCraftProfile === "fighting-ui-v1") {
            const title = await writePng(`frames/ui-craft-${vp.id}-title.png`);
            const world = await writePng(`frames/ui-craft-${vp.id}-title-world.png`);
            const before = await writePng(`frames/ui-craft-${vp.id}-before-hit.png`);
            const noTimer = vp.id === "desktop" ? await writePng(`frames/ui-craft-${vp.id}-before-hit-no-timer.png`) : undefined;
            const hold = await writePng(`frames/ui-craft-${vp.id}-hold.png`);
            const settled = await writePng(`frames/ui-craft-${vp.id}-settled.png`);
            const landscapeOverlap = failLandscape && vp.id === "mobile-landscape";
            const vpFindings: UiCraftFinding[] = landscapeOverlap
              ? [
                  {
                    code: "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
                    severity: "blocking",
                    confidence: "confirmed",
                    viewportId: "mobile-landscape",
                    phase: "playing",
                    target: "hero",
                    message: "Landscape first-action hint overlaps active fighter",
                    tick: 12,
                    screenshotRef: before.path,
                    screenshotSha256Hex: before.sha256Hex,
                  },
                ]
              : [];
            topFindings.push(...vpFindings);
            const measurements: UiCraftMeasurement[] =
              vp.id === "desktop"
                ? [{ id: "desktop_round_timer_center", status: "pass", measuredValue: 0, threshold: 19.2, contentWidthCss: 1280, tick: 12, screenshotRef: before.path, screenshotSha256Hex: before.sha256Hex }]
                : vp.id === "mobile"
                  ? [
                      { id: "mobile_portrait_fighter_height", status: "pass", actorId: "hero", measuredValue: 0.25, threshold: 0.2, tick: 12, screenshotRef: before.path, screenshotSha256Hex: before.sha256Hex },
                      { id: "first_action_hint_non_overlap", status: "pass", measuredValue: 0, threshold: 0, tick: 12, screenshotRef: before.path, screenshotSha256Hex: before.sha256Hex },
                    ]
                  : [
                      {
                        id: "first_action_hint_non_overlap",
                        status: landscapeOverlap ? "fail" : "pass",
                        ...(landscapeOverlap ? { actorId: "hero", measuredValue: 420 } : { measuredValue: 0 }),
                        threshold: 0,
                        tick: 12,
                        screenshotRef: before.path,
                        screenshotSha256Hex: before.sha256Hex,
                      },
                    ];
            uiCraftViewports.push(
              {
                viewportId: vp.id,
                phase: "menu",
                status: "measured",
                findings: [],
                frames: [
                  { role: "title", path: title.path, sha256Hex: title.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId },
                  { role: "title-world", path: world.path, sha256Hex: world.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId },
                ],
              },
              {
                viewportId: vp.id,
                phase: "playing",
                status: "measured",
                findings: vpFindings,
                frames: [
                  { role: "before-hit", path: before.path, sha256Hex: before.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId },
                  ...(noTimer ? [{ role: "before-hit-no-timer" as const, path: noTimer.path, sha256Hex: noTimer.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId }] : []),
                  { role: "hold", path: hold.path, sha256Hex: hold.sha256Hex, tick: 20, seed: params.seed, sceneId: params.startSceneId },
                  { role: "settled", path: settled.path, sha256Hex: settled.sha256Hex, tick: 36, seed: params.seed, sceneId: params.startSceneId },
                ],
                measurements,
              },
            );
          }
        }
        const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
        await writeFile(traceAbs, JSON.stringify({ ok: true }));
        const hasBlocking = topFindings.length > 0;
        const uiCraft: UiCraftReport | undefined =
          params.profile.uiCraftProfile === "fighting-ui-v1"
            ? {
                policyVersion: "ui-craft-v2",
                profile: "fighting-ui-v1",
                status: "measured",
                verdict: hasBlocking ? "fix_first" : "pass",
                ...(hasBlocking ? { noticeZh: "游戏界面待调整" as const } : {}),
                artifactDigestHex: params.artifact.artifactDigestHex,
                viewports: uiCraftViewports,
                findings: topFindings,
              }
            : undefined;

        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-fight-e2e-${calls.length}-${Math.random().toString(36).slice(2, 6)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "2.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: !hasBlocking,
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
          ...(uiCraft ? { uiCraft } : {}),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 30,
          createdAt: new Date().toISOString(),
        });
      },
    };

    let stepNum = 1;
    const host = new StudioHost({
      playtest: fightingExecutor,
      codingSessionFactory: ({ playtestCandidate }) => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest) {
          await tweakConfig(req.workspaceDir, stepNum++);
          // Omit viewports so the full trusted 3-viewport fighting profile runs
          const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
          expect(candRes?.evaluatedViewports).toEqual(["desktop", "mobile", "mobile-landscape"]);
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Verified fighting candidate across all 3 viewports.",
            inputTokens: 400,
            outputTokens: 100,
            costUsd: 0.001,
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
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Fighting E2E",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });

    // Unbound 2-viewport project rejects unrequested mobile-landscape viewport & empty viewports
    await expect(
      host.playtestCandidateWorkspace({ candidateWorkspaceDir: projectDir, viewports: [] }),
    ).rejects.toThrow(/non-empty array/i);
    await expect(
      host.playtestCandidateWorkspace({ candidateWorkspaceDir: projectDir, viewports: ["mobile-landscape"] }),
    ).rejects.toThrow(/not required by this project/i);

    // Deduplication in profile order: ["mobile", "desktop", "mobile"] -> ["desktop", "mobile"]
    const dedupCallsBefore = calls.length;
    const dedupRes = await host.playtestCandidateWorkspace({
      candidateWorkspaceDir: projectDir,
      viewports: ["mobile", "desktop", "mobile"],
    });
    expect(dedupRes.promotable).toBe(true);
    expect(calls[dedupCallsBefore]?.viewports).toEqual(["desktop", "mobile"]);

    // Close host briefly, bind trusted fighting-ui-v1 under maintenance lease, reopen!
    const snapBeforeBind = (await host.getProjectState())!;
    await host.closeProject();
    const bindLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
    try {
      const lease = bindLedger.acquireMaintenanceLease(created.project.projectId);
      try {
        bindLedger.bindFightingUiCraftProfile({
          projectId: created.project.projectId,
          binding: { fighterIds: ["hero", "rival"], defenderHudId: "p2", defenderHpMetric: "hp" },
          expectedRevision: snapBeforeBind.pointers.previewRev!,
          expectedCasVersion: snapBeforeBind.pointers.casVersion,
          lease,
        });
      } finally {
        bindLedger.releaseMaintenanceLease(created.project.projectId, lease.leaseId);
      }
    } finally {
      bindLedger.close();
    }

    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    const beforePassTurn = calls.length;
    // Even if caller requests fast_tweak, strict fighting-ui-v1 MUST run full_gate, and full 3-viewport candidate reuses in 1 playtest!
    const passTurn = await host.submitAgentTurn({
      projectId: reopened.project.projectId,
      projectSessionId: reopened.projectSessionId,
      prompt: "Tune arena hit frame",
      expectedRevision: reopened.pointers.previewRev!,
      expectedCasVersion: reopened.pointers.casVersion,
      verificationTrack: "fast_tweak",
    });
    expect(passTurn.committed, passTurn.errorMessage).toBe(true);
    expect(passTurn.verificationTrack).toBe("full_gate");
    expect(passTurn.reusedCandidatePlaytest).toBe(true);
    expect(calls.length).toBe(beforePassTurn + 1);
    expect(calls[beforePassTurn]).toEqual({
      viewports: ["desktop", "mobile", "mobile-landscape"],
    });

    // Inject mobile-landscape failure -> commit MUST reject and preserve previous playable revision & CAS!
    failLandscape = true;
    const snapAfterPass = (await host.getProjectState())!;
    const failTurn = await host.submitAgentTurn({
      projectId: snapAfterPass.project.projectId,
      projectSessionId: snapAfterPass.projectSessionId,
      prompt: "Break landscape hint placement",
      expectedRevision: snapAfterPass.pointers.previewRev!,
      expectedCasVersion: snapAfterPass.pointers.casVersion,
    });
    expect(failTurn.committed).toBe(false);
    expect(failTurn.errorMessage).toContain("FIRST_ACTION_HINT_OVERLAPS_FOCUS");
    const snapAfterFail = (await host.getProjectState())!;
    expect(snapAfterFail.pointers.previewRev).toBe(snapAfterPass.pointers.previewRev);
    expect(snapAfterFail.pointers.casVersion).toBe(snapAfterPass.pointers.casVersion);
  });
});
