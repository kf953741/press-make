import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  ExternalCliSnapshotSchema,
  RuntimeEventSchema,
  type ExecutionPlanProposal,
  type RuntimeEvent,
  type TurnCommand,
  type TurnQuestionnaire,
} from "@pressmake/protocol";
import {
  CLAUDE_CODE_CURATED_MODELS,
  ClaudeCodeCodingSession,
  ClaudeHostMcpBridge,
  buildClaudeCodeChildEnv,
  encodePngRgba,
  extractClaudePlanAndQuestionnaire,
  probeClaudeCodeStatus,
  type ClaudeExecFileFn,
  type UnifiedHostToolCallbacks,
} from "./index.js";
import { resolveClaudeCodeBinary } from "./claude-code/discovery.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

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

  it.each([".exe", ".cmd", ".bat"])("resolves Windows PATH %s directly using quoted, case-insensitive Path", async (suffix) => {
    const dir = "C:\\Program Files\\Claude";
    const bin = path.win32.join(dir, `claude${suffix}`);
    const comSpec = "C:\\Windows\\System32\\cmd.exe";
    const run = vi.fn<ClaudeExecFileFn>().mockResolvedValue({ stdout: "2.1.25 (Claude Code)\n", stderr: "" });
    const resolved = await resolveClaudeCodeBinary({
      platform: "win32",
      env: { Path: `C:\\Other;"${dir}"`, ComSpec: comSpec },
      isExecutableImpl: async (candidate) => candidate === bin,
      realpathImpl: async (candidate) => candidate,
      execFileImpl: run,
    });
    expect(resolved).toMatchObject({ path: bin, source: "path", version: "2.1.25" });
    expect(run).toHaveBeenCalledOnce();
    if (suffix === ".exe") {
      expect(run).toHaveBeenCalledWith(bin, ["--version"], expect.any(Object));
    } else {
      expect(run).toHaveBeenCalledWith(
        comSpec,
        ["/d", "/s", "/v:off", "/c", '""%PRESSMAKE_CLAUDE_PROBE_PATH%" --version"'],
        expect.objectContaining({ env: expect.objectContaining({ PRESSMAKE_CLAUDE_PROBE_PATH: bin }), windowsVerbatimArguments: true }),
      );
    }
  });

  it.skipIf(process.platform !== "win32").each([".cmd", ".bat"])("probes a real Windows %s shim in a directory with spaces", async (suffix) => {
    const binDir = path.join(tempRoot, "Claude CLI");
    await mkdir(binDir);
    const bin = path.join(binDir, `claude${suffix}`);
    await writeFile(bin, [
      "@echo off",
      'if "%1"=="--version" (',
      "  echo 2.1.25",
      "  exit /b 0",
      ")",
      'echo {"loggedIn":true,"email":"local@example.com"}',
    ].join("\r\n"));
    const status = await probeClaudeCodeStatus({
      env: buildClaudeCodeChildEnv({ ...process.env, PATH: `"${binDir}"` }),
    });
    expect(status).toMatchObject({ binaryPath: bin, version: "2.1.25", signedIn: true, source: "path" });
  });

  it.skipIf(process.platform === "win32")("skips a non-executable PATH file and resolves the login-shell binary", async () => {
    const bin = path.join(tempRoot, "claude");
    const shellBin = path.join(tempRoot, "shell-bin", "claude");
    await mkdir(path.dirname(shellBin));
    await writeFile(bin, "fixture");
    await chmod(bin, 0o600);
    await writeFile(shellBin, "fixture", { mode: 0o700 });
    const run = vi.fn<ClaudeExecFileFn>(async (_file, args) => ({
      stdout: args[0] === "-lc" ? `${shellBin}\n` : "2.1.25",
      stderr: "",
    }));
    const resolved = await resolveClaudeCodeBinary({ env: { PATH: tempRoot, SHELL: "/bin/sh" }, execFileImpl: run });
    expect(resolved).toMatchObject({ path: shellBin, source: "login-shell" });
    expect(run.mock.calls.map(([file]) => file)).toEqual(["/bin/sh", shellBin]);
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

    // Direct PATH hit skips spawning the login shell (`zsh -lc 'command -v claude'`) completely.
    const pathBin = "/opt/homebrew/bin/claude";
    const execPathHit = vi.fn<ClaudeExecFileFn>(async (file, args) => {
      if (file === pathBin && args[0] === "--version") {
        return { stdout: "2.1.25 (Claude Code)\n", stderr: "" };
      }
      if (file === pathBin && args.join(" ") === "auth status --json") {
        return { stdout: JSON.stringify({ loggedIn: true, email: "fast@studio.dev" }), stderr: "" };
      }
      throw new Error(`unexpected exec (login shell should have been skipped): ${file} ${args.join(" ")}`);
    });
    const pathStatus = await probeClaudeCodeStatus({
      platform: "darwin",
      env: { HOME: "/Users/tester", PATH: "/opt/homebrew/bin:/usr/bin", SHELL: "/bin/zsh" },
      isExecutableImpl: async (p) => p === pathBin,
      realpathImpl: async (p) => p,
      execFileImpl: execPathHit,
    });
    expect(pathStatus.found).toBe(true);
    expect(pathStatus.source).toBe("path");
    expect(pathStatus.signedIn).toBe(true);
    expect(execPathHit.mock.calls.some(([file]) => file === "/bin/zsh" || file === "/bin/sh")).toBe(false);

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

  it("ClaudeHostMcpBridge enforces auth/method/Host/size security, serves MCP tools/list & tools/call, filters Plan Mode, and cleans up", async () => {
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    const initialConfig = {
      schemaVersion: 1,
      specs: [
        { key: "gravity", label: "Gravity", type: "number", min: 100, max: 2000, step: 50 },
      ],
      values: { gravity: 900 },
    };
    await writeFile(
      path.join(workspaceDir, "src", "config.json"),
      JSON.stringify(initialConfig, null, 2),
      "utf8",
    );

    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const pngDataUrl = makeTinyPngDataUrl();
    const playtestMock = vi.fn(async () => ({
      ok: true,
      promotable: true,
      passedCount: 4,
      totalCount: 4,
      failedAssertions: [],
      consoleErrors: [],
      summary: "All 4 assertions passed",
      screenshotDataUrls: [pngDataUrl],
    }));
    const callbacks: UnifiedHostToolCallbacks = {
      playtestCandidate: playtestMock,
    };

    const execBridge = await ClaudeHostMcpBridge.start({
      workspaceDir,
      ops,
      mode: "execute",
      engineId: "phaser-2d",
      callbacks,
      tempDir: privateTmpDir,
    });

    const execConfigPath = execBridge.configPath;
    try {
      // Verify 0o600 temp config file structure & 256-bit Bearer token
      const cfgStat = await stat(execConfigPath);
      if (process.platform !== "win32") {
        expect(cfgStat.mode & 0o777).toBe(0o600);
      }
      const cfgJson = JSON.parse(await readFile(execConfigPath, "utf8")) as {
        mcpServers: {
          pressmake: {
            type: string;
            url: string;
            headers: { Authorization: string };
          };
        };
      };
      expect(cfgJson.mcpServers.pressmake.type).toBe("http");
      expect(cfgJson.mcpServers.pressmake.url).toBe(execBridge.url);
      expect(cfgJson.mcpServers.pressmake.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(cfgJson.mcpServers.pressmake.headers.Authorization).toBe(`Bearer ${execBridge.authToken}`);
      expect(execBridge.authToken).toMatch(/^[0-9a-f]{64}$/);

      const authHeader = { Authorization: `Bearer ${execBridge.authToken}` };
      const rpc = async (body: unknown, headers: Record<string, string> = authHeader) =>
        fetch(execBridge.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        });

      const endpointOrigin = new URL(execBridge.url).origin;
      const ping = { jsonrpc: "2.0", id: "headers", method: "ping" };
      expect((await rpc(ping, { ...authHeader, Origin: endpointOrigin, "MCP-Protocol-Version": "2025-03-26" })).status).toBe(200);
      expect((await rpc(ping, { ...authHeader, Origin: endpointOrigin + "/path" })).status).toBe(403);
      expect((await rpc(ping, { ...authHeader, Origin: endpointOrigin.replace("127.0.0.1", "localhost") })).status).toBe(403);
      expect((await rpc(ping, { ...authHeader, "MCP-Protocol-Version": "unsupported" })).status).toBe(400);
      const unknown = await rpc({
        jsonrpc: "2.0", id: "unknown", method: "tools/call",
        params: { name: " pressmake_playtest_candidate " },
      });
      expect(await unknown.json()).toMatchObject({ result: { isError: true } });
      expect(playtestMock).not.toHaveBeenCalled();

      // 405 on non-POST
      const getRes = await fetch(execBridge.url, { method: "GET", headers: authHeader });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST");

      // 401 without Bearer token & with wrong Bearer token
      const noAuthRes = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, {});
      expect(noAuthRes.status).toBe(401);
      const wrongAuthRes = await rpc(
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { Authorization: "Bearer deadbeef" },
      );
      expect(wrongAuthRes.status).toBe(401);

      // 403 on non-loopback Host header
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: execBridge.port,
            path: "/mcp",
            method: "POST",
            headers: {
              Host: "evil.example.com",
              Authorization: `Bearer ${execBridge.authToken}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      });
      expect(badHostStatus).toBe(403);

      // 413 when declared Content-Length exceeds 8 MiB
      const tooLargeStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: execBridge.port,
            path: "/mcp",
            method: "POST",
            headers: {
              Host: `127.0.0.1:${execBridge.port}`,
              Authorization: `Bearer ${execBridge.authToken}`,
              "Content-Type": "application/json",
              "Content-Length": String(9 * 1024 * 1024),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", (err) => {
          // Server may close socket immediately after sending 413
          if ((err as NodeJS.ErrnoException).code === "EPIPE") return;
          reject(err);
        });
        req.end();
      });
      expect(tooLargeStatus).toBe(413);

      // initialize + notifications/initialized + ping
      const initRes = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" } },
      });
      expect(initRes.status).toBe(200);
      const initPayload = (await initRes.json()) as {
        result: {
          protocolVersion: string;
          capabilities: { tools: Record<string, unknown> };
          serverInfo: { name: string; version: string };
        };
      };
      expect(initPayload.result.protocolVersion).toBe("2025-03-26");
      expect(initPayload.result.capabilities).toEqual({ tools: {} });
      expect(initPayload.result.serverInfo).toEqual({ name: "pressmake-host", version: "0.1.0" });

      const notifRes = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      expect([202, 204]).toContain(notifRes.status);

      const pingRes = await rpc({ jsonrpc: "2.0", id: 2, method: "ping" });
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

      // tools/list in execute mode exposes read + write + playtest tools, NOT plan tools
      const listRes = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      const listPayload = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      const execToolNames = listPayload.result.tools.map((t) => t.name);
      expect(execToolNames).toContain("pressmake_get_stage_context");
      expect(execToolNames).toContain("pressmake_update_tuning_config");
      expect(execToolNames).toContain("pressmake_playtest_candidate");
      expect(execToolNames).not.toContain("pressmake_submit_plan");
      expect(execToolNames).not.toContain("pressmake_ask_questionnaire");

      // tools/call: pressmake_get_stage_context
      const ctxRes = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "pressmake_get_stage_context", arguments: {} },
      });
      const ctxPayload = (await ctxRes.json()) as {
        result: { isError: boolean; content: Array<{ type: string; text?: string }> };
      };
      expect(ctxPayload.result.isError).toBe(false);
      const parsedStage = JSON.parse(ctxPayload.result.content[0]!.text!) as {
        config: { values: { gravity: number } };
        engineId: string;
        mode: string;
      };
      expect(parsedStage.config.values.gravity).toBe(900);
      expect(parsedStage.engineId).toBe("phaser-2d");
      expect(parsedStage.mode).toBe("execute");

      // tools/call: pressmake_playtest_candidate returns BOTH text & MCP image content blocks
      const ptRes = await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "pressmake_playtest_candidate", arguments: { seed: 42 } },
      });
      const ptPayload = (await ptRes.json()) as {
        result: {
          isError: boolean;
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        };
      };
      expect(ptPayload.result.isError).toBe(false);
      expect(ptPayload.result.content[0]?.type).toBe("text");
      expect(ptPayload.result.content[0]?.text).toContain("All 4 assertions passed");
      expect(ptPayload.result.content[1]?.type).toBe("image");
      expect(ptPayload.result.content[1]?.mimeType).toBe("image/png");
      expect((ptPayload.result.content[1]?.data ?? "").length).toBeGreaterThan(20);
      expect(playtestMock).toHaveBeenCalledWith(expect.objectContaining({ candidateWorkspaceDir: workspaceDir, seed: 42 }));
    } finally {
      await execBridge.close();
    }
    await expect(stat(execConfigPath)).rejects.toThrow();

    // Plan Mode bridge: strictly read-only + pressmake_submit_plan + pressmake_ask_questionnaire
    let capturedPlan: ExecutionPlanProposal | undefined;
    let capturedQuestion: TurnQuestionnaire | undefined;
    const planBridge = await ClaudeHostMcpBridge.start({
      workspaceDir,
      ops,
      mode: "plan",
      engineId: "phaser-2d",
      baseSourceRev: "rev-plan-777",
      baseRevision: 5,
      userPrompt: "Design level 2",
      callbacks: {
        playtestCandidate: playtestMock,
        onPlanProposed: (p) => {
          capturedPlan = p;
        },
        onQuestionnaire: (q) => {
          capturedQuestion = q;
        },
      },
      tempDir: privateTmpDir,
    });
    const planConfigPath = planBridge.configPath;
    try {
      const planRpc = (body: unknown) =>
        fetch(planBridge.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${planBridge.authToken}`,
          },
          body: JSON.stringify(body),
        });

      const listRes = await planRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const listPayload = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      const planToolNames = listPayload.result.tools.map((t) => t.name);
      expect(planToolNames).toContain("pressmake_get_stage_context");
      expect(planToolNames).toContain("pressmake_submit_plan");
      expect(planToolNames).toContain("pressmake_ask_questionnaire");
      expect(planToolNames).not.toContain("pressmake_update_tuning_config");
      expect(planToolNames).not.toContain("pressmake_playtest_candidate");
      expect(planToolNames).not.toContain("pressmake_generate_audio");

      // Attempting write tool in Plan Mode is blocked cleanly
      const blockedRes = await planRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "pressmake_update_tuning_config", arguments: { patch: { gravity: 1200 } } },
      });
      const blockedPayload = (await blockedRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(blockedPayload.result.isError).toBe(true);
      expect(blockedPayload.result.content[0]?.text).toMatch(/blocked in Plan Mode/i);
      const cfgAfterBlocked = JSON.parse(
        await readFile(path.join(workspaceDir, "src", "config.json"), "utf8"),
      ) as { values: { gravity: number } };
      expect(cfgAfterBlocked.values.gravity).toBe(900);

      // Submitting plan via MCP captures plan and invokes callback
      const submitRes = await planRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "pressmake_submit_plan",
          arguments: {
            title: "Level 2 Overhaul",
            summary: "Add moving platforms and checkpoint lantern.",
            steps: [
              { id: "s1", title: "Add Platforms", detail: "Implement sine-wave platform movement in src/level2.ts." },
            ],
          },
        },
      });
      const submitPayload = (await submitRes.json()) as { result: { isError: boolean } };
      expect(submitPayload.result.isError).toBe(false);
      expect(planBridge.plan?.title).toBe("Level 2 Overhaul");
      expect(planBridge.plan?.baseSourceRev).toBe("rev-plan-777");
      expect(planBridge.plan?.baseRevision).toBe(5);
      expect(capturedPlan?.planId).toBe(planBridge.plan?.planId);

      // Asking questionnaire via MCP captures questionnaire and invokes callback
      const qRes = await planRpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "pressmake_ask_questionnaire",
          arguments: {
            title: "Difficulty",
            questions: [
              { id: "q1", question: "Target difficulty?", options: ["Casual", "Hardcore"], multiSelect: false },
            ],
          },
        },
      });
      expect(((await qRes.json()) as { result: { isError: boolean } }).result.isError).toBe(false);
      expect(planBridge.questionnaire?.title).toBe("Difficulty");
      expect(capturedQuestion?.questionnaireId).toBe(planBridge.questionnaire?.questionnaireId);
    } finally {
      await planBridge.close();
    }
    await expect(stat(planConfigPath)).rejects.toThrow();
  });

  it("ClaudeCodeCodingSession wires --mcp-config (0o600), invokes MCP host tools in plan & execute modes, and cleans up temp config", async () => {
    const planCaptureFile = path.join(tempRoot, "mcp-plan-capture.json");
    const execCaptureFile = path.join(tempRoot, "mcp-exec-capture.json");
    const fakeMcpCli = path.join(tempRoot, "fake-claude-mcp.mjs");
    await writeFile(
      fakeMcpCli,
      `
import fs from "node:fs";
const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf("--mcp-config");
if (mcpIdx === -1 || !argv[mcpIdx + 1]) throw new Error("missing --mcp-config");
const cfgPath = argv[mcpIdx + 1];
const cfgMode = fs.statSync(cfgPath).mode & 0o777;
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const srv = cfg.mcpServers.pressmake;
const headers = { "Content-Type": "application/json", ...srv.headers };
const rpc = async (body) => {
  const r = await fetch(srv.url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
};
const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const toolNames = list.json.result.tools.map((t) => t.name);
const permIdx = argv.indexOf("--permission-mode");
const isPlan = permIdx !== -1 && argv[permIdx + 1] === "plan";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (isPlan) {
  write({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_plan_1", name: "mcp__pressmake__pressmake_submit_plan", input: { title: "MCP Boss Plan" } },
      ],
    },
  });
  const callRes = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "pressmake_submit_plan",
      arguments: {
        title: "MCP Boss Plan",
        summary: "Submitted directly over loopback MCP bridge.",
        steps: [
          { id: "s1", title: "Spawn Boss", detail: "Add boss arena wave logic." },
          { id: "s2", title: "Playtest", detail: "Verify victory condition." },
        ],
      },
    },
  });
  write({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_plan_1", content: callRes.json.result.content[0].text, is_error: false },
      ],
    },
  });
  fs.writeFileSync(${JSON.stringify(planCaptureFile)}, JSON.stringify({ argv, cfgPath, cfgMode, initStatus: init.status, toolNames, callRes: callRes.json }));
  // Also include a different XML plan tag to verify MCP capture takes precedence!
  write({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{
        type: "text",
        text: "Plan submitted via MCP.\\n<pressmake_plan>" + JSON.stringify({ title: "Fallback XML Plan", summary: "Should not win", steps: [{ id: "x1", title: "XML", detail: "XML" }] }) + "</pressmake_plan>",
      }],
    },
  });
  write({ type: "result", subtype: "success", is_error: false, session_id: "mcp-plan-sess", result: "Plan submitted via MCP." });
} else {
  write({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_pt_1", name: "mcp__pressmake__pressmake_playtest_candidate", input: { seed: 99, sceneId: "arena" } },
      ],
    },
  });
  const callRes = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "pressmake_playtest_candidate",
      arguments: { seed: 99, sceneId: "arena" },
    },
  });
  write({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_pt_1", content: callRes.json.result.content[0].text, is_error: false },
      ],
    },
  });
  fs.writeFileSync(${JSON.stringify(execCaptureFile)}, JSON.stringify({ argv, cfgPath, cfgMode, initStatus: init.status, toolNames, callRes: callRes.json }));
  write({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Playtest passed via MCP." }],
    },
  });
  write({ type: "result", subtype: "success", is_error: false, session_id: "mcp-exec-sess", result: "Playtest passed via MCP." });
}
`,
      "utf8",
    );

    const pngDataUrl = makeTinyPngDataUrl();
    const playtestCandidate = vi.fn(async () => ({
      ok: true,
      promotable: true,
      passedCount: 6,
      totalCount: 6,
      failedAssertions: [],
      consoleErrors: [],
      summary: "6/6 arena assertions passed",
      screenshotDataUrls: [pngDataUrl],
    }));
    const onPlanProposed = vi.fn();

    // 1. Plan Mode with hostToolCallbacks passed on options
    const planSession = new ClaudeCodeCodingSession({
      modelId: "sonnet",
      engineId: "phaser-2d",
      hostToolCallbacks: { playtestCandidate, onPlanProposed },
      spawnSpec: { command: process.execPath, argsPrefix: [fakeMcpCli] },
    });
    const planEvents: RuntimeEvent[] = [];
    const planRes = await planSession.run(
      {
        attemptId: "att-mcp-plan",
        command: makeCmd("cmd-mcp-plan", "Plan boss fight", 4),
        workspaceDir,
        mode: "plan",
        baseRevision: 4,
        baseSourceRev: "rev-mcp-plan-4",
        systemPrompt: "Plan with MCP tools.",
        userPrompt: "Plan boss fight",
      },
      (ev) => {
        RuntimeEventSchema.parse(ev);
        planEvents.push(ev);
      },
    );

    expect(planRes.settled).toBe(true);
    expect(planRes.plan?.title).toBe("MCP Boss Plan");
    expect(planRes.plan?.steps).toHaveLength(2);
    expect(planRes.plan?.baseSourceRev).toBe("rev-mcp-plan-4");
    expect(onPlanProposed).toHaveBeenCalledTimes(1);
    expect(planEvents.filter((e) => e.type === "plan_proposed")).toHaveLength(1);
    // Verify clean single tool_started & tool_finished with normalized pressmake tool name (no duplicate)
    const planToolStarts = planEvents.filter((e) => e.type === "tool_started");
    const planToolEnds = planEvents.filter((e) => e.type === "tool_finished");
    expect(planToolStarts).toHaveLength(1);
    expect(planToolStarts[0]?.type === "tool_started" && planToolStarts[0].toolName).toBe("pressmake_submit_plan");
    expect(planToolEnds).toHaveLength(1);
    expect(planToolEnds[0]?.type === "tool_finished" && planToolEnds[0].toolName).toBe("pressmake_submit_plan");
    expect(planToolEnds[0]?.type === "tool_finished" && planToolEnds[0].ok).toBe(true);

    const planCaptured = JSON.parse(await readFile(planCaptureFile, "utf8")) as {
      argv: string[];
      cfgPath: string;
      cfgMode: number;
      initStatus: number;
      toolNames: string[];
    };
    expect(planCaptured.initStatus).toBe(200);
    expect(planCaptured.argv).toContain("--permission-mode");
    expect(planCaptured.argv[planCaptured.argv.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(planCaptured.argv).toContain("--tools");
    expect(planCaptured.argv[planCaptured.argv.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    expect(planCaptured.argv).toContain("--mcp-config");
    expect(planCaptured.argv).toContain("--allowedTools");
    expect(planCaptured.argv[planCaptured.argv.indexOf("--allowedTools") + 1]).toBe("mcp__pressmake__*");
    if (process.platform !== "win32") {
      expect(planCaptured.cfgMode).toBe(0o600);
    }
    expect(planCaptured.toolNames).toContain("pressmake_submit_plan");
    expect(planCaptured.toolNames).not.toContain("pressmake_playtest_candidate");
    // Temp MCP config file MUST be deleted on completion
    await expect(stat(planCaptured.cfgPath)).rejects.toThrow();

    // 2. Execute Mode with callbacksOverride on run()
    const execSession = new ClaudeCodeCodingSession({
      modelId: "sonnet",
      engineId: "phaser-2d",
      spawnSpec: { command: process.execPath, argsPrefix: [fakeMcpCli] },
    });
    const execEvents: RuntimeEvent[] = [];
    const execRes = await execSession.run(
      {
        attemptId: "att-mcp-exec",
        command: makeCmd("cmd-mcp-exec", "Implement boss fight", 4),
        workspaceDir,
        mode: "execute",
        baseRevision: 4,
        nextRevision: 5,
        systemPrompt: "Build with MCP tools.",
        userPrompt: "Implement boss fight",
      },
      (ev) => {
        RuntimeEventSchema.parse(ev);
        execEvents.push(ev);
      },
      { playtestCandidate },
    );

    expect(execRes.settled).toBe(true);
    expect(execRes.finalText).toContain("Playtest passed via MCP");
    expect(playtestCandidate).toHaveBeenCalledTimes(1);
    expect(playtestCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ candidateWorkspaceDir: workspaceDir, seed: 99, sceneId: "arena" }),
    );
    const execToolStarts = execEvents.filter((e) => e.type === "tool_started");
    const execToolEnds = execEvents.filter((e) => e.type === "tool_finished");
    expect(execToolStarts).toHaveLength(1);
    expect(execToolStarts[0]?.type === "tool_started" && execToolStarts[0].toolName).toBe("pressmake_playtest_candidate");
    expect(execToolStarts[0]?.type === "tool_started" && execToolStarts[0].target).toBe("arena");
    expect(execToolEnds).toHaveLength(1);
    expect(execToolEnds[0]?.type === "tool_finished" && execToolEnds[0].toolName).toBe("pressmake_playtest_candidate");
    expect(execToolEnds[0]?.type === "tool_finished" && execToolEnds[0].ok).toBe(true);

    const execCaptured = JSON.parse(await readFile(execCaptureFile, "utf8")) as {
      argv: string[];
      cfgPath: string;
      cfgMode: number;
      toolNames: string[];
      callRes: {
        result: {
          isError: boolean;
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        };
      };
    };
    if (process.platform !== "win32") {
      expect(execCaptured.cfgMode).toBe(0o600);
    }
    expect(execCaptured.argv).toContain("--mcp-config");
    expect(execCaptured.argv[execCaptured.argv.indexOf("--allowedTools") + 1]).toBe("mcp__pressmake__*");
    expect(execCaptured.toolNames).toContain("pressmake_playtest_candidate");
    expect(execCaptured.callRes.result.isError).toBe(false);
    expect(execCaptured.callRes.result.content[0]?.type).toBe("text");
    expect(execCaptured.callRes.result.content[1]?.type).toBe("image");
    expect(execCaptured.callRes.result.content[1]?.mimeType).toBe("image/png");
    // Temp MCP config file MUST be deleted on completion
    await expect(stat(execCaptured.cfgPath)).rejects.toThrow();
  });
  it("aborts an in-flight concurrent MCP batch, rejects post-close batches, and drains before releasing its private dir", async () => {
    const startedImg = deferred<AbortSignal>();
    const startedPlaytest = deferred<AbortSignal>();
    const release = deferred<void>();
    const abandoned = path.join(privateTmpDir, "pressmake-claude-mcp-2147483647-retired");
    await mkdir(abandoned, { mode: 0o700 });
    await writeFile(path.join(abandoned, "mcp.json"), "expired");
    const latePlaytest = vi.fn();
    let playtestCalls = 0;
    const bridge = await ClaudeHostMcpBridge.start({
      workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute", tempDir: privateTmpDir,
      callbacks: {
        playtestCandidate: async (opts) => {
          playtestCalls += 1;
          if (playtestCalls === 1) {
            startedPlaytest.resolve(opts!.signal!);
            await release.promise;
            return {
              ok: false,
              promotable: false,
              passedCount: 0,
              totalCount: 1,
              failedAssertions: ["aborted"],
              consoleErrors: [],
              summary: "aborted",
              screenshotDataUrls: [],
            };
          }
          latePlaytest();
          return {
            ok: true,
            promotable: true,
            passedCount: 1,
            totalCount: 1,
            failedAssertions: [],
            consoleErrors: [],
            summary: "unexpected",
            screenshotDataUrls: [],
          };
        },
        generateImage: async ({ signal }) => {
          startedImg.resolve(signal!);
          await release.promise;
          return {
            bytesBase64: makeTinyPngDataUrl().split(",")[1]!, mediaType: "image/png",
            provider: "fixture", model: "fixture",
          };
        },
      },
    });
    await expect(stat(abandoned)).rejects.toThrow();
    if (process.platform !== "win32") expect((await stat(path.dirname(bridge.configPath))).mode & 0o777).toBe(0o700);
    const queued = fetch(bridge.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "pressmake_generate_image", arguments: { prompt: "A square", outputPath: "assets/late.png" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pressmake_playtest_candidate" } },
      ]),
    }).then(response => response.text(), () => "");
    try {
      const [imgSignal, playtestSignal] = await Promise.all([startedImg.promise, startedPlaytest.promise]);
      const closed = vi.fn();
      const closing = bridge.close().then(closed);
      expect(imgSignal.aborted).toBe(true);
      expect(playtestSignal.aborted).toBe(true);
      // Any new request sent after close() starts MUST be rejected without invoking tools
      await fetch(bridge.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify([{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pressmake_playtest_candidate" } }]),
      }).catch(() => {});
      await queued;
      expect(closed).not.toHaveBeenCalled();
      release.resolve();
      await closing;
      expect(latePlaytest).not.toHaveBeenCalled();
      await expect(stat(path.join(workspaceDir, "assets", "late.png"))).rejects.toThrow();
    } finally {
      release.resolve();
      await bridge.close();
    }
  });

  it("executes JSON-RPC batch tool calls concurrently via Promise.all while preserving response order and error isolation", async () => {
    const secondStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const order: string[] = [];
    const bridge = await ClaudeHostMcpBridge.start({
      workspaceDir,
      ops: createRestrictedWorkspaceOps(workspaceDir),
      mode: "execute",
      toolSurface: "unified",
      tempDir: privateTmpDir,
      onToolStarted: ({ args }) => {
        if (args.prompt === "crash") throw new Error("fixture crash");
      },
      onToolFinished: ({ text }) => {
        if (text.includes("fixture crash")) throw new Error("fixture listener failure");
      },
      callbacks: {
        generateImage: async ({ prompt }) => {
          if (prompt === "first") {
            order.push("start:first");
            // Wait until second call is ALSO in-flight — deadlocks under serial `for ... await`!
            await secondStarted.promise;
            await releaseFirst.promise;
            order.push("end:first");
          } else {
            order.push("start:second");
            secondStarted.resolve();
            order.push("end:second");
            // Complete the second call before releasing the first.
            releaseFirst.resolve();
          }
          return {
            bytesBase64: makeTinyPngDataUrl().split(",")[1]!,
            mediaType: "image/png",
            provider: "fixture",
            model: "fixture",
          };
        },
      },
    });
    try {
      const rpc = (message: unknown) => fetch(bridge.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(message),
      });
      const crash = {
        jsonrpc: "2.0",
        id: "crash",
        method: "tools/call",
        params: { name: "pressmake_asset", arguments: { action: "generate_image", prompt: "crash", outputPath: "assets/crash.png" } },
      };
      const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
      const res = await rpc([
        {
          jsonrpc: "2.0",
          id: "req-1",
          method: "tools/call",
          params: { name: "pressmake_asset", arguments: { action: "generate_image", prompt: "first", outputPath: "assets/first.png" } },
        },
        { jsonrpc: "2.0", id: "req-err", method: "unknown/method" },
        notification,
        crash,
        { jsonrpc: "2.0", id: true, method: "ping" },
        {
          jsonrpc: "2.0",
          id: "req-2",
          method: "tools/call",
          params: { name: "pressmake_asset", arguments: { action: "generate_image", prompt: "second", outputPath: "assets/second.png" } },
        },
      ]);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{ id: string | null; result?: { isError?: boolean }; error?: { code: number } }>;
      expect(body.map((item) => item.id)).toEqual(["req-1", "req-err", "crash", null, "req-2"]);
      expect(body[0]?.result?.isError).toBe(false);
      expect(body[1]?.error?.code).toBe(-32601);
      expect(body[2]?.error).toEqual({ code: -32603, message: "Internal error" });
      expect(body[3]?.error?.code).toBe(-32600);
      expect(body[4]?.result?.isError).toBe(false);
      // Both calls overlapped concurrently and second finished before first!
      expect(order.indexOf("start:second")).toBeLessThan(order.indexOf("end:first"));
      expect(order.indexOf("end:second")).toBeLessThan(order.indexOf("end:first"));

      for (const message of [notification, [notification, { jsonrpc: "2.0", method: "ping" }]]) {
        const response = await rpc(message);
        expect(response.status).toBe(202);
        expect(await response.text()).toBe("");
      }
      const emptyBatch = await rpc([]);
      expect(await emptyBatch.json()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      const singleFailure = await rpc(crash);
      expect(await singleFailure.json()).toEqual({ jsonrpc: "2.0", id: "crash", error: { code: -32603, message: "Internal error" } });
      const nullId = await rpc({ jsonrpc: "2.0", id: null, method: "ping" });
      expect(await nullId.json()).toEqual({ jsonrpc: "2.0", id: null, result: {} });
    } finally {
      releaseFirst.resolve();
      await bridge.close();
    }
  });

  it("aborts host work on a Claude watchdog timeout and waits for it to drain", async () => {
    const script = path.join(tempRoot, "wait-on-host.mjs");
    await writeFile(script, `
      import { readFileSync } from "node:fs";
      const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.pressmake;
      await fetch(config.url, {
        method: "POST", headers: { ...config.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pressmake_playtest_candidate" } }),
      });
    `);
    const observedAbort = deferred<void>();
    const release = deferred<void>();
    const session = new ClaudeCodeCodingSession({
      spawnSpec: { command: process.execPath, argsPrefix: [script] },
      maxTurnTimeoutMs: 2000,
      hostToolCallbacks: {
        playtestCandidate: async (opts) => {
          if (opts?.signal?.aborted) observedAbort.resolve();
          else opts?.signal?.addEventListener("abort", () => observedAbort.resolve(), { once: true });
          await release.promise;
          return { ok: false, promotable: false, passedCount: 0, totalCount: 0, failedAssertions: [],
            consoleErrors: [], summary: "aborted", screenshotDataUrls: [] };
        },
      },
    });
    const finished = vi.fn();
    const run = session.run({
      attemptId: "watchdog", command: makeCmd("watchdog", "Playtest"), workspaceDir, privateTmpDir,
      systemPrompt: "", userPrompt: "Playtest",
    });
    void run.then(finished);
    try {
      await observedAbort.promise;
      expect(finished).not.toHaveBeenCalled();
      release.resolve();
      await expect(run).resolves.toMatchObject({ disposition: "failed", errorMessage: expect.stringContaining("maximum turn") });
    } finally {
      release.resolve();
      await run;
    }
  });

  it.each(["stdout", "stderr"])("redacts split bridge credentials in Claude %s and preserves inherited proxy bypass entries", async stream => {
    const script = path.join(tempRoot, `echo-credential-${stream}.mjs`);
    await writeFile(script, `
      import { readFileSync } from "node:fs";
      const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.pressmake;
      const token = config.headers.Authorization.slice(7);
      const bypass = (process.env.NO_PROXY ?? "").split(",");
      if (!["internal.test", "alt.test", "db.test", "127.0.0.1", "localhost", "::1"].every(host => bypass.includes(host))) {
        throw new Error("missing proxy bypass entry");
      }
      if (${stream === "stdout"}) {
        for (const part of [token.slice(0, 25), token.slice(25)]) {
          console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: part } } }));
        }
        console.log(JSON.stringify({ type: "result", subtype: "success", result: token }));
      } else {
        process.stderr.write(token.slice(0, 25));
        await new Promise(resolve => setTimeout(resolve, 15));
        process.stderr.write(token.slice(25));
        process.exitCode = 1;
      }
    `);
    const session = new ClaudeCodeCodingSession({
      env: { ...buildClaudeCodeChildEnv(), NO_PROXY: "internal.test;alt.test", no_proxy: "db.test,localhost" },
      spawnSpec: { command: process.execPath, argsPrefix: [script] },
      hostToolCallbacks: {},
    });
    const events: RuntimeEvent[] = [];
    const result = await session.run({
      attemptId: "redaction", command: makeCmd("redaction", "Inspect"), workspaceDir, privateTmpDir,
      systemPrompt: "", userPrompt: "Inspect",
    }, event => events.push(event));
    expect(result.settled).toBe(stream === "stdout");
    const visible = JSON.stringify({ result, events });
    expect(visible).toContain("[REDACTED_SECRET]");
    expect(/[a-f0-9]{64}/.test(visible)).toBe(false);
  });

  it("isolates mode='text' with --tools \"\", no MCP bridge, no Plan Mode instructions, and no session resume", async () => {
    const script = path.join(tempRoot, "echo-text-mode.mjs");
    await writeFile(script, `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "text-ephemeral-1" }));
      console.log(JSON.stringify({ type: "result", subtype: "success", result: JSON.stringify({ args }) }));
    `, "utf8");
    const session = new ClaudeCodeCodingSession({
      effort: "max",
      spawnSpec: { command: process.execPath, argsPrefix: [script] },
      hostToolCallbacks: { onPlanProposed: vi.fn(), onQuestionnaire: vi.fn() },
    });
    const res = await session.run({
      attemptId: "att-text-mode",
      mode: "text",
      command: makeCmd("cmd-text", "Expand prompt"),
      workspaceDir,
      privateTmpDir,
      systemPrompt: "ONLY_OUTPUT_ENHANCED_PROMPT",
      userPrompt: "Make a cozy voxel cafe",
    });
    expect(res.settled, res.errorMessage).toBe(true);
    const { args } = JSON.parse(res.finalText) as { args: string[] };
    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThanOrEqual(0);
    expect(args[toolsIdx + 1]).toBe("");
    const effortIdx = args.indexOf("--effort");
    expect(effortIdx).toBeGreaterThanOrEqual(0);
    expect(args[effortIdx + 1]).toBe("medium");
    expect(args).toContain("--permission-mode");
    expect(args).not.toContain("--mcp-config");
    expect(args).not.toContain("--resume");
    const sysIdx = args.indexOf("--append-system-prompt");
    expect(sysIdx).toBeGreaterThanOrEqual(0);
    expect(args[sysIdx + 1]).toBe("ONLY_OUTPUT_ENHANCED_PROMPT");
    expect(args[sysIdx + 1]).not.toContain("pressmake_submit_plan");
    expect(args[sysIdx + 1]).not.toContain("pressmake_ask_questionnaire");
    expect(res.plan).toBeUndefined();
    expect(res.questionnaire).toBeUndefined();
  });

});
