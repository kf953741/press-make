import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  type ChatHistoryItem,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  CREATOR_REPORTING_PROMPT_BLOCK,
  encodePngRgba,
  type PlaytestExecutor,
} from "@pressmake/core";
import { StudioHost, type SequencedStudioEvent } from "./host.js";
import { createDeterministicStudioSession } from "./project-lifecycle.js";

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];

const FORBIDDEN_PATH_RE =
  /file:|candidate-staging|pressmake-staging|\.pressmake\/staging|\/Users\/alice|\/private\/var\/folders|C:\\Users\\Alice|\\\\fileserver\\share/i;
const FORBIDDEN_CREATOR_JARGON_RE =
  /\b(?:playtest_candidate|promotable|score0to10|verificationLevel|gameplay_verified|PRIMITIVE_DRESSING_SPAM)\b|src\/main\.ts|src\/config\.json/i;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeControllablePlaytest(shouldPass: () => boolean): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 170, 250, 255]) });
  return {
    suiteVersion: "2.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      const pass = shouldPass();
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-boundary-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: pass ? "gameplay_verified" : "failed",
        promotable: pass,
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
            passed: pass,
            ...(pass ? {} : { message: "Check failed at /Users/alice/candidate-staging/run-9/work/src/main.ts" }),
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 14,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function makeAcpSnapshot(params: {
  cliSessionId: string;
  revision: number;
  userPrompt: string;
  assistantText: string;
}): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "acp-cli",
    provider: "antigravity",
    modelId: "gemini-4-neon",
    restoreCapability: "full",
    cliSessionId: params.cliSessionId,
    activeLeafId: params.cliSessionId,
    payloadJson: JSON.stringify({
      agentId: "antigravity",
      revision: params.revision,
      transcript: [
        { role: "user", text: params.userPrompt, at: "2026-12-09T00:00:00.000Z" },
        { role: "assistant", text: params.assistantText, at: "2026-12-09T00:00:01.000Z" },
      ],
    }),
    savedAt: "2026-12-09T00:00:02.000Z",
  };
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("creator-chat-boundary — end-to-end StudioHost.subscribe, Execute/Plan/Enhance, Cancel/Fail/Repair & Legacy Snapshot", () => {
  it("projects Plan display data while round-tripping the original choices and approved implementation context", async () => {
    const privatePath = "file%3A%2F%2F%2FUsers%2Falice%2Fprivate-fragment.ts";
    const originalChoice = `Use ${privatePath}`;
    const originalQuestion = `Choose the path ${privatePath}`;
    let planRounds = 0;
    let executePrompt = "";
    const host = new StudioHost({
      playtest: makeControllablePlaytest(() => true),
      codingSessionFactory: () => {
        const base = createDeterministicStudioSession();
        return {
          ...base,
          async run(req, onEvent) {
            if (req.mode !== "plan") {
              executePrompt = req.userPrompt;
              return base.run(req, onEvent);
            }
            const result = await base.run(req);
            const savedAt = new Date().toISOString();
            if (++planRounds === 1) {
              return {
                ...result,
                questionnaire: {
                  questionnaireId: "q-unique-round",
                  createdAt: savedAt,
                  questions: [{
                    id: "pick",
                    question: originalQuestion,
                    options: [originalChoice, "Skip"],
                    multiSelect: false,
                  }],
                },
              };
            }
            expect(req.questionnaireAnswers).toEqual({ pick: originalChoice });
            expect(req.questionnaireQuestions).toEqual({ pick: originalQuestion });
            return {
              ...result,
              plan: {
                planId: "unbound",
                baseSourceRev: req.baseSourceRev!,
                baseRevision: req.baseRevision!,
                prompt: req.userPrompt,
                createdAt: savedAt,
                title: "Adjust the course",
                summary: "Improve the corners",
                steps: [{ id: "step", title: "Improve steering", detail: originalChoice }],
                directorSpec: {
                  openingShot: `Open on the course ${privatePath} TYPECHECK_ERROR`,
                  landmarksAndLife: [privatePath],
                  distinctSilhouettes: [],
                  verificationChecklist: ["Steer through the first corner"],
                },
              },
            };
          },
        };
      },
    });
    hosts.push(host);
    const created = await host.createProject({
      targetDir: await makeTempDir("pm-plan-projection-"),
      name: "Plan boundary",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    expect((await host.ensureV1Bootstrapped({ projectId: created.project.projectId }))?.committed).toBe(true);
    const state = await host.getProjectState();
    const request = {
      projectId: state.project.projectId, projectSessionId: state.projectSessionId,
      expectedRevision: state.pointers.previewRev!, expectedCasVersion: state.pointers.casVersion,
      prompt: "Make cornering smoother",
    };
    const first = await host.submitPlanTurn(request);
    const choice = first.questionnaire?.questions[0];
    expect(choice?.options).toEqual(["Use", "Skip"]);
    expect(choice?.question).toBe("Choose the path");
    const second = await host.submitPlanTurn({
      ...request,
      questionnaireAnswers: { pick: choice!.options[0]! },
      questionnaireQuestions: { pick: choice!.question },
    });
    expect(second.plan?.directorSpec?.openingShot).toBe("Open on the course");
    expect(JSON.stringify(second.plan)).not.toMatch(/file%3a|private-fragment|TYPECHECK_ERROR/i);
    expect(second.plan?.steps[0]?.detail).toBe("Use");
    await host.submitAgentTurn({ ...request, approvedPlanId: second.plan!.planId });
    expect(executePrompt).toContain(originalChoice);
    expect(executePrompt).toContain(originalQuestion);
  });

  it("blocks EVERY split staging/local/Win/UNC path & internal gate jargon across StudioHost.subscribe frames, committed revision, SQLite ledger, and reopen while preserving user input & HTTPS links", async () => {
    const projectDir = await makeTempDir("pm-boundary-e2e-");
    let playtestPasses = true;
    const capturedSystemPrompts: string[] = [];
    const userPromptWithPath = "参考 /Users/me/f1-sketch.png，帮我增强过弯漂移手感并保留 https://example.com/f1-guide";

    const leakyMacPath =
      "file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-42-deadbeef/work/src/main.ts#L10-L30";
    const leakyWinPath =
      String.raw`C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-42-deadbeef\work\src\config.json`;
    const leakyUncPath =
      String.raw`\\fileserver\share\PressMake\pressmake-staging\run-42-deadbeef\work\src\track.ts`;
    const fullLeakyReply = [
      `已更新 [src/main.ts](${leakyMacPath})、${leakyWinPath} 和 ${leakyUncPath}。`,
      "调用 `pressmake_verify` (`playtest_candidate`) 完成检查：promotable=true, score0to10=9.6, verificationLevel=gameplay_verified。",
      "```ts\nctx.setPhase('cleared', { title: 'Finish' });\n```",
      "现在可以在《极速湾》里用方向键或 `WASD` 顺畅漂移过弯，按 `Space` 开启冲刺，完整体验比赛。",
      "详细攻略见 [玩法指南](https://example.com/f1-guide)。",
    ].join("\n");

    const host = new StudioHost({
      playtest: makeControllablePlaytest(() => playtestPasses),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          adapterKind: "acp-cli",
          async run(req: CodingRunRequest, onEvent): Promise<CodingRunResult> {
            capturedSystemPrompts.push(req.systemPrompt);
            const ts = new Date().toISOString();
            // Emit fragmented 3-char chunks to stress every possible path-split boundary!
            for (let i = 0; i < fullLeakyReply.length; i += 3) {
              onEvent?.({
                type: "assistant_delta",
                attemptId: req.attemptId,
                text: fullLeakyReply.slice(i, i + 3),
                timestamp: ts,
              });
            }
            onEvent?.({
              type: "tool_started",
              attemptId: req.attemptId,
              callId: "tc-edit-1",
              toolName: "edit",
              target: `${req.workspaceDir}/src/main.ts`,
              timestamp: ts,
            });
            onEvent?.({
              type: "tool_finished",
              attemptId: req.attemptId,
              callId: "tc-edit-1",
              toolName: "edit",
              ok: true,
              durationMs: 25,
              summary: `Updated ${req.workspaceDir}/src/main.ts and ${leakyWinPath}`,
              timestamp: ts,
            });
            onEvent?.({
              type: "thinking_pulse",
              attemptId: req.attemptId,
              thinkingChars: 80,
              thinkingSnippet: `Inspecting ${leakyMacPath} before playtest_candidate`,
              timestamp: ts,
            });

            // Apply a tiny valid config edit so TurnOrchestrator seals and commits cleanly
            const cfgPath = path.join(req.workspaceDir, "src", "config.json");
            const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
            await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

            const baseRes = await base.run(req);
            // Put >1,170 chars + leaky path across 1,200-char boundary into ACP snapshot!
            const snapshotAssistantText = `${"已完成漂移物理与转向优化。".repeat(98)} ${leakyMacPath} promotable=true`;
            return {
              ...baseRes,
              finalText: fullLeakyReply,
              snapshot: makeAcpSnapshot({
                cliSessionId: "acp-sess-boundary-1",
                revision: req.nextRevision ?? 2,
                userPrompt: userPromptWithPath,
                assistantText: snapshotAssistantText,
              }),
            };
          },
          cancel: (id) => base.cancel(id),
          awaitSettled: (id) => base.awaitSettled(id),
          exportSnapshot: async () =>
            makeAcpSnapshot({
              cliSessionId: "acp-sess-boundary-1",
              revision: 2,
              userPrompt: userPromptWithPath,
              assistantText: fullLeakyReply,
            }),
          restore: (s) => base.restore(s),
        };
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "极速湾",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    const v1 = await host.ensureV1Bootstrapped(ids);
    expect(v1?.committed, v1?.errorMessage).toBe(true);
    const snapV1 = await host.getProjectState();

    // Subscribe to EVERY SequencedStudioEvent emitted during the execute turn
    const subscribedEvents: SequencedStudioEvent[] = [];
    const unsub = host.subscribe((ev) => subscribedEvents.push(ev));
    const execRes = await host.submitAgentTurn({
      ...ids,
      prompt: userPromptWithPath,
      expectedRevision: snapV1.pointers.previewRev!,
      expectedCasVersion: snapV1.pointers.casVersion,
    });
    unsub();

    expect(execRes.committed, execRes.errorMessage).toBe(true);
    expect(execRes.revision?.revision).toBe(2);

    // 1. Creator Execute injected CREATOR_REPORTING_PROMPT_BLOCK into Layer 1 of systemPrompt
    expect(capturedSystemPrompts.length).toBeGreaterThanOrEqual(1);
    const sysPrompt = capturedSystemPrompts[0]!;
    const layer1End = sysPrompt.indexOf("\n\n");
    expect(sysPrompt.slice(0, layer1End)).toContain(CREATOR_REPORTING_PROMPT_BLOCK);

    // 2. Frame-by-frame audit on EVERY subscribed StudioHost event: ZERO path leaks & ZERO raw prose deltas!
    expect(subscribedEvents.filter((e) => e.event.type === "assistant_delta")).toHaveLength(0);
    for (const seqEv of subscribedEvents) {
      const serialized = JSON.stringify(seqEv.event);
      expect(serialized).not.toMatch(FORBIDDEN_PATH_RE);
    }
    expect(subscribedEvents.some((e) => e.event.type === "tool_started")).toBe(true);
    expect(subscribedEvents.some((e) => e.event.type === "tool_finished")).toBe(true);
    expect(subscribedEvents.some((e) => e.event.type === "turn_settled")).toBe(true);

    // 3. TurnExecutionResult & Revision summary are clean Creator language, preserving HTTPS link
    expect(execRes.assistantMessage).toBeTruthy();
    expect(execRes.assistantMessage).not.toMatch(FORBIDDEN_PATH_RE);
    expect(execRes.assistantMessage).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);
    expect(execRes.assistantMessage).toContain("WASD");
    expect(execRes.assistantMessage).toContain("[玩法指南](https://example.com/f1-guide)");
    expect(execRes.revision?.summary).not.toMatch(FORBIDDEN_PATH_RE);
    expect(execRes.revision?.summary).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);

    // 4. Persisted chat history & raw SQLite tables (visible_chat_entries, revisions, session_snapshots)
    const historyBeforeReopen = await host.getChatHistory(ids);
    const userMsg = historyBeforeReopen.items.find((i) => i.role === "user");
    const assistantMsg = historyBeforeReopen.items.find((i) => i.role === "assistant");
    expect(userMsg?.text).toBe(userPromptWithPath); // User input untouched!
    expect(assistantMsg?.text).not.toMatch(FORBIDDEN_PATH_RE);
    expect(assistantMsg?.text).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);
    expect(assistantMsg?.text).toContain("https://example.com/f1-guide");

    const dbPath = path.join(projectDir, ".pressmake", "ledger.sqlite");
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const visibleRows = rawDb.prepare(`SELECT items_json FROM visible_chat_entries`).all() as Array<{ items_json: string }>;
      for (const row of visibleRows) {
        const parsed = JSON.parse(row.items_json) as ChatHistoryItem[];
        for (const item of parsed) {
          if (item.role === "user") continue;
          expect(item.text).not.toMatch(FORBIDDEN_PATH_RE);
          expect(item.text).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);
        }
      }
      const revRows = rawDb.prepare(`SELECT summary FROM revisions`).all() as Array<{ summary: string }>;
      for (const row of revRows) {
        expect(row.summary).not.toMatch(FORBIDDEN_PATH_RE);
      }
      const snapRows = rawDb.prepare(`SELECT snapshot_json FROM session_snapshots WHERE revision = 2`).all() as Array<{
        snapshot_json: string;
      }>;
      expect(snapRows).toHaveLength(1);
      const snapObj = JSON.parse(snapRows[0]!.snapshot_json) as {
        cliSessionId: string;
        activeLeafId: string;
        payloadJson: string;
      };
      expect(snapObj.cliSessionId).toBe("acp-sess-boundary-1");
      expect(snapObj.activeLeafId).toBe("acp-sess-boundary-1");
      const payload = JSON.parse(snapObj.payloadJson) as { transcript: Array<{ role: string; text: string }> };
      expect(payload.transcript[0]!.text).toBe(userPromptWithPath);
      expect(payload.transcript[1]!.text).not.toMatch(FORBIDDEN_PATH_RE);
      expect(payload.transcript[1]!.text).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);
    } finally {
      rawDb.close();
    }

    // 5. Close, inject legacy dirty SQLite rows to simulate reopening an older pre-fix project, then reopen!
    await host.closeProject();
    const dirtyDb = new DatabaseSync(dbPath);
    try {
      dirtyDb.exec(`DELETE FROM ledger_meta WHERE key = 'chat_sanitize_v2'`);
      dirtyDb
        .prepare(`UPDATE revisions SET summary = ? WHERE revision = 2`)
        .run(`旧摘要含 ${leakyMacPath} 和 ${leakyWinPath}`);
      dirtyDb
        .prepare(`UPDATE visible_chat_entries SET items_json = ?`)
        .run(
          JSON.stringify([
            { id: "u-old", role: "user", text: userPromptWithPath, adapterKind: "acp-cli" },
            {
              id: "a-old",
              role: "assistant",
              text: `旧回复：请查看 ${leakyMacPath} 和 ${leakyUncPath}，文档在 https://example.com/f1-guide`,
              adapterKind: "acp-cli",
            },
          ]),
        );
    } finally {
      dirtyDb.close();
    }

    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    expect(reopened.revisions.find((r) => r.revision === 2)?.summary).not.toMatch(FORBIDDEN_PATH_RE);
    const historyAfterReopen = await host.getChatHistory({
      projectId: reopened.project.projectId,
      projectSessionId: reopened.projectSessionId,
    });
    expect(historyAfterReopen.items.find((i) => i.role === "user")?.text).toBe(userPromptWithPath);
    const restoredAssistant = historyAfterReopen.items.find((i) => i.role === "assistant")?.text ?? "";
    expect(restoredAssistant).not.toMatch(FORBIDDEN_PATH_RE);
    expect(restoredAssistant).toContain("https://example.com/f1-guide");
  }, 60_000);

  it("handles cancelled, failed, playtest-rejected repair turns, and enhance_prompt_delta split paths with ZERO leaked frames", async () => {
    const projectDir = await makeTempDir("pm-boundary-neg-");
    let turnBehavior: "cancel" | "fail" | "reject-then-pass" = "cancel";
    let rejectRound = 0;
    let playtestPasses = true;

    const host = new StudioHost({
      playtest: makeControllablePlaytest(() => playtestPasses),
      codingSessionFactory: ({ initialSnapshot }): CodingSession => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          adapterKind: "acp-cli",
          async run(req, onEvent): Promise<CodingRunResult> {
            const ts = new Date().toISOString();
            if (req.mode === "text") {
              // Enhance stream with split staging URL inside markdown link
              const chunks = [
                "首帧呈现",
                " [主入口](fi",
                "le:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-7/work/src/main.ts)",
                " 与阳光赛道。",
              ];
              for (const c of chunks) {
                onEvent?.({ type: "assistant_delta", attemptId: req.attemptId, text: c, timestamp: ts });
              }
              return {
                attemptId: req.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: "首帧呈现阳光海岸赛道，支持键盘与触屏操作。",
                inputTokens: 10,
                outputTokens: 10,
                costUsd: 0,
                provider: "antigravity",
                modelId: "gemini-4-neon",
                snapshot: makeAcpSnapshot({
                  cliSessionId: "s-text",
                  revision: 0,
                  userPrompt: req.userPrompt,
                  assistantText: "ok",
                }),
              };
            }

            if (turnBehavior === "cancel") {
              onEvent?.({
                type: "assistant_delta",
                attemptId: req.attemptId,
                text: "准备写入 file:///Users/alice/candidate-staging/run-5/work/src/main.ts",
                timestamp: ts,
              });
              return {
                attemptId: req.attemptId,
                disposition: "cancelled",
                settled: false,
                cancelled: true,
                finalText: "半截 file:///Users/alice/candidate-staging/run-5",
                inputTokens: 0,
                outputTokens: 0,
                costUsd: 0,
                provider: "antigravity",
                modelId: "gemini-4-neon",
                snapshot: makeAcpSnapshot({
                  cliSessionId: "s-cancel",
                  revision: 1,
                  userPrompt: req.userPrompt,
                  assistantText: "file:///Users/alice/candidate-staging/run-5/work/src/main.ts",
                }),
              };
            }

            if (turnBehavior === "fail") {
              return {
                attemptId: req.attemptId,
                disposition: "failed",
                settled: false,
                cancelled: false,
                finalText: "",
                inputTokens: 0,
                outputTokens: 0,
                costUsd: 0,
                provider: "antigravity",
                modelId: "gemini-4-neon",
                snapshot: makeAcpSnapshot({
                  cliSessionId: "s-fail",
                  revision: 1,
                  userPrompt: req.userPrompt,
                  assistantText: "ok",
                }),
                errorMessage:
                  "Tool failed reading /Users/alice/Library/Application Support/PressMake/candidate-staging/run-8/work/src/main.ts during playtest_candidate",
              };
            }

            // reject-then-pass: round 1 fails playtest, round 2 repairs and passes!
            rejectRound += 1;
            playtestPasses = rejectRound >= 2;
            onEvent?.({
              type: "assistant_delta",
              attemptId: req.attemptId,
              text: `Round ${rejectRound} touched file:///Users/alice/candidate-staging/run-9/work/src/main.ts (promotable=false)`,
              timestamp: ts,
            });
            const baseRes = await base.run(req);
            return {
              ...baseRes,
              finalText:
                rejectRound === 1
                  ? "Round 1 updated file:///Users/alice/candidate-staging/run-9/work/src/main.ts via playtest_candidate"
                  : "已修复起步判定并优化漂移手感，现在可以直接在舞台按方向键体验。",
              snapshot: makeAcpSnapshot({
                cliSessionId: `s-repair-${rejectRound}`,
                revision: 2,
                userPrompt: req.userPrompt,
                assistantText: "已修复起步判定并优化漂移手感。",
              }),
            };
          },
          cancel: (id) => base.cancel(id),
          awaitSettled: (id) => base.awaitSettled(id),
          exportSnapshot: () => base.exportSnapshot(),
          restore: (s) => base.restore(s),
        };
      },
    });
    hosts.push(host);

    const events: SequencedStudioEvent[] = [];
    const unsub = host.subscribe((ev) => events.push(ev));

    // 1. Enhance prompt stream: zero pending path leaks in enhance_prompt_delta!
    await host.enhancePrompt({ prompt: "做一个阳光赛车游戏", requestId: "enh-req-1" });
    const enhDeltas = events
      .filter((e) => e.event.type === "enhance_prompt_delta")
      .map((e) => (e.event.type === "enhance_prompt_delta" ? e.event.delta : ""));
    expect(enhDeltas.length).toBeGreaterThan(0);
    for (const d of enhDeltas) {
      expect(d).not.toMatch(FORBIDDEN_PATH_RE);
    }

    const created = await host.createProject({
      targetDir: projectDir,
      name: "边界测试游戏",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    await host.ensureV1Bootstrapped(ids);
    const snap = await host.getProjectState();

    // 2. Cancelled execute turn
    turnBehavior = "cancel";
    const cancelRes = await host.submitAgentTurn({
      ...ids,
      prompt: "取消这一轮",
      expectedRevision: snap.pointers.previewRev!,
      expectedCasVersion: snap.pointers.casVersion,
    });
    expect(cancelRes.committed).toBe(false);
    expect(cancelRes.errorCode).toBe("CANCELLED");

    // 3. Failed execute turn with dirty local path in errorMessage
    turnBehavior = "fail";
    const failRes = await host.submitAgentTurn({
      ...ids,
      prompt: "失败这一轮",
      expectedRevision: snap.pointers.previewRev!,
      expectedCasVersion: snap.pointers.casVersion,
    });
    expect(failRes.committed).toBe(false);
    expect(failRes.errorMessage).not.toMatch(FORBIDDEN_PATH_RE);
    expect(failRes.errorMessage).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);

    // 4. Playtest-rejected round 1 -> self-repair round 2 -> committed!
    turnBehavior = "reject-then-pass";
    const repairRes = await host.submitAgentTurn({
      ...ids,
      prompt: "修复起步和漂移",
      expectedRevision: snap.pointers.previewRev!,
      expectedCasVersion: snap.pointers.casVersion,
      maxAiRepairRounds: 1,
    });
    unsub();

    expect(repairRes.committed, repairRes.errorMessage).toBe(true);
    expect(repairRes.repairAttempts).toBe(1);
    expect(repairRes.assistantMessage).toContain("已修复起步判定");
    expect(repairRes.assistantMessage).not.toMatch(FORBIDDEN_PATH_RE);
    expect(repairRes.assistantMessage).not.toMatch(FORBIDDEN_CREATOR_JARGON_RE);

    // Audit EVERY single subscribed event across enhance, cancel, fail, and repair!
    for (const seqEv of events) {
      expect(JSON.stringify(seqEv.event)).not.toMatch(FORBIDDEN_PATH_RE);
    }
  }, 60_000);
});
