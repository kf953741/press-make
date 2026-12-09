import { describe, expect, it, vi } from "vitest";
import type {
  CodingRunRequest,
  CodingRunResult,
  CodingSession,
  ExecutionPlanProposal,
  RuntimeEvent,
  SessionSnapshot,
  TurnQuestionnaire,
} from "@pressmake/protocol";
import {
  createCreatorChatSession,
  sanitizePlanDisplayFields,
  sanitizeQuestionnaireDisplayFields,
} from "./creator-chat-session.js";

function makeAcpSnapshot(assistantText: string, userText = "帮我调高赛车过弯抓地力"): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "acp-cli",
    provider: "antigravity",
    modelId: "gemini-4-neon",
    restoreCapability: "full",
    cliSessionId: "acp-remote-99",
    activeLeafId: "acp-remote-99",
    payloadJson: JSON.stringify({
      agentId: "antigravity",
      revision: 2,
      transcript: [
        { role: "user", text: userText, at: "2026-12-09T00:00:00.000Z" },
        { role: "assistant", text: assistantText, at: "2026-12-09T00:00:01.000Z" },
      ],
    }),
    savedAt: "2026-12-09T00:00:02.000Z",
  };
}

function makeRequest(overrides: Partial<CodingRunRequest> = {}): CodingRunRequest {
  return {
    attemptId: "att-creator-1",
    mode: "execute",
    workspaceDir: "/Users/alice/Library/Application Support/PressMake/candidate-staging/run-1/work",
    privateTmpDir: "/tmp/pm-priv-1",
    systemPrompt: "sys",
    userPrompt: "让 F1 赛车三圈竞速更刺激",
    command: {
      commandId: "cmd-1",
      projectId: "proj-f1",
      expectedRevision: 0,
      expectedCasVersion: 0,
      workerEpoch: 1,
      kind: "create",
      prompt: "让 F1 赛车三圈竞速更刺激",
      createdAt: "2026-12-09T00:00:00.000Z",
      expiresAt: "2026-12-09T01:00:00.000Z",
    },
    ...overrides,
  };
}

describe("creator-chat-session — zero-Frozen-5 CodingSession wrapper", () => {
  it("suppresses raw prose assistant_delta during Creator Execute while forwarding sanitized structured events and sanitizing finalText + snapshots", async () => {
    const rawSnap = makeAcpSnapshot(
      "已更新 file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-1/work/src/main.ts (promotable=true)。现在可以用方向键漂移过弯。",
    );
    const restoreSpy = vi.fn(async () => {});
    const cancelSpy = vi.fn(async () => {});
    const settleSpy = vi.fn(async () => {});

    const inner: CodingSession = {
      adapterKind: "acp-cli",
      async run(req, onEvent): Promise<CodingRunResult> {
        const ts = new Date().toISOString();
        onEvent?.({
          type: "thinking_pulse",
          attemptId: req.attemptId,
          thinkingChars: 120,
          thinkingSnippet: "正在分析 file:///Users/alice/candidate-staging/run-1/work/src/main.ts 与 playtest_candidate",
          timestamp: ts,
        });
        onEvent?.({
          type: "tool_started",
          attemptId: req.attemptId,
          callId: "c1",
          toolName: "edit",
          target: "/Users/alice/Library/Application Support/PressMake/candidate-staging/run-1/work/src/main.ts",
          timestamp: ts,
        });
        // Split path across multiple delta chunks — MUST NOT leak in Creator Execute!
        for (const chunk of [
          "已更新 [src/main.ts](fi",
          "le:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-1/work/src/main.ts)",
          " 并运行 playtest_candidate (promotable=true, score0to10=9.5)。\n现在可以按 WASD 驾驶赛车，参考 [指南](https://example.com/f1)。",
        ]) {
          onEvent?.({ type: "assistant_delta", attemptId: req.attemptId, text: chunk, timestamp: ts });
        }
        onEvent?.({
          type: "tool_finished",
          attemptId: req.attemptId,
          callId: "c1",
          toolName: "edit",
          ok: true,
          durationMs: 42,
          summary: "Edited /Users/alice/Library/Application Support/PressMake/candidate-staging/run-1/work/src/main.ts",
          timestamp: ts,
        });
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText:
            "已更新 [src/main.ts](file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-1/work/src/main.ts) 并运行 playtest_candidate (promotable=true, score0to10=9.5)。\n现在可以按 WASD 驾驶赛车，参考 [指南](https://example.com/f1)。",
          inputTokens: 120,
          cachedInputTokens: 40,
          contextInputTokens: 500,
          outputTokens: 60,
          costUsd: 0.01,
          provider: "antigravity",
          modelId: "gemini-4-neon",
          snapshot: rawSnap,
        };
      },
      cancel: cancelSpy,
      awaitSettled: settleSpy,
      async exportSnapshot() {
        return rawSnap;
      },
      restore: restoreSpy,
    };

    const projections: number[] = [];
    const wrapped = createCreatorChatSession(inner, {
      mode: "creator-execute",
      projectName: "F1 极速赛道",
      engineId: "three-3d",
      onProjection: (info) => projections.push(info.suppressedProseChunks),
    });

    expect(wrapped.adapterKind).toBe("acp-cli");

    const events: RuntimeEvent[] = [];
    const res = await wrapped.run(makeRequest(), (ev) => events.push(ev));

    // Zero raw prose assistant_delta events leaked mid-stream; structured tool/thinking events preserved & sanitized!
    expect(events.filter((e) => e.type === "assistant_delta")).toHaveLength(0);
    expect(projections).toEqual([3]);
    const toolStart = events.find((e) => e.type === "tool_started");
    expect(toolStart?.type === "tool_started" ? toolStart.target : "").toBe("src/main.ts");
    const toolFinish = events.find((e) => e.type === "tool_finished");
    expect(toolFinish?.type === "tool_finished" ? toolFinish.summary : "").toBe("Edited src/main.ts");
    const thinking = events.find((e) => e.type === "thinking_pulse");
    if (thinking?.type === "thinking_pulse" && thinking.thinkingSnippet) {
      expect(thinking.thinkingSnippet).not.toMatch(/file:|candidate-staging|\/Users\/alice|playtest_candidate/i);
    }

    // Returned CodingRunResult preserves usage/provider/model/snapshot identity while cleaning visible prose
    expect(res.inputTokens).toBe(120);
    expect(res.cachedInputTokens).toBe(40);
    expect(res.contextInputTokens).toBe(500);
    expect(res.outputTokens).toBe(60);
    expect(res.costUsd).toBe(0.01);
    expect(res.finalText).not.toMatch(/file:|candidate-staging|\/Users\/alice|src\/main\.ts|playtest_candidate|promotable|score0to10/i);
    expect(res.finalText).toContain("WASD");
    expect(res.finalText).toContain("[指南](https://example.com/f1)");

    // Both returned snapshot and exportSnapshot() sanitize assistant transcript while keeping cliSessionId & user prompt
    for (const snap of [res.snapshot, await wrapped.exportSnapshot()]) {
      expect(snap.adapterKind).toBe("acp-cli");
      if (snap.adapterKind !== "acp-cli") throw new Error("expected acp-cli");
      expect(snap.cliSessionId).toBe("acp-remote-99");
      expect(snap.activeLeafId).toBe("acp-remote-99");
      const parsed = JSON.parse(snap.payloadJson) as { transcript: Array<{ role: string; text: string }> };
      expect(parsed.transcript[0]!.text).toBe("帮我调高赛车过弯抓地力");
      expect(parsed.transcript[1]!.text).not.toMatch(/file:|candidate-staging|\/Users\/alice|promotable/i);
      expect(parsed.transcript[1]!.text).toContain("方向键漂移过弯");
    }

    await wrapped.cancel("att-creator-1");
    await wrapped.awaitSettled("att-creator-1");
    await wrapped.restore(rawSnap);
    expect(cancelSpy).toHaveBeenCalledWith("att-creator-1");
    expect(settleSpy).toHaveBeenCalledWith("att-creator-1");
    expect(restoreSpy).toHaveBeenCalledWith(rawSnap);
  });

  it("streams Plan mode safely via SafePrefixStreamBuffer without leaking pending path tokens and preserves machine plan/questionnaire structures", async () => {
    const plan: ExecutionPlanProposal = {
      planId: "plan-1",
      title: "优化 [主入口](file:///Users/alice/candidate-staging/run-2/work/src/main.ts) 赛道手感",
      summary: "调整 C:\\Users\\Alice\\candidate-staging\\run-2\\work\\src\\config.json 中的弯道抓地力",
      steps: [
        {
          id: "step-1",
          title: "调整转向参数",
          detail: "检查 /Users/alice/secret-notes.txt 并更新转向响应",
        },
      ],
      directorSpec: {
        landmarksAndLife: ["赛道拱门"],
        distinctSilhouettes: ["流线型赛车"],
        verificationChecklist: ["开局即可加速转向"],
        assetPlan: [
          {
            id: "hero-car",
            kind: "model3d",
            role: "Player F1 car",
            targetPath: "assets/models/car.glb",
            fallback: "Procedural racer",
          },
        ],
      },
      baseRevision: 1,
      baseSourceRev: "a".repeat(64),
      prompt: "帮我优化 /Users/me/ref.png 风格赛车",
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    const questionnaire: TurnQuestionnaire = {
      questionnaireId: "q-1",
      title: "确认方向 file:///Users/alice/tmp.md",
      baseSourceRev: "a".repeat(64),
      createdAt: "2026-12-09T00:00:00.000Z",
      questions: [
        {
          id: "q-grip",
          question: "选择手感（参考 /Users/alice/local.txt）",
          multiSelect: false,
          options: ["街机漂移", "拟真抓地"],
        },
      ],
    };

    const inner: CodingSession = {
      adapterKind: "codex-cli",
      async run(req, onEvent): Promise<CodingRunResult> {
        const ts = new Date().toISOString();
        const stream =
          "计划修改 [主入口](file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-2/work/src/main.ts#L5) 完成。";
        onEvent?.({
          type: "assistant_delta",
          attemptId: "unrelated-attempt",
          text: "This text belongs to a different turn.",
          timestamp: ts,
        });
        // Feed 2 chars at a time to stress streaming boundary
        for (let i = 0; i < stream.length; i += 2) {
          onEvent?.({ type: "assistant_delta", attemptId: req.attemptId, text: stream.slice(i, i + 2), timestamp: ts });
        }
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: stream,
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0,
          provider: "openai",
          modelId: "gpt-5",
          plan,
          questionnaire,
          snapshot: makeAcpSnapshot("plan ok"),
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return makeAcpSnapshot("plan ok");
      },
      async restore() {},
    };

    const wrapped = createCreatorChatSession(inner, { mode: "plan" });
    const deltas: string[] = [];
    const res = await wrapped.run(makeRequest({ mode: "plan" }), (ev) => {
      if (ev.type === "assistant_delta") deltas.push(ev.text);
    });

    for (const d of deltas) {
      expect(d).not.toMatch(/file:|candidate-staging|\/Users\/alice/i);
    }
    expect(deltas).toHaveLength(1);
    expect(deltas.join("")).toBe("计划修改 主入口 (src/main.ts#L5) 完成。");
    expect(res.finalText).toBe("计划修改 主入口 (src/main.ts#L5) 完成。");

    // Plan display fields cleaned; machine fields & user prompt strictly preserved!
    expect(res.plan?.title).not.toMatch(/file:|candidate-staging|\/Users\/alice/i);
    expect(res.plan?.summary).not.toMatch(/C:\\Users|candidate-staging/i);
    expect(res.plan?.steps[0]?.detail).not.toContain("/Users/alice");
    expect(res.plan?.planId).toBe("plan-1");
    expect(res.plan?.baseSourceRev).toBe("a".repeat(64));
    expect(res.plan?.prompt).toBe("帮我优化 /Users/me/ref.png 风格赛车");
    expect(res.plan?.steps[0]?.id).toBe("step-1");
    expect(res.plan?.directorSpec?.assetPlan?.[0]?.targetPath).toBe("assets/models/car.glb");

    // Questionnaire display fields cleaned; machine IDs & values preserved!
    expect(res.questionnaire?.title).not.toMatch(/file:|\/Users\/alice/i);
    expect(res.questionnaire?.questions[0]?.question).not.toContain("/Users/alice");
    expect(res.questionnaire?.questions[0]?.options).toEqual(["街机漂移", "拟真抓地"]);

    // Direct helper sanity check
    expect(sanitizePlanDisplayFields(plan).planId).toBe("plan-1");
    expect(sanitizeQuestionnaireDisplayFields(questionnaire).questionnaireId).toBe("q-1");
  });

  it("discards buffered fragments cleanly on cancel, error, and across repair rounds with the same attemptId", async () => {
    let callCount = 0;
    const inner: CodingSession = {
      adapterKind: "acp-cli",
      async run(req, onEvent): Promise<CodingRunResult> {
        callCount += 1;
        const ts = new Date().toISOString();
        if (callCount === 1) {
          onEvent?.({
            type: "assistant_delta",
            attemptId: req.attemptId,
            text: "正在写入 file:///Users/alice/candidate-staging/run-9",
            timestamp: ts,
          });
          return {
            attemptId: req.attemptId,
            disposition: "cancelled",
            settled: false,
            cancelled: true,
            finalText: "正在写入 file:///Users/alice/candidate-staging/run-9",
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: "antigravity",
            modelId: "gemini-4-neon",
            snapshot: makeAcpSnapshot("ok"),
          };
        }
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
          snapshot: makeAcpSnapshot("ok"),
          errorMessage: "Failed at /Users/alice/candidate-staging/run-9/work/src/main.ts",
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return makeAcpSnapshot("ok");
      },
      async restore() {},
    };

    const planWrapped = createCreatorChatSession(inner, { mode: "plan" });
    const deltas: string[] = [];
    const cancelledRes = await planWrapped.run(makeRequest({ mode: "plan", attemptId: "att-same" }), (ev) => {
      if (ev.type === "assistant_delta") deltas.push(ev.text);
    });
    expect(cancelledRes.cancelled).toBe(true);
    expect(cancelledRes.finalText).toBe("");
    expect(deltas.join("")).not.toMatch(/file:|candidate-staging|\/Users\/alice/i);

    const failedRes = await planWrapped.run(makeRequest({ mode: "plan", attemptId: "att-same" }), (ev) => {
      if (ev.type === "assistant_delta") deltas.push(ev.text);
    });
    expect(failedRes.errorMessage).not.toMatch(/\/Users\/alice|candidate-staging/i);
  });
});
