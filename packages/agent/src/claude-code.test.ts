import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExternalCliSnapshotSchema,
  RuntimeEventSchema,
  type RuntimeEvent,
  type TurnCommand,
} from "@pressmake/protocol";
import {
  CLAUDE_CODE_CURATED_MODELS,
  ClaudeCodeCodingSession,
  buildClaudeCodeChildEnv,
  encodePngRgba,
  extractClaudePlanAndQuestionnaire,
  probeClaudeCodeStatus,
  type ClaudeExecFileFn,
} from "./index.js";

function makeCmd(commandId: string, prompt: string, expectedRevision = 1): TurnCommand {
  const base = {
    commandId,
    projectId: "proj-claude-test",
    workerEpoch: 1,
    prompt,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-11-29T16:00:00.000Z",
  };
  if (expectedRevision === 0) {
    return { ...base, kind: "create", expectedRevision: 0, expectedCasVersion: 0 };
  }
  return {
    ...base,
    kind: "edit",
    expectedRevision,
    expectedCasVersion: expectedRevision,
  };
}

function makeTinyPngDataUrl(): string {
  const buf = encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(180),
  });
  return `data:image/png;base64,${buf.toString("base64")}`;
}

describe("claude-code — discovery, streaming session, resume, attachments, plan mode & cancel", () => {
  let tempRoot: string;
  let workspaceDir: string;
  let privateTmpDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-claude-test-"));
    workspaceDir = path.join(tempRoot, "workspace");
    privateTmpDir = path.join(tempRoot, "private-tmp");
    await writeFile(path.join(tempRoot, ".keep"), "ok");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(privateTmpDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("sanitizes child environment by stripping BYOK API keys while preserving local Claude dirs & proxies", () => {
    const env = buildClaudeCodeChildEnv({
      HOME: "/Users/tester",
      PATH: "/usr/bin:/bin",
      CLAUDE_CONFIG_DIR: "/Users/tester/.claude-custom",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      OPENAI_API_KEY: "sk-openai-secret",
      GEMINI_API_KEY: "AIzaSySecretKey123456789012345",
      DEEPSEEK_API_KEY: "sk-deepseek-secret",
      OPENROUTER_API_KEY: "sk-or-v1-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      PRESSMAKE_INTERNAL_TOKEN: "pm-token",
    });

    expect(env.HOME).toBe("/Users/tester");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/Users/tester/.claude-custom");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.PRESSMAKE_INTERNAL_TOKEN).toBeUndefined();
  });

  it("probes Claude Code CLI via PATH, login-shell, common paths, and auth status JSON / text fallback", async () => {
    const fakeBin = "/opt/homebrew/bin/claude";
    const execJson: ClaudeExecFileFn = async (file, args) => {
      if (file === fakeBin && args[0] === "--version") {
        return { stdout: "2.1.18 (Claude Code)\n", stderr: "" };
      }
      if (file === fakeBin && args.join(" ") === "auth status --json") {
        return {
          stdout: JSON.stringify({
            loggedIn: true,
            email: "creator@example.com",
            subscriptionType: "max",
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    };

    const status = await probeClaudeCodeStatus({
      platform: "darwin",
      env: { HOME: "/Users/tester", PATH: "/usr/bin" },
      isExecutableImpl: async (p) => p === fakeBin,
      realpathImpl: async (p) => p,
      execFileImpl: execJson,
    });

    expect(status.found).toBe(true);
    expect(status.binaryPath).toBe(fakeBin);
    expect(status.source).toBe("common");
    expect(status.version).toBe("2.1.18");
    expect(status.compatible).toBe(true);
    expect(status.signedIn).toBe(true);
    expect(status.accountEmail).toBe("creator@example.com");
    expect(status.subscriptionType).toBe("max");
    expect(status.models).toEqual([...CLAUDE_CODE_CURATED_MODELS]);
    expect(status.diagnostic).toBeNull();

    // Login shell discovery + plain-text auth status fallback
    const shellBin = "/Users/tester/.local/bin/claude";
    const execShell: ClaudeExecFileFn = async (file, args) => {
      if (file === "/bin/zsh" && args[1] === "command -v claude") {
        return { stdout: `${shellBin}\n`, stderr: "" };
      }
      if (file === shellBin && args[0] === "--version") {
        return { stdout: "1.9.4\n", stderr: "" };
      }
      if (file === shellBin && args.join(" ") === "auth status --json") {
        throw Object.assign(new Error("unknown option --json"), { stdout: "", stderr: "unknown option --json" });
      }
      if (file === shellBin && args.join(" ") === "auth status") {
        return { stdout: "Logged in as indie@studio.dev (pro)\n", stderr: "" };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    };

    const shellStatus = await probeClaudeCodeStatus({
      platform: "darwin",
      env: { HOME: "/Users/tester", PATH: "/usr/bin", SHELL: "/bin/zsh" },
      isExecutableImpl: async (p) => p === shellBin,
      realpathImpl: async (p) => p,
      execFileImpl: execShell,
    });
    expect(shellStatus.found).toBe(true);
    expect(shellStatus.source).toBe("login-shell");
    expect(shellStatus.signedIn).toBe(true);
    expect(shellStatus.accountEmail).toBe("indie@studio.dev");

    // Clean degradation when binary is missing
    const missing = await probeClaudeCodeStatus({
      platform: "darwin",
      env: { HOME: "/Users/tester", PATH: "/usr/bin" },
      isExecutableImpl: async () => false,
      execFileImpl: async () => {
        throw new Error("not found");
      },
    });
    expect(missing.found).toBe(false);
    expect(missing.source).toBe("none");
    expect(missing.models).toEqual([]);
  });

  it("streams NDJSON events, stages and cleans visual attachments, exports snapshot, and passes --resume", async () => {
    const captureFile = path.join(tempRoot, "capture.json");
    const fakeCli = path.join(tempRoot, "fake-claude.mjs");
    await writeFile(
      fakeCli,
      `
import fs from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");
const stagedPaths = [...prompt.matchAll(/- [^:]+: (\\S+)/g)].map((m) => m[1]);
const stagedExist = stagedPaths.map((p) => fs.existsSync(p));
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  prompt,
  stagedPaths,
  stagedExist,
}));
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
write({ type: "system", subtype: "init", session_id: "claude-sess-42", model: "claude-sonnet-4-6" });
write({
  type: "assistant",
  message: {
    id: "msg_1",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Inspecting player jump physics and lantern sprite alignment carefully." },
      { type: "tool_use", id: "toolu_01", name: "Edit", input: { file_path: "src/main.ts" } },
    ],
  },
});
write({
  type: "user",
  message: {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_01", content: "Successfully updated src/main.ts (+12 -3 lines)", is_error: false },
    ],
  },
});
write({
  type: "assistant",
  message: {
    id: "msg_2",
    role: "assistant",
    content: [{ type: "text", text: "Updated jump gravity and synced the lantern sprite." }],
  },
});
write({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: "claude-sess-42",
  result: "Updated jump gravity and synced the lantern sprite.",
  total_cost_usd: 0.0125,
  usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 450 },
});
`,
      "utf8",
    );

    const session = new ClaudeCodeCodingSession({
      modelId: "claude-sonnet-4-6",
      effort: "high",
      permissionMode: "acceptEdits",
      spawnSpec: { command: process.execPath, argsPrefix: [fakeCli] },
    });

    const events: RuntimeEvent[] = [];
    const pngDataUrl = makeTinyPngDataUrl();
    const res1 = await session.run(
      {
        attemptId: "att-claude-1",
        command: makeCmd("cmd-1", "Tune jump arc", 1),
        workspaceDir,
        privateTmpDir,
        baseRevision: 1,
        nextRevision: 2,
        systemPrompt: "You are Press Make coding agent.",
        userPrompt: "Tune jump arc",
        stageScreenshotDataUrl: pngDataUrl,
        userAttachments: [
          { id: "att-img-1", name: "hero-sketch.png", mediaType: "image/png", dataUrl: pngDataUrl },
        ],
        repairFeedback: {
          round: 1,
          stage: "playtest",
          summary: "Player stuck on ledge",
          details: ["jump height too low"],
          screenshotDataUrls: [pngDataUrl],
        },
      },
      (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
    );

    expect(res1.disposition).toBe("settled");
    expect(res1.settled).toBe(true);
    expect(res1.provider).toBe("claude-code");
    expect(res1.modelId).toBe("claude-sonnet-4-6");
    expect(res1.finalText).toContain("Updated jump gravity");
    expect(res1.inputTokens).toBe(1200);
    expect(res1.cachedInputTokens).toBe(300);
    expect(res1.outputTokens).toBe(450);
    expect(res1.costUsd).toBeCloseTo(0.0125, 6);

    // Check emitted timeline events
    const thinkEv = events.find((e) => e.type === "thinking_pulse");
    expect(thinkEv?.type === "thinking_pulse" && thinkEv.thinkingSnippet).toContain("Inspecting player jump physics");
    const toolStartEv = events.find((e) => e.type === "tool_started");
    expect(toolStartEv?.type === "tool_started" && toolStartEv.toolName).toBe("Edit");
    expect(toolStartEv?.type === "tool_started" && toolStartEv.target).toBe("src/main.ts");
    const toolEndEv = events.find((e) => e.type === "tool_finished");
    expect(toolEndEv?.type === "tool_finished" && toolEndEv.ok).toBe(true);
    expect(toolEndEv?.type === "tool_finished" && toolEndEv.summary).toContain("Successfully updated src/main.ts");
    const deltaEv = events.find((e) => e.type === "assistant_delta");
    expect(deltaEv?.type === "assistant_delta" && deltaEv.text).toContain("Updated jump gravity");

    // Verify CLI flags & staged attachments existed during run and were cleaned up afterwards
    const captured = JSON.parse(await readFile(captureFile, "utf8")) as {
      argv: string[];
      prompt: string;
      stagedPaths: string[];
      stagedExist: boolean[];
    };
    expect(captured.argv).toContain("-p");
    expect(captured.argv).toContain("--output-format");
    expect(captured.argv).toContain("stream-json");
    expect(captured.argv).toContain("--verbose");
    expect(captured.argv).toContain("--model");
    expect(captured.argv).toContain("claude-sonnet-4-6");
    expect(captured.argv).toContain("--effort");
    expect(captured.argv).toContain("high");
    expect(captured.argv).toContain("--permission-mode");
    expect(captured.argv).toContain("acceptEdits");
    expect(captured.stagedPaths).toHaveLength(3);
    expect(captured.stagedExist).toEqual([true, true, true]);
    for (const staged of captured.stagedPaths) {
      expect(staged.startsWith(privateTmpDir)).toBe(true);
      await expect(stat(staged)).rejects.toThrow();
    }

    // Verify snapshot export + restore -> passes --resume claude-sess-42
    const snap = ExternalCliSnapshotSchema.parse(res1.snapshot);
    expect(snap.adapterKind).toBe("claude-code");
    expect(snap.cliSessionId).toBe("claude-sess-42");
    expect(snap.restoreCapability).toBe("full");

    const resumedSession = new ClaudeCodeCodingSession({
      modelId: "claude-sonnet-4-6",
      initialSnapshot: snap,
      spawnSpec: { command: process.execPath, argsPrefix: [fakeCli] },
    });
    await resumedSession.run({
      attemptId: "att-claude-2",
      command: makeCmd("cmd-2", "Add double jump", 2),
      workspaceDir,
      baseRevision: 2,
      nextRevision: 3,
      systemPrompt: "You are Press Make coding agent.",
      userPrompt: "Add double jump",
    });
    const captured2 = JSON.parse(await readFile(captureFile, "utf8")) as { argv: string[] };
    const resumeIdx = captured2.argv.indexOf("--resume");
    expect(resumeIdx).toBeGreaterThan(-1);
    expect(captured2.argv[resumeIdx + 1]).toBe("claude-sess-42");
  });

  it("enforces read-only plan mode flags and extracts <pressmake_plan> / <pressmake_questionnaire>", async () => {
    const captureFile = path.join(tempRoot, "plan-capture.json");
    const fakePlanCli = path.join(tempRoot, "fake-claude-plan.mjs");
    await writeFile(
      fakePlanCli,
      `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2) }));
const planJson = JSON.stringify({
  title: "Add Boss Arena",
  summary: "Introduce a 3-phase boss fight with telegraph warnings.",
  steps: [
    { id: "s1", title: "Create Boss Entity", detail: "Add src/boss.ts with state machine." },
    { id: "s2", title: "Wire HUD", detail: "Show boss HP bar in src/main.ts." }
  ]
});
process.stdout.write(JSON.stringify({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text: "Here is the plan:\\n<pressmake_plan>" + planJson + "</pressmake_plan>" }] }
}) + "\\n");
process.stdout.write(JSON.stringify({
  type: "result", subtype: "success", is_error: false, session_id: "plan-only-sess", result: ""
}) + "\\n");
`,
      "utf8",
    );

    const session = new ClaudeCodeCodingSession({
      modelId: "sonnet",
      spawnSpec: { command: process.execPath, argsPrefix: [fakePlanCli] },
    });
    const events: RuntimeEvent[] = [];
    const res = await session.run(
      {
        attemptId: "att-plan-1",
        command: makeCmd("cmd-plan", "Design a boss fight", 3),
        workspaceDir,
        mode: "plan",
        baseRevision: 3,
        baseSourceRev: "rev-hash-abc123",
        systemPrompt: "Plan safely.",
        userPrompt: "Design a boss fight",
      },
      (ev) => events.push(ev),
    );

    expect(res.settled).toBe(true);
    expect(res.plan?.title).toBe("Add Boss Arena");
    expect(res.plan?.steps).toHaveLength(2);
    expect(res.plan?.baseSourceRev).toBe("rev-hash-abc123");
    expect(events.some((e) => e.type === "plan_proposed")).toBe(true);
    // Plan mode must NOT pollute cliSessionId
    expect(res.snapshot.adapterKind === "claude-code" && res.snapshot.cliSessionId).toBeNull();

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as { argv: string[] };
    const permIdx = captured.argv.indexOf("--permission-mode");
    expect(captured.argv[permIdx + 1]).toBe("plan");
    const toolsIdx = captured.argv.indexOf("--tools");
    expect(captured.argv[toolsIdx + 1]).toBe("Read,Glob,Grep");

    // Also verify questionnaire tag extraction
    const extracted = extractClaudePlanAndQuestionnaire(
      `Let me clarify first:\n<pressmake_questionnaire>\`\`\`json\n{"title":"Art Style","questions":[{"id":"q1","question":"Pick palette","options":["Neon","Pastel"],"multiSelect":false}]}\n\`\`\`</pressmake_questionnaire>`,
      { userPrompt: "Make a shooter", baseSourceRev: "src-rev-1", baseRevision: 1 },
    );
    expect(extracted.questionnaire?.title).toBe("Art Style");
    expect(extracted.questionnaire?.questions[0]?.options).toEqual(["Neon", "Pastel"]);
  });

  it("cancels an in-flight Claude Code CLI subprocess cleanly via cancel(attemptId)", async () => {
    const fakeSlowCli = path.join(tempRoot, "fake-claude-slow.mjs");
    await writeFile(
      fakeSlowCli,
      `
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "slow-1" }) + "\\n");
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    const session = new ClaudeCodeCodingSession({
      modelId: "sonnet",
      spawnSpec: { command: process.execPath, argsPrefix: [fakeSlowCli] },
    });

    const runPromise = session.run({
      attemptId: "att-cancel-1",
      command: makeCmd("cmd-cancel", "Build huge level", 1),
      workspaceDir,
      systemPrompt: "System",
      userPrompt: "Build huge level",
    });

    await new Promise((r) => setTimeout(r, 150));
    await session.cancel("att-cancel-1");
    const res = await runPromise;
    await session.awaitSettled("att-cancel-1");

    expect(res.disposition).toBe("cancelled");
    expect(res.cancelled).toBe(true);
    expect(res.settled).toBe(false);
  });
});
