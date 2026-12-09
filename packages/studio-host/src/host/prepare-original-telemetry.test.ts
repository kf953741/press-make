import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  type CodingSession,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { StudioHost } from "../host.js";
import {
  clearFirstPlayableTimelineHistoryForTest,
  getFirstPlayableTimelineByTurnToken,
} from "./turn-helpers/agent-turn.js";
import { PrepareOriginalTelemetryStore, telemetryCorrelationId } from "./prepare-original-telemetry.js";

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];
const stores: PrepareOriginalTelemetryStore[] = [];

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
    modelId: "mock-director",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makeStubPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([40, 180, 255, 255]) });
  return {
    suiteVersion: "2.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-prep-tel-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "generic-interactive",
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
}

function makeBriefJson(title: string, dimension: "2d" | "3d" = "3d"): string {
  return JSON.stringify({
    expandedPrompt: `${title} 首版玩法：玩家立即控制主角并体验明确反馈与重开循环。`,
    direction: {
      title,
      dimension,
      gameplay: "other",
      playerAction: "steer and boost",
      outcome: "finish lap",
      requirements: [],
      references: [],
      directorSpec: {
        openingShot: "Crisp start grid framing",
        paletteAndLighting: "Daylight track",
      },
    },
  });
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (stores.length > 0) {
    stores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("prepare-original-telemetry — persistent app-data stage timing, failure taxonomy, crash recovery & project linking", () => {
  it("records per-stage monotonic timings in app-data DB without prompts/secrets/paths, links to the created project ledger, and correlates first execute turn independently", async () => {
    const appDataDir = await makeTempDir("pm-prep-appdata-");
    const prevProjectDir = await makeTempDir("pm-prep-prev-proj-");
    const newProjectDir = await makeTempDir("pm-prep-new-proj-");
    const secretPrompt = "制作超机密 F1 3D 竞速游戏 TOKEN_SHOULD_NEVER_BE_LOGGED_9981";
    let capturedFirstExecuteAttemptId: string | undefined;

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      prepareTelemetryDir: appDataDir,
      codingSessionFactory: (): CodingSession => ({
        adapterKind: "acp-cli",
        async run(req, onEvent) {
          if (req.mode === "text") {
            const payload = makeBriefJson("极速弯道", "3d");
            await new Promise((r) => setTimeout(r, 15));
            onEvent?.({
              type: "assistant_delta",
              attemptId: req.attemptId,
              text: payload.slice(0, 20),
              timestamp: new Date().toISOString(),
            });
            await new Promise((r) => setTimeout(r, 10));
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: payload,
              inputTokens: 100,
              outputTokens: 200,
              costUsd: 0.01,
              provider: "antigravity",
              modelId: "gemini-4-neon",
              snapshot: makeMockSnapshot(),
            };
          }
          capturedFirstExecuteAttemptId = req.attemptId;
          throw new Error("Stop after capturing first execute attemptId");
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

    // Open an existing unrelated project first to prove prepare-original NEVER misattributes to it!
    const prevProject = await host.createProject({
      targetDir: prevProjectDir,
      name: "Unrelated Previous Project",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });

    const prepared = await host.enhancePrompt(
      { prompt: secretPrompt, scope: "prepare-original", requestId: "req-f1-prep-1" },
      { turnToken: "tok-prep-1" },
    );
    expect(prepared.preparationId).toBeTruthy();

    // Previous active project ledger MUST have ZERO prepare-original records!
    expect(host.getProjectPrepareOriginalTelemetry(prevProject.project.projectId)).toEqual([]);

    // App-data telemetry has full monotonic stage timings and ZERO prompt/secret/staging path
    const runs = host.listPrepareOriginalTelemetry(10);
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.status).toBe("succeeded");
    expect(run.requestId).toBe(telemetryCorrelationId("req-f1-prep-1"));
    expect(run.preparationId).toBe(prepared.preparationId);
    expect(run.turnToken).toBe(telemetryCorrelationId("tok-prep-1"));
    expect(run.providerKind).toBe("acp-cli");
    expect(run.provider).toBe("antigravity");
    expect(run.modelId).toBe(telemetryCorrelationId("gemini-4-neon"));
    expect(run.resolvedEngineId).toBe("three-3d");
    expect(run.linkedProjectId).toBeNull();
    expect(run.timingsMs.serviceEntryMs).toBeGreaterThanOrEqual(0);
    expect(run.timingsMs.providerFirstChunkMs).toBeGreaterThanOrEqual(10);
    expect(run.timingsMs.providerSettleMs).toBeGreaterThanOrEqual(run.timingsMs.providerFirstChunkMs!);
    expect(run.timingsMs.enhanceParseMs).toBeGreaterThanOrEqual(0);
    expect(run.timingsMs.cleanupMs).toBeGreaterThanOrEqual(0);
    expect(run.timingsMs.briefInterpretMs).toBeGreaterThanOrEqual(0);
    expect(run.timingsMs.preparationRegisterMs).toBeGreaterThanOrEqual(0);
    expect(run.timingsMs.totalMs).toBeGreaterThanOrEqual(run.timingsMs.providerSettleMs!);

    // Create project from preparationId -> links strictly once to the new project ledger!
    const createReq = {
      targetDir: newProjectDir,
      name: "极速弯道",
      engineId: "three-3d" as const,
      skeletonId: "blank",
      initialPrompt: secretPrompt,
      preparationId: prepared.preparationId!,
      autoBootstrapV1: false,
    };
    const created = await host.createProject(createReq);
    // Re-calling createProject (idempotent recovery / cache hit) MUST NOT create duplicate records!
    const recovered = await host.createProject(createReq);
    expect(recovered.project.projectId).toBe(created.project.projectId);
    const otherPreparation = await host.enhancePrompt({
      prompt: secretPrompt, scope: "prepare-original", requestId: "same-prompt-new-run",
    });
    await host.createProject({ ...createReq, preparationId: otherPreparation.preparationId! });
    expect(host.listPrepareOriginalTelemetry().find((row) =>
      row.preparationId === otherPreparation.preparationId)?.linkedProjectId).toBeNull();

    const linkedRecords = host.getProjectPrepareOriginalTelemetry(created.project.projectId);
    expect(linkedRecords).toHaveLength(1);
    expect(linkedRecords[0]!.preparationId).toBe(prepared.preparationId);
    expect(linkedRecords[0]!.operationId).toBe(run.operationId);
    expect(linkedRecords[0]!.firstAttemptId).toBeUndefined();

    // First execute turn gets a brand-new independent attemptId correlated onto the linked record
    await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: created.pointers.casVersion,
      prompt: secretPrompt,
    });
    expect(capturedFirstExecuteAttemptId).toBeTruthy();
    expect(capturedFirstExecuteAttemptId).not.toBe(run.enhanceAttemptId);

    const afterTurnLedger = host.getProjectPrepareOriginalTelemetry(created.project.projectId);
    expect(afterTurnLedger).toHaveLength(1);
    expect(afterTurnLedger[0]!.firstAttemptId).toBe(capturedFirstExecuteAttemptId);

    const afterTurnAppData = host.listPrepareOriginalTelemetry(10).find((row) => row.operationId === run.operationId)!;
    expect(afterTurnAppData.linkedProjectId).toBe(created.project.projectId);
    expect(afterTurnAppData.firstTurnAttemptId).toBe(capturedFirstExecuteAttemptId);

    // Inspect raw SQLite rows in BOTH app-data DB and project ledger DB: ZERO prompt, ZERO staging paths!
    for (const dbFile of [
      path.join(appDataDir, "prepare-original-telemetry.sqlite"),
      path.join(newProjectDir, ".pressmake", "ledger.sqlite"),
    ]) {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const tableName = dbFile.includes("ledger.sqlite")
          ? "prepare_original_telemetry"
          : "prepare_original_runs";
        const rows = db.prepare(`SELECT * FROM ${tableName}`).all();
        const serialized = JSON.stringify(rows);
        expect(serialized).not.toContain("TOKEN_SHOULD_NEVER_BE_LOGGED_9981");
        expect(serialized).not.toContain("pressmake-enhance-");
        expect(serialized).not.toContain(os.tmpdir());
      } finally {
        db.close();
      }
    }
  });

  it("classifies user_cancelled, provider_error, parse_error, system_cleanup_error, and reconciles crashed process started rows as incomplete", async () => {
    const appDataDir = await makeTempDir("pm-prep-failures-");
    let mode: "cancel" | "provider-error" | "parse-error" | "ok" = "cancel";
    let failCleanup = false;

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      prepareTelemetryDir: appDataDir,
      prepareTelemetryCleanupFn: async (tmpRoot) => {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        if (failCleanup) {
          throw new Error(`EPERM cleaning ${tmpRoot}`);
        }
      },
      codingSessionFactory: (): CodingSession => ({
        adapterKind: "codex-cli",
        async run(req) {
          if (mode === "cancel") {
            return {
              attemptId: req.attemptId,
              disposition: "cancelled",
              settled: false,
              cancelled: true,
              finalText: "",
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              provider: "openai",
              modelId: "gpt-5",
              snapshot: makeMockSnapshot(),
            };
          }
          if (mode === "provider-error") {
            throw new Error(
              `Provider failed with Bearer sk-ant-secret1234567890 at /Users/alice/pressmake-enhance-abc/workspace. Input: ${req.userPrompt}`,
            );
          }
          if (mode === "parse-error") {
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "{not valid json",
              inputTokens: 5,
              outputTokens: 5,
              costUsd: 0,
              provider: "openai",
              modelId: "gpt-5",
              snapshot: makeMockSnapshot(),
            };
          }
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: makeBriefJson("测试赛车", "3d"),
            inputTokens: 5,
            outputTokens: 5,
            costUsd: 0,
            provider: "openai",
            modelId: "gpt-5",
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

    // 1. User cancelled
    mode = "cancel";
    await expect(
      host.enhancePrompt({ prompt: "取消的创意", scope: "prepare-original", requestId: "req-cancel" }),
    ).rejects.toThrow(/取消/);

    // 2. Provider error (with secret + local path that MUST be scrubbed in telemetry!)
    mode = "provider-error";
    await expect(
      host.enhancePrompt({ prompt: "失败的创意", scope: "prepare-original", requestId: "req-provider" }),
    ).rejects.toThrow();

    // 3. Parse error
    mode = "parse-error";
    await expect(
      host.enhancePrompt({ prompt: "坏 JSON 创意", scope: "prepare-original", requestId: "req-parse" }),
    ).rejects.toThrow();

    // 4. Cleanup error on otherwise valid brief -> does not block preparation, records cleanup diagnostic
    mode = "ok";
    failCleanup = true;
    const okWithCleanupWarn = await host.enhancePrompt({
      prompt: "清理失败但成功返回",
      scope: "prepare-original",
      requestId: "req-cleanup",
    });
    expect(okWithCleanupWarn.preparationId).toBeTruthy();

    const records = host.listPrepareOriginalTelemetry(10);
    const byReq = new Map(records.map((r) => [r.requestId, r]));
    expect(byReq.get(telemetryCorrelationId("req-cancel"))).toMatchObject({
      status: "cancelled",
      errorCategory: "user_cancelled",
      preparationId: null,
    });
    expect(byReq.get(telemetryCorrelationId("req-provider"))).toMatchObject({
      status: "failed",
      errorCategory: "provider_error",
      preparationId: null,
    });
    expect(byReq.get(telemetryCorrelationId("req-provider"))!.safeErrorSummary).not.toContain("sk-ant-secret1234567890");
    expect(byReq.get(telemetryCorrelationId("req-provider"))!.safeErrorSummary).not.toContain("/Users/alice");
    expect(byReq.get(telemetryCorrelationId("req-provider"))!.safeErrorSummary).not.toContain("失败的创意");
    expect(byReq.get(telemetryCorrelationId("req-parse"))).toMatchObject({
      status: "failed",
      errorCategory: "parse_error",
      preparationId: null,
    });
    expect(byReq.get(telemetryCorrelationId("req-cleanup"))).toMatchObject({
      status: "succeeded",
      errorCategory: "system_cleanup_error",
    });
    expect(byReq.get(telemetryCorrelationId("req-cleanup"))!.safeErrorSummary).not.toContain("pressmake-enhance-");

    // 5. Simulate a crashed process that left a `started` row behind with a dead PID -> reconciled as `incomplete`!
    const deadStore = new PrepareOriginalTelemetryStore({
      storagePath: appDataDir,
      hostInstanceId: "dead-host-1",
      ownerPid: 999_999_991,
      isPidAlive: () => false,
    });
    stores.push(deadStore);
    deadStore.recordStarted({
      operationId: "prep-op-crashed-1",
      requestId: "req-crashed",
      startedAtUtc: "2026-12-09T00:00:00.000Z",
    });
    deadStore.close();

    const recoveryStore = new PrepareOriginalTelemetryStore({
      storagePath: appDataDir,
      hostInstanceId: "recovered-host-2",
      ownerPid: process.pid,
      isPidAlive: (pid) => pid === process.pid,
    });
    stores.push(recoveryStore);
    const recoveredCrash = recoveryStore.getByOperationId("prep-op-crashed-1");
    expect(recoveredCrash).toMatchObject({
      operationId: "prep-op-crashed-1",
      status: "incomplete",
      errorCategory: "process_crash_incomplete",
    });
    expect(recoveredCrash?.finishedAtUtc).toBeTruthy();
  });

  it("fails fast under a contended SQLite writer and persists only bounded diagnostic metadata", async () => {
    const appDataDir = await makeTempDir("pm-prep-contended-");
    const store = new PrepareOriginalTelemetryStore({ storagePath: appDataDir, baseBackoffMs: 0 });
    stores.push(store);
    expect(store.listRecent()).toEqual([]);
    const locker = new DatabaseSync(store.dbPath);
    const now = new Date().toISOString();
    try {
      locker.exec("BEGIN IMMEDIATE");
      const start = performance.now();
      expect(store.recordStarted({ operationId: "locked", requestId: "request", startedAtUtc: now })).toBe(false);
      expect(performance.now() - start).toBeLessThan(1_000);
      locker.exec("ROLLBACK");
      const rawIdentifier = "prompt with arbitrary secret at /tmp/private";
      expect(store.recordFinished({
        operationId: "recovered", requestId: rawIdentifier, turnToken: rawIdentifier,
        providerKind: rawIdentifier, provider: rawIdentifier, modelId: rawIdentifier,
        status: "failed", errorCategory: "provider_error", timingsMs: { totalMs: 1 },
        startedAtUtc: now, finishedAtUtc: now,
      })).toBe(true);
      const record = store.getByOperationId("recovered");
      expect(record?.requestId).toBe(telemetryCorrelationId(rawIdentifier));
      expect(record?.provider).toBeNull();
      expect(JSON.stringify(record)).not.toContain(rawIdentifier);
    } finally {
      locker.close();
    }
  });

  it("isolates storage failures with backoff without blocking preparation, supports concurrent runs, and never misattributes to the last opened project", async () => {
    const tmpRoot = await makeTempDir("pm-prep-fault-");
    const blockingFile = path.join(tmpRoot, "not-a-directory");
    await writeFile(blockingFile, "block mkdir", "utf8");
    const existingProjDir = path.join(tmpRoot, "existing-project");

    // Unwritable storage path (child of a regular file) triggers storage fault + backoff
    let clockMs = 1000;
    const faultyStore = new PrepareOriginalTelemetryStore({
      storagePath: path.join(blockingFile, "nested", "telemetry.sqlite"),
      baseBackoffMs: 500,
      nowMs: () => clockMs,
    });
    stores.push(faultyStore);

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      prepareTelemetryStore: faultyStore,
      codingSessionFactory: (): CodingSession => ({
        adapterKind: "mock",
        async run(req) {
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: makeBriefJson("故障隔离游戏", "2d"),
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 0,
            provider: "mock",
            modelId: "mock",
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

    const existing = await host.createProject({
      targetDir: existingProjDir,
      name: "Already Open Game",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });

    // Preparation MUST succeed even though telemetry disk storage fails!
    const prepared = await host.enhancePrompt({
      prompt: "做一个像素射击游戏",
      scope: "prepare-original",
    });
    expect(prepared.preparationId).toBeTruthy();
    expect(faultyStore.getHealth().consecutiveFailures).toBeGreaterThanOrEqual(1);
    expect(faultyStore.getHealth().backedOff).toBe(true);
    // Never misattributed to the currently open project!
    expect(host.getProjectPrepareOriginalTelemetry(existing.project.projectId)).toEqual([]);

    // Concurrent prepare-original calls on a healthy store each record exactly once with distinct IDs
    const healthyDir = await makeTempDir("pm-prep-concurrent-");
    const host2 = new StudioHost({
      playtest: makeStubPlaytest(),
      prepareTelemetryDir: healthyDir,
      codingSessionFactory: (): CodingSession => ({
        adapterKind: "mock",
        async run(req) {
          await new Promise((r) => setTimeout(r, 15));
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: makeBriefJson(req.command?.kind === "edit" ? req.command.prompt.slice(0, 8) : "并发游戏", "3d"),
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 0,
            provider: "mock",
            modelId: "mock",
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
    hosts.push(host2);

    const [p1, p2] = await Promise.all([
      host2.enhancePrompt({ prompt: "3D 山地越野竞速", scope: "prepare-original", requestId: "conc-1" }),
      host2.enhancePrompt({ prompt: "3D 城市漂移挑战", scope: "prepare-original", requestId: "conc-2" }),
    ]);
    expect(p1.preparationId).not.toBe(p2.preparationId);
    const concRuns = host2.listPrepareOriginalTelemetry(10);
    expect(concRuns).toHaveLength(2);
    expect(new Set(concRuns.map((r) => r.operationId)).size).toBe(2);
    expect(new Set(concRuns.map((r) => r.requestId))).toEqual(new Set(["conc-1", "conc-2"].map(telemetryCorrelationId)));
  });

  it("wires real measured Clock 1 (prepare-original) alongside Clock 2 on first turn and never fabricates zero prep time when absent", async () => {
    clearFirstPlayableTimelineHistoryForTest();
    const tmpRoot = await makeTempDir("pm-prep-clock1-clock2-");
    const telemetryDir = path.join(tmpRoot, "telemetry");
    const preparedProjDir = path.join(tmpRoot, "prepared-proj");
    const directProjDir = path.join(tmpRoot, "direct-proj");

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      prepareTelemetryDir: telemetryDir,
      codingSessionFactory: (): CodingSession => ({
        adapterKind: "mock",
        async run(req) {
          if (req.workspaceDir.includes("pressmake-enhance-")) {
            await new Promise((r) => setTimeout(r, 35));
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: makeBriefJson("F1 时钟测试", "3d"),
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              provider: "mock",
              modelId: "mock-v1",
              snapshot: makeMockSnapshot(),
            };
          }
          // Immediate turn exit on execute so we can inspect the recorded timeline clocks cleanly.
          return {
            attemptId: req.attemptId,
            disposition: "cancelled",
            settled: true,
            cancelled: true,
            finalText: "",
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-v1",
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

    // 1. Prepared original project records REAL measured Clock 1 + Clock 2
    const prepared = await host.enhancePrompt({
      prompt: "做一个 3D F1 赛车游戏",
      scope: "prepare-original",
    });
    expect(prepared.preparationId).toBeTruthy();

    const createdPrepared = await host.createProject({
      targetDir: preparedProjDir,
      name: "Prepared F1",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做一个 3D F1 赛车游戏",
      preparationId: prepared.preparationId,
      autoBootstrapV1: false,
    });
    const preparedTurnToken = "turn-prepared-clock1";
    await host.submitAgentTurn(
      {
        projectId: createdPrepared.project.projectId,
        projectSessionId: createdPrepared.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: createdPrepared.pointers.casVersion,
        prompt: "做一个 3D F1 赛车游戏",
        maxAiRepairRounds: 0,
        turnToken: preparedTurnToken,
      },
      { turnToken: preparedTurnToken },
    );
    const preparedTimeline = getFirstPlayableTimelineByTurnToken(preparedTurnToken);
    expect(preparedTimeline).toBeDefined();
    expect(preparedTimeline?.prepareOriginalClock).toBeDefined();
    expect(preparedTimeline!.prepareOriginalClock!.durationMs).toBeGreaterThanOrEqual(20);
    expect(preparedTimeline!.prepareOriginalClock!.finishedAtMs!).toBeGreaterThanOrEqual(
      preparedTimeline!.prepareOriginalClock!.submittedAtMs,
    );
    expect(preparedTimeline!.agentAcceptedWallMs).toBeGreaterThanOrEqual(
      preparedTimeline!.prepareOriginalClock!.finishedAtMs!,
    );

    // 2. Direct project without prepare-original MUST NOT fabricate zero Clock 1!
    const createdDirect = await host.createProject({
      targetDir: directProjDir,
      name: "Direct Blank",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    const directTurnToken = "turn-direct-no-clock1";
    await host.submitAgentTurn(
      {
        projectId: createdDirect.project.projectId,
        projectSessionId: createdDirect.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: createdDirect.pointers.casVersion,
        prompt: "Build a direct 3D arena",
        maxAiRepairRounds: 0,
        turnToken: directTurnToken,
      },
      { turnToken: directTurnToken },
    );
    const directTimeline = getFirstPlayableTimelineByTurnToken(directTurnToken);
    expect(directTimeline).toBeDefined();
    expect(directTimeline?.prepareOriginalClock).toBeUndefined();
  });
});
