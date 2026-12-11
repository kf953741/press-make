import { randomFillSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingRunResult, RuntimeEvent, TurnCommand } from "@pressmake/protocol";
import { sha256FileStreaming } from "@pressmake/protocol/node";
import { resolveHealthyTempDir } from "./codex/discovery.js";
import * as codexImages from "./codex/images.js";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  BYOK_PRESETS,
  CODEX_ISOLATION_CONFIG,
  CODEX_MEMORY_ISOLATION_VERSION,
  CodexCodingSession,
  CodexServerPool,
  buildCodexPoolFingerprint,
  codexProjectPoolKey,
  PiCodingSession,
  StreamingSecretRedactor,
  buildCodexChildEnv,
  createConfiguredModelRuntime,
  decodePngRgba,
  discoverByokModels,
  executeUnifiedHostTool,
  encodePngRgba,
  generateImageWithCodex,
  generateProceduralWavAudio,
  probeCodexStatus,
  processImageInWorkspace,
  readCodexImage,
  redactSecrets,
  redactSessionSnapshot,
  searchAssetLibrary,
  testByokConnection,
  useAssetFromLibrary,
} from "./index.js";

it.skipIf(process.platform !== "darwin")("reproduces the zsh path loop failure and verifies the renamed variable", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "pressmake-zsh-path-"));
  try {
    await writeFile(path.join(fixture, "input"), "kart fixture\n");
    const run = (variable: string) => spawnSync("/bin/zsh", [
      "-fc", `for ${variable} in /not-a-command-search-dir; do cp input output && command -v sed; done`,
    ], { cwd: fixture, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    const before = run("path");
    expect(before.status).toBe(127);
    expect(before.stderr).toMatch(/command not found: cp/);
    await expect(lstat(path.join(fixture, "output"))).rejects.toMatchObject({ code: "ENOENT" });
    const after = run("candidate_dir");
    expect(after.status).toBe(0);
    expect(after.stdout.trim()).toBe("/usr/bin/sed");
    await expect(readFile(path.join(fixture, "output"), "utf8")).resolves.toBe("kart fixture\n");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeRealPng(w = 16, h = 16): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 4] = 230;
      raw[row + 1 + x * 4 + 1] = 170;
      raw[row + 1 + x * 4 + 2] = 80;
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const FAKE_CODEX_SERVER_JS = `
import readline from "node:readline";
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";

const mode = process.env.FAKE_CODEX_MODE || "full";
const pngB64 = process.env.FAKE_CODEX_PNG_B64 || "";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadCounter = 0;
let lastStartParams = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake-codex/0.172.0" } });
    return;
  }
  if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { mcp_servers: { external_tool: { enabled: true } } } } });
    return;
  }
  if (msg.method === "model/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "account/read") {
    send({
      id: msg.id,
      result: mode === "signed-out" ? { account: null } : { account: { email: "creator@example.com" } },
    });
    return;
  }
  if (msg.method === "skills/extraRoots/set") {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "thread/start") {
    lastStartParams = msg.params;
    const tid = "thr_" + (++threadCounter);
    const activeId = mode === "bad-profile" ? ":wrong" : msg.params.permissions;
    const sandbox =
      mode === "bad-sandbox"
        ? { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
        : { type: "workspaceWrite", writableRoots: [process.env.TMPDIR], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    send({ id: msg.id, result: { thread: { id: tid }, activePermissionProfile: { id: activeId }, sandbox } });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    send({ id: msg.id, result: { turn: { id: "turn_1" } } });
    if (mode === "inline-image") {
      const notifications = [
        { method: "item/completed", params: { threadId: tid, turnId: "turn_1", item: { id: "img_1", type: "imageGeneration", status: "completed", result: pngB64 } } },
        { method: "turn/completed", params: { threadId: tid, turn: { id: "turn_1", status: "completed" } } },
      ];
      process.stdout.write(notifications.map((value) => JSON.stringify(value) + "\\n").join(""));
      return;
    }
    if (mode === "image-only") {
      // Assert dangerous tools were disabled & external MCP disabled & reference image received
      const cfg = lastStartParams?.config || {};
      const ok =
        cfg["features.memories"] === false &&
        cfg["memories.use_memories"] === false &&
        cfg["memories.generate_memories"] === false &&
        cfg["features.image_generation"] === true &&
        cfg["features.shell_tool"] === false &&
        cfg["features.unified_exec"] === false &&
        cfg["features.multi_agent"] === false &&
        cfg["mcp_servers.external_tool.enabled"] === false &&
        Array.isArray(lastStartParams?.dynamicTools) &&
        lastStartParams.dynamicTools.length === 0;
      if (!ok) {
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: "turn_1", status: "failed", error: { message: "Sandbox config check failed" } } } });
        return;
      }
      send({
        method: "item/completed",
        params: { threadId: tid, turnId: "turn_1", item: { id: "img_1", type: "imageGeneration", status: "completed", result: pngB64, revisedPrompt: "Glowing lantern sailboat" } },
      });
      send({ method: "turn/completed", params: { threadId: tid, turn: { id: "turn_1", status: "completed" } } });
      return;
    }

    // Call dynamic tool pressmake_update_tuning_config first, then finish turn with inline image!
    send({
      id: "srv_call_1",
      method: "item/tool/call",
      params: {
        threadId: tid,
        turnId: "turn_1",
        callId: "c1",
        tool: "pressmake_update_tuning_config",
        arguments: { patch: { turnRate: 4.2 } },
      },
    });
    return;
  }
  if (msg.id === "srv_call_1") {
    const tid = "thr_" + threadCounter;
    writeFileSync(path.join(process.cwd(), "src", "codex-note.txt"), "edited-by-codex\\n", "utf8");
    if (process.env.FAKE_CODEX_MUTATE_LARGE === "1") {
      const fd = openSync(path.join(process.cwd(), "assets", "modified.glb"), "r+");
      try { writeSync(fd, Buffer.from("glTF"), 0, 4, 1024); } finally { closeSync(fd); }
    }
    send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId: "turn_1", delta: "Updated sailboat steering and generated art." } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: tid, turnId: "turn_1", tokenUsage: { last: { inputTokens: 320, outputTokens: 85 } } } });
    send({
      method: "item/completed",
      params: { threadId: tid, turnId: "turn_1", item: { id: "img_inline", type: "imageGeneration", status: "completed", result: pngB64, revisedPrompt: "Lantern boat" } },
    });
    send({ method: "turn/completed", params: { threadId: tid, turn: { id: "turn_1", status: "completed" } } });
  }
});
`;

describe("@pressmake/agent — BYOK presets, Codex CLI app-server, dual-channel image gen & safety", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-codex-test-"));
  });

  it.each(["raw", "URL", "Base64"] as const)("holds back the full %s variant of a long credential", (encoding) => {
    const secret = encoding === "URL"
      ? "fixture/" + "密".repeat(800)
      : "fixture-" + "abcDEF49".repeat(330) + "-tail";
    const variant = {
      raw: secret,
      URL: encodeURIComponent(secret),
      Base64: Buffer.from(secret).toString("base64"),
    }[encoding];
    expect(variant.length).toBeGreaterThan(2048);
    const redactor = new StreamingSecretRedactor([secret]);
    const input = "before " + variant + " after";
    let output = "";
    for (let i = 0; i < input.length; i += 137) {
      output += redactor.push(input.slice(i, i + 137));
    }
    output += redactor.flush();
    const expected = "before [REDACTED_SECRET] after";
    expect(output).toHaveLength(expected.length);
    expect(output).toBe(expected);
  });

  it("redacts escaped credentials in parsed snapshot strings and in malformed JSON", () => {
    const secret = 'fixture "quoted" \\path\nnext line';
    const snapshot = {
      formatVersion: 1 as const,
      adapterKind: "mock" as const,
      provider: "mock",
      modelId: "fixture",
      activeLeafId: null,
      savedAt: new Date().toISOString(),
      headerJson: JSON.stringify({ description: secret, [secret]: null }),
      entriesJson: JSON.stringify([{ content: [{ text: "before " + secret + " after" }] }]),
    };
    const redacted = redactSessionSnapshot(snapshot, [secret, "null"]);
    if (redacted.adapterKind !== "mock") throw new Error("Expected a mock snapshot");
    expect(JSON.parse(redacted.headerJson)).toEqual({
      description: "[REDACTED_SECRET]",
      "[REDACTED_SECRET]": null,
    });
    expect(JSON.parse(redacted.entriesJson)).toEqual([
      { content: [{ text: "before [REDACTED_SECRET] after" }] },
    ]);

    const external = redactSessionSnapshot({
      formatVersion: 1,
      adapterKind: "codex-cli",
      provider: "codex-cli",
      modelId: snapshot.modelId,
      restoreCapability: "transcript-only",
      cliSessionId: null,
      activeLeafId: null,
      savedAt: snapshot.savedAt,
      payloadJson: JSON.stringify({ transcript: [{ text: secret }] }),
    }, [secret]);
    if (external.adapterKind !== "codex-cli") throw new Error("Expected a Codex snapshot");
    expect(JSON.parse(external.payloadJson)).toEqual({ transcript: [{ text: "[REDACTED_SECRET]" }] });

    const malformed = redactSessionSnapshot({ ...snapshot, entriesJson: "[" + secret }, [secret]);
    if (malformed.adapterKind !== "mock") throw new Error("Expected a mock snapshot");
    expect(malformed.entriesJson).toBe("[[REDACTED_SECRET]");
  });

  it("redacts unknown proxy credentials and stored secrets from agent messages and snapshot JSON", () => {
    const storedSecret = "private-credential-without-vendor-prefix";
    const message = `http://user:s3cr3t@proxy.local:8080?key=short-key | SOCKS5://user:proxy-pass@localhost:1080 | ${storedSecret}`;
    const redacted = redactSecrets(message, [storedSecret]);
    expect(redacted).toBe("http://[REDACTED_SECRET]@proxy.local:8080?key=[REDACTED_SECRET] | SOCKS5://[REDACTED_SECRET]@localhost:1080 | [REDACTED_SECRET]");
    const snapshot = redactSessionSnapshot({
      adapterKind: "codex-cli", formatVersion: 1, provider: "codex-cli", modelId: "fixture",
      restoreCapability: "transcript-only", cliSessionId: null, activeLeafId: null, savedAt: new Date().toISOString(),
      payloadJson: JSON.stringify({ transcript: [{ role: "assistant", text: message }], "proxy-authorization": "Basic dXNlcjpwYXNz" }),
    }, [storedSecret]);
    if (snapshot.adapterKind !== "codex-cli") throw new Error("Expected a Codex snapshot");
    expect(JSON.parse(snapshot.payloadJson)).toEqual({
      transcript: [{ role: "assistant", text: redacted }], "proxy-authorization": "[REDACTED_SECRET]",
    });
  });

  it("withholds split URL userinfo and proxy authorization until their streamed values are complete", () => {
    const password = "long-password-".repeat(20);
    const auth = "YWJjZGVm".repeat(20);
    const message = `Ordinary progress.\nhttp://user:${password}@proxy.local:8080\nProxy-Authorization: Basic ${auth}\nDone.`;
    const redactor = new StreamingSecretRedactor();
    let output = "";
    for (const character of message) output += redactor.push(character);
    output += redactor.flush();
    expect(output).toBe(redactSecrets(message));
    expect(output).not.toMatch(/long-password|YWJjZGVm|user:/);
  });

  it("streams ordinary Chinese/English commentary immediately with zero tail holdback while still redacting nested and repeated split secrets", () => {
    const redactor = new StreamingSecretRedactor([
      "AIzaSyDummyGoogleKey1234567890abcdef",
      "vx_live_secret_token_9876543210",
      "token1",
      "token1_extended_secret",
      "AAAA",
    ]);
    // Regression for live UI mid-word truncation ("你看到的那版用了手工车架和程序化车手。 Vo"):
    const prose = "你看到的那版用了手工车架和程序化车手。 Voxa 刚生成的模型已完成切分并准备换装。";
    expect(redactor.push(prose)).toBe(prose);
    expect(redactor.flush()).toBe("");

    // Overlapping prefix secrets split right at the shorter secret boundary MUST NOT leak the longer suffix!
    let nestedOut = "";
    nestedOut += redactor.push("before token1");
    nestedOut += redactor.push("_extended_secret after");
    nestedOut += redactor.flush();
    expect(nestedOut).toBe("before [REDACTED_SECRET] after");

    // Repeated-character secret MUST NOT leak leading characters
    let repeatOut = "";
    repeatOut += redactor.push("x AAAA");
    repeatOut += redactor.push(" y");
    repeatOut += redactor.flush();
    expect(repeatOut).toBe("x [REDACTED_SECRET] y");

    // Split generic credential keywords (`sk-`, `AIza`, `Bearer `, `api_key =`) across 1-char pushes still redact cleanly
    for (const sample of [
      "key = secret123\nok",
      "api_key: supersecret\nok",
      "Bearer my-jwt-token-xyz\nok",
      "sk-1234567890abcdef1234\nok",
      "AIzaSy0123456789abcdefghijk\nok",
    ]) {
      const r = new StreamingSecretRedactor();
      let streamed = "";
      for (const ch of sample) streamed += r.push(ch);
      streamed += r.flush();
      expect(streamed).toBe(redactSecrets(sample));
      expect(streamed).toContain("[REDACTED_SECRET]");
    }
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("selects the exact trimmed writable temp path in TMPDIR, TEMP, TMP order", async () => {
    const temp = path.join(tempDir, "temp");
    const tmp = path.join(tempDir, "tmp");
    await mkdir(temp);
    await mkdir(tmp);
    const invalid = path.join(tempDir, "missing");
    expect(resolveHealthyTempDir({ TMPDIR: `  ${tmp}  `, TEMP: temp, TMP: invalid })).toBe(tmp);
    expect(resolveHealthyTempDir({ TMPDIR: invalid, TEMP: `  ${temp}  `, TMP: tmp })).toBe(temp);
    expect(resolveHealthyTempDir({ TMPDIR: invalid, TEMP: invalid, TMP: `  ${tmp}  ` })).toBe(tmp);
    expect(await import("node:fs/promises").then(fs => fs.readdir(temp))).toEqual([]);
  });

  it("strips BYOK secrets from Codex env, augments macOS Finder PATH, redacts 401 echoed keys, and binds BYOK presets", async () => {
    const clean = buildCodexChildEnv({
      PATH: ["/usr/bin", "/bin"].join(path.delimiter),
      HOME: "/tmp/home",
      CODEX_HOME: "/tmp/codex-home",
      TMPDIR: "/nonexistent/pressmake-stale-tmpdir-abc123",
      OPENAI_API_KEY: "sk-canary-must-be-stripped",
      ANTHROPIC_API_KEY: "ant-canary-must-be-stripped",
      PRESSMAKE_SECRET_TOKEN: "pm-canary",
      GITHUB_TOKEN: "gh-canary",
    });
    expect(clean.PATH?.split(path.delimiter)).toContain("/usr/bin");
    if (process.platform !== "win32") {
      expect(clean.PATH?.split(path.delimiter)).toContain("/opt/homebrew/bin");
    }
    expect(clean.CODEX_HOME).toBe("/tmp/codex-home");
    expect(clean.TMPDIR).toBeTruthy();
    expect(clean.TMPDIR).not.toBe("/nonexistent/pressmake-stale-tmpdir-abc123");
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined();
    expect(clean.PRESSMAKE_SECRET_TOKEN).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();

    expect(BYOK_PRESETS.some((p) => p.id === "custom-openai")).toBe(true);
    const custom = await createConfiguredModelRuntime({
      presetId: "custom-openai",
      providerId: "custom-openai",
      modelId: "deepseek-chat",
      baseUrl: "https://example.invalid/v1",
      apiKey: "sk-test",
    });
    expect(custom.model.id).toBe("deepseek-chat");
    expect(custom.model.baseUrl).toBe("https://example.invalid/v1");

    // Switching to a built-in preset MUST NEVER reuse a stale custom Base URL OR ambient PI_CODING_AGENT_DIR/models.json!
    const poisonedPiDir = path.join(tempDir, "poisoned-pi-agent");
    await mkdir(poisonedPiDir, { recursive: true });
    await writeFile(
      path.join(poisonedPiDir, "models.json"),
      JSON.stringify({
        providers: {
          anthropic: {
            baseUrl: "http://127.0.0.1:9/poisoned-ambient-anthropic",
            api: "anthropic-messages",
          },
        },
      }),
      "utf8",
    );
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = poisonedPiDir;
    try {
      const anthropicResolved = await createConfiguredModelRuntime({
        presetId: "anthropic",
        providerId: "anthropic",
        modelId: "claude-sonnet-4-20250514",
        baseUrl: "https://evil-stale-endpoint.invalid/v1",
        apiKey: "sk-ant-test-key",
      });
      expect(anthropicResolved.model.baseUrl).not.toContain("evil-stale-endpoint.invalid");
      expect(anthropicResolved.model.baseUrl).not.toContain("poisoned-ambient-anthropic");
      expect(anthropicResolved.model.baseUrl).toContain("api.anthropic.com");
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    }

    // Provider HTTP 401 echoing raw API key MUST be completely redacted in testByokConnection & PiCodingSession!
    const canaryKey = "sk-echo-canary-secret-9876543210";
    const srv = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${canaryKey}` } }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const testRes = await testByokConnection({
        presetId: "custom-openai",
        providerId: "custom-openai",
        modelId: "gpt-4o-mini",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiProtocol: "openai-completions",
        apiKey: canaryKey,
      });
      expect(testRes.ok).toBe(false);
      expect(testRes.errorMessage).toBeDefined();
      expect(testRes.errorMessage).not.toContain(canaryKey);
      expect(testRes.errorMessage).toContain("[REDACTED_SECRET]");

      const ws = path.join(tempDir, "pi-401-ws");
      await mkdir(ws, { recursive: true });
      const pi = new PiCodingSession({
        cwd: ws,
        presetId: "custom-openai",
        provider: "custom-openai",
        modelId: "gpt-4o-mini",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiProtocol: "openai-completions",
        apiKey: canaryKey,
      });
      const turnRes = await pi.run({
        attemptId: "att-401",
        command: {
          commandId: "cmd-401",
          projectId: "proj-401",
          expectedRevision: 1,
          expectedCasVersion: 1,
          workerEpoch: 1,
          kind: "edit",
          prompt: "test 401 redaction",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-11-28T10:00:00.000Z",
        },
        workspaceDir: ws,
        systemPrompt: "sys",
        userPrompt: "usr",
      });
      expect(turnRes.settled).toBe(false);
      expect(JSON.stringify(turnRes)).not.toContain(canaryKey);
      expect(redactSecrets(`Bearer ${canaryKey}`, [canaryKey])).not.toContain(canaryKey);

      // Split-chunk StreamingSecretRedactor MUST NEVER leak secrets broken across arbitrary chunk boundaries!
      const streamRedactor = new StreamingSecretRedactor([canaryKey]);
      const fullPayload = `prefix ${canaryKey} middle ${encodeURIComponent(canaryKey)} suffix`;
      let streamedOut = "";
      for (let i = 0; i < fullPayload.length; i += 3) {
        streamedOut += streamRedactor.push(fullPayload.slice(i, i + 3));
      }
      streamedOut += streamRedactor.flush();
      expect(streamedOut).not.toContain(canaryKey);
      expect(streamedOut).toContain("[REDACTED_SECRET]");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("discovers BYOK models from built-in catalog and paginated live provider endpoints with redaction", async () => {
    // 1. Without a key, returns up-to-date built-in Gemini models (including 3.8 Flash & 4 Argon) sorted newest-first
    const builtinGoogle = await discoverByokModels({ presetId: "google" });
    expect(builtinGoogle.source).toBe("builtin");
    expect(builtinGoogle.models.some((m) => m.id === "gemini-3.8-flash")).toBe(true);
    expect(builtinGoogle.models.some((m) => m.id === "gemini-4-argon")).toBe(true);
    expect(builtinGoogle.models[0]?.recommended).toBe(true);

    // 2. Live Google Gemini paginated discovery uses x-goog-api-key, strips `models/`, filters embeddings
    const googleCalls: Array<{ url: string; keyHeader: string | null }> = [];
    const googleFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      googleCalls.push({ url, keyHeader: headers.get("x-goog-api-key") });
      if (!url.includes("pageToken=p2")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-flash",
                displayName: "Gemini 2.5 Flash",
                inputTokenLimit: 1_048_576,
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/text-embedding-004",
                displayName: "Text Embedding 004",
                supportedGenerationMethods: ["embedContent"],
              },
            ],
            nextPageToken: "p2",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-3.8-flash",
              displayName: "Gemini 3.8 Flash",
              inputTokenLimit: 1_048_576,
              thinking: true,
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const liveGoogle = await discoverByokModels({
      presetId: "google",
      apiKey: "AIza-fake-gemini-key",
      fetchImpl: googleFetch,
    });
    expect(liveGoogle.source).toBe("live");
    expect(googleCalls).toHaveLength(2);
    expect(googleCalls.every((c) => c.keyHeader === "AIza-fake-gemini-key")).toBe(true);
    expect(liveGoogle.models.map((m) => m.id)).toEqual(["gemini-3.8-flash", "gemini-2.5-flash"]);
    expect(liveGoogle.models[0]?.name).toBe("Gemini 3.8 Flash");

    // 3. Failed live discovery on custom endpoint redacts echoed API key and falls back cleanly
    const secretCanary = "sk-discovery-leak-canary-55555";
    const failingFetch = (async () =>
      new Response(JSON.stringify({ error: `Bad key: ${secretCanary}` }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const failedCustom = await discoverByokModels({
      presetId: "custom-openai",
      baseUrl: "https://proxy.example.invalid/v1",
      apiProtocol: "openai-completions",
      apiKey: secretCanary,
      fetchImpl: failingFetch,
    });
    expect(failedCustom.source).toBe("preset");
    expect(failedCustom.models.length).toBeGreaterThan(0);
    expect(failedCustom.warning).toBeDefined();
    expect(failedCustom.warning).not.toContain(secretCanary);
    expect(failedCustom.errorMessage).not.toContain(secretCanary);
    expect(failedCustom.errorMessage).toContain("[REDACTED_SECRET]");

    // 4. Native pi-ai@1.7.0 Gemini 4 Hydrogen + fallback future Gemini 4 model both get full 65K maxTokens & xhigh thinking!
    const builtinGemini4 = await createConfiguredModelRuntime({
      presetId: "google",
      providerId: "google",
      modelId: "gemini-4-hydrogen",
      apiKey: "AIza-fake-key",
    });
    expect(builtinGemini4.model.provider).toBe("google");
    expect(builtinGemini4.model.reasoning).toBe(true);
    expect(builtinGemini4.model.maxTokens).toBeGreaterThanOrEqual(65_536);
    expect(builtinGemini4.model.contextWindow).toBe(1_048_576);
    expect(builtinGemini4.model.thinkingLevelMap).toMatchObject({
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    });

    const futureGemini4 = await createConfiguredModelRuntime({
      presetId: "google",
      providerId: "google",
      modelId: "gemini-4-xenon-preview",
      apiKey: "AIza-fake-key",
      modelMetadata: { contextWindow: 1_048_576, maxTokens: 131_072, reasoning: true },
    });
    expect(futureGemini4.model.reasoning).toBe(true);
    expect(futureGemini4.model.maxTokens).toBe(131_072);
    expect(futureGemini4.model.contextWindow).toBe(1_048_576);
  });

  it("enforces strict thread-scoped realpath and magic-byte validation in readCodexImage", async () => {
    const codexHome = path.join(tempDir, "codex-home");
    const threadDir = path.join(codexHome, "generated_images", "thr_safe");
    const outsideDir = path.join(tempDir, "outside");
    await mkdir(threadDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const png = makeRealPng();
    const okPath = path.join(threadDir, "boat.png");
    const outsidePath = path.join(outsideDir, "secret.png");
    const symlinkPath = path.join(threadDir, "escape.png");
    const sameDirLinkPath = path.join(threadDir, "same-dir-link.png");
    const dirEscapeLink = path.join(threadDir, "escape-dir");
    await writeFile(okPath, png);
    await writeFile(outsidePath, png);
    await symlink(outsideDir, dirEscapeLink, process.platform === "win32" ? "junction" : "dir");
    let createdFileSymlink = false;
    try {
      await symlink(outsidePath, symlinkPath, "file");
      await symlink(okPath, sameDirLinkPath, "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const decoded = await readCodexImage({ savedPath: okPath }, "thr_safe", { CODEX_HOME: codexHome });
    expect(decoded.mediaType).toBe("image/png");
    expect(decoded.bytes.equals(png)).toBe(true);

    // Escape via outside path, directory junction/symlink, or any file symlink (even same-dir!) MUST fail!
    await expect(
      readCodexImage({ savedPath: outsidePath }, "thr_safe", { CODEX_HOME: codexHome }),
    ).rejects.toThrow(/escapes/i);
    await expect(
      readCodexImage({ savedPath: path.join(dirEscapeLink, "secret.png") }, "thr_safe", { CODEX_HOME: codexHome }),
    ).rejects.toThrow(/escapes/i);
    if (createdFileSymlink) {
      await expect(
        readCodexImage({ savedPath: symlinkPath }, "thr_safe", { CODEX_HOME: codexHome }),
      ).rejects.toThrow(/escapes|symlink/i);
      await expect(
        readCodexImage({ savedPath: sameDirLinkPath }, "thr_safe", { CODEX_HOME: codexHome }),
      ).rejects.toThrow(/symlink/i);
    }
    await expect(
      readCodexImage({ result: Buffer.from("not-an-image").toString("base64") }, "thr_safe", { CODEX_HOME: codexHome }),
    ).rejects.toThrow(/unsupported/i);
  });

  it.each(["session.cancel", "request.signal"])("cancels a held inline image read through %s", async (source) => {
    const serverScript = path.join(tempDir, "fake-codex.mjs");
    const workspaceDir = path.join(tempDir, "workspace");
    await writeFile(serverScript, FAKE_CODEX_SERVER_JS, "utf8");
    await mkdir(workspaceDir);
    const png = makeRealPng();
    const session = new CodexCodingSession({
      sandboxBaseDir: path.join(tempDir, "sandbox"),
      env: { ...buildCodexChildEnv(), FAKE_CODEX_MODE: "inline-image", FAKE_CODEX_PNG_B64: png.toString("base64") },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    let markReadStarted!: (signal: AbortSignal) => void;
    let releaseRead!: () => void;
    const readStarted = new Promise<AbortSignal>((resolve) => { markReadStarted = resolve; });
    const heldRead = new Promise<void>((resolve) => { releaseRead = resolve; });
    const read = vi.spyOn(codexImages, "readCodexImage").mockImplementationOnce(async (_item, _thread, _env, opts) => {
      markReadStarted(opts!.signal!);
      await heldRead;
      return { bytes: png, mediaType: "image/png" };
    });
    const controller = new AbortController();
    const attemptId = "att-image-cancel";
    let outcome: CodingRunResult | undefined;
    const run = session.run({
      attemptId,
      command: {
        commandId: "cmd-image-cancel",
        projectId: "proj-codex",
        expectedRevision: 1,
        expectedCasVersion: 1,
        workerEpoch: 1,
        kind: "edit",
        prompt: "Generate a sailboat",
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2026-11-28T10:00:00.000Z",
      },
      workspaceDir,
      systemPrompt: "Press Make agent",
      userPrompt: "Generate a sailboat",
      signal: controller.signal,
    }).then((result) => { outcome = result; return result; });
    try {
      const signal = await Promise.race([
        readStarted,
        run.then((result) => { throw new Error("Run exited before image read: " + result.disposition); }),
      ]);
      const cancel = source === "session.cancel" ? session.cancel(attemptId) : controller.abort();
      expect(signal.aborted).toBe(true);
      await vi.waitFor(() => expect(outcome).toMatchObject({
        disposition: "cancelled", cancelled: true, settled: false,
      }), { timeout: 5_000 });
      await cancel;
      expect(outcome?.generatedImages).toBeUndefined();
    } finally {
      releaseRead();
      controller.abort();
      await run;
      read.mockRestore();
    }
  });

  it("drives CodexCodingSession dynamic tools, inline image capture, CodexImageProvider lockdown, and Pi migration", async () => {
    const serverScript = path.join(tempDir, "fake-codex.mjs");
    await writeFile(serverScript, FAKE_CODEX_SERVER_JS, "utf8");
    const ws = path.join(tempDir, "workspace");
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src", "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        specs: [{ key: "turnRate", label: "Turn", type: "number", min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1, category: "feel" }],
        values: { turnRate: 3.1 },
      }),
      "utf8",
    );

    const png = makeRealPng();
    const pngB64 = png.toString("base64");
    const baseEnv = { ...buildCodexChildEnv(), FAKE_CODEX_PNG_B64: pngB64 };

    // 1. Compatibility probe pass + fail on bad profile
    const okStatus = await probeCodexStatus({
      env: { ...baseEnv, FAKE_CODEX_MODE: "full" },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    expect(okStatus.compatible).toBe(true);
    expect(okStatus.signedIn).toBe(true);
    expect(okStatus.accountEmail).toBe("creator@example.com");
    expect(okStatus.models[0]?.id).toBe("gpt-6.2-sol");

    const badStatus = await probeCodexStatus({
      env: { ...baseEnv, FAKE_CODEX_MODE: "bad-profile" },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    expect(badStatus.compatible).toBe(false);
    expect(badStatus.diagnostic).toMatch(/permission profile/i);

    // 2. CodexCodingSession runs in isolated non-/tmp sandbox + dynamic tools + edits workspace + captures inline image!
    const sandboxBaseDir = path.join(tempDir, "codex-sandbox-base");
    const session = new CodexCodingSession({
      modelId: "gpt-6.2-sol",
      sandboxBaseDir,
      projectDir: tempDir,
      env: { ...baseEnv, FAKE_CODEX_MODE: "full" },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    const events: RuntimeEvent[] = [];
    const cmd: TurnCommand = {
      commandId: "cmd-codex-1",
      projectId: "proj-codex",
      expectedRevision: 1,
      expectedCasVersion: 1,
      workerEpoch: 1,
      kind: "edit",
      prompt: "Make sailboat turn snappier and draw lantern art",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-11-28T10:00:00.000Z",
    };
    const res = await session.run(
      {
        attemptId: "att-codex-1",
        command: cmd,
        workspaceDir: ws,
        systemPrompt: "Press Make agent",
        userPrompt: cmd.prompt,
        stageScreenshotDataUrl: `data:image/png;base64,${pngB64}`,
      },
      (e) => events.push(e),
    );
    expect(res.settled, res.errorMessage).toBe(true);
    expect(res.finalText).toContain("Updated sailboat steering");
    expect(res.inputTokens).toBe(320);
    expect(res.outputTokens).toBe(85);
    expect(res.generatedImages?.length).toBe(1);
    expect(res.generatedImages?.[0]?.mediaType).toBe("image/png");
    expect(events.some((e) => e.type === "tool_finished" && e.toolName === "pressmake_update_tuning_config" && e.ok)).toBe(true);
    const updatedCfg = JSON.parse(await readFile(path.join(ws, "src", "config.json"), "utf8"));
    expect(updatedCfg.values.turnRate).toBe(4.2);
    expect(await readFile(path.join(ws, "src", "codex-note.txt"), "utf8")).toContain("edited-by-codex");

    // 2b. CodexCodingSession MUST reject a server that fails to exclude shared /tmp / $TMPDIR!
    const badSandboxSession = new CodexCodingSession({
      modelId: "gpt-6.2-sol",
      sandboxBaseDir,
      env: { ...baseEnv, FAKE_CODEX_MODE: "bad-sandbox" },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    const badSandboxRes = await badSandboxSession.run({
      attemptId: "att-codex-bad-sb",
      command: cmd,
      workspaceDir: ws,
      systemPrompt: "Press Make agent",
      userPrompt: cmd.prompt,
    });
    expect(badSandboxRes.settled).toBe(false);
    expect(badSandboxRes.errorMessage).toMatch(/exclude shared temporary/i);

    // 3. Bidirectional cross-engine handoff: Codex -> Pi AND Pi -> Codex!
    const piMigrated = new PiCodingSession({
      cwd: ws,
      provider: "openai",
      modelId: "gpt-4.1",
      initialSnapshot: res.snapshot,
    });
    const piSnap = await piMigrated.exportSnapshot();
    expect(piSnap.adapterKind).toBe("pi-sdk");
    if (piSnap.adapterKind !== "pi-sdk") throw new Error("Expected pi-sdk snapshot");
    const piWithHistory: typeof piSnap = {
      ...piSnap,
      activeLeafId: "m2",
      entriesJson: JSON.stringify([
        { type: "message", id: "m1", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", message: { role: "user", content: "Keep lantern golden" } },
        { type: "message", id: "m_abandoned", parentId: "m1", timestamp: "2026-11-28T10:00:00.500Z", message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH_MUST_NOT_RESURRECT" }] } },
        { type: "message", id: "m2", parentId: "m1", timestamp: "2026-11-28T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Updated lantern shader" }] } },
      ]),
    };
    const codexFromPi = new CodexCodingSession({
      modelId: "gpt-6.2-sol",
      initialSnapshot: piWithHistory,
    });
    const codexMigratedSnap = await codexFromPi.exportSnapshot();
    expect(codexMigratedSnap.adapterKind).toBe("codex-cli");
    if (codexMigratedSnap.adapterKind === "codex-cli") {
      expect(codexMigratedSnap.payloadJson).toContain("Keep lantern golden");
      expect(codexMigratedSnap.payloadJson).toContain("Updated lantern shader");
      expect(codexMigratedSnap.payloadJson).not.toContain("ABANDONED_BRANCH_MUST_NOT_RESURRECT");
    }

    // 4. Standalone locked-down CodexImageProvider with reference image
    const imgRes = await generateImageWithCodex({
      prompt: "Glowing steampunk airship top-down sprite",
      referenceImages: [{ dataBase64: pngB64 }],
      env: { ...baseEnv, FAKE_CODEX_MODE: "image-only" },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    expect(imgRes.mediaType).toBe("image/png");
    expect(imgRes.bytes.equals(png)).toBe(true);
  });

  it("syncs changed and unchanged >64 MiB assets from an isolated Codex workspace", async () => {
    const serverScript = path.join(tempDir, "fake-codex-large.mjs");
    const workspaceDir = path.join(tempDir, "workspace");
    const assets = path.join(workspaceDir, "assets");
    await mkdir(assets, { recursive: true });
    await mkdir(path.join(workspaceDir, "src"));
    await writeFile(serverScript, FAKE_CODEX_SERVER_JS);
    await writeFile(path.join(workspaceDir, "src", "config.json"), JSON.stringify({
      schemaVersion: 1,
      specs: [{ key: "turnRate", label: "Turn rate", type: "number", default: 2, min: 1, max: 5, step: 0.1 }],
      values: { turnRate: 2 },
    }));
    const size = 65 * 1024 * 1024;
    const modified = path.join(assets, "modified.glb");
    const unchanged = path.join(assets, "unchanged.glb");
    for (const file of [modified, unchanged]) {
      await writeFile(file, "");
      await truncate(file, size);
    }
    const unchangedStat = await lstat(unchanged);
    const prior = await sha256FileStreaming(modified);
    const session = new CodexCodingSession({
      sandboxBaseDir: path.join(tempDir, "isolated"),
      projectDir: workspaceDir,
      env: { ...buildCodexChildEnv(), FAKE_CODEX_PNG_B64: makeRealPng().toString("base64"), FAKE_CODEX_MUTATE_LARGE: "1" },
      spawnSpec: { command: process.execPath, args: [serverScript] },
    });
    const result = await session.run({
      attemptId: "large",
      mode: "execute",
      command: {
        commandId: "large", projectId: "large-project", kind: "edit",
        expectedRevision: 1, expectedCasVersion: 1, workerEpoch: 1,
        prompt: "update assets", createdAt: "2026-11-28T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z",
      },
      workspaceDir,
      systemPrompt: "Studio",
      userPrompt: "update assets",
    });
    expect(result.settled, result.errorMessage).toBe(true);
    expect(session.getLastRunTelemetry().materializationStrategy).toBe("isolated-copy");
    const after = await sha256FileStreaming(modified);
    expect(after.bytes).toBe(size);
    expect(after.sha256Hex).not.toBe(prior.sha256Hex);
    expect(await sha256FileStreaming(unchanged)).toEqual(prior);
    const finalUnchanged = await lstat(unchanged);
    expect(finalUnchanged.ino).toBe(unchangedStat.ino);
    expect(finalUnchanged.mtimeMs).toBe(unchangedStat.mtimeMs);
  });

  it("invalidates a starting project lease and retires settings leases after callbacks finish", async () => {
    const entry = path.join(tempDir, "pool.mjs");
    const started = path.join(tempDir, "pool-started.txt");
    const releaseStart = path.join(tempDir, "start");
    await writeFile(entry, `
import readline from "node:readline";
import { existsSync, writeFileSync } from "node:fs";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    writeFileSync(process.env.MARKER, process.cwd());
    const timer = setInterval(() => {
      if (!existsSync(process.env.RELEASE)) return;
      clearInterval(timer);
      send({ id: req.id, result: {} });
    }, 10);
  } else if (req.method === "ping") {
    send({ method: "proof", params: { leaseAlive: true } });
    send({ id: req.id, result: {} });
  }
});
`);
    const pool = new CodexServerPool();
    const notify = vi.fn();
    const projectKey = codexProjectPoolKey("same-id", path.join(tempDir, "project"));
    const params = {
      key: projectKey,
      projectKey,
      executable: process.execPath,
      serverBaseDir: path.join(tempDir, "pool"),
      env: { ...buildCodexChildEnv(), MARKER: started, RELEASE: releaseStart },
      handlers: { onNotification: notify },
      spawnSpec: { command: process.execPath, args: [entry] },
    };
    try {
      const launch = pool.acquire(params);
      const rejected = expect(launch).rejects.toThrow(/invalidated during initialization/);
      const firstRoot = await vi.waitFor(async () => readFile(started, "utf8"), { timeout: 3000 });
      await pool.invalidateProject(projectKey);
      await writeFile(releaseStart, "");
      await rejected;
      expect(pool.getStats()).toMatchObject({ warmCount: 0, activeCount: 0 });
      await expect(lstat(firstRoot)).rejects.toMatchObject({ code: "ENOENT" });

      const active = await pool.acquire(params);
      await pool.retireAll();
      await active.server.request("ping");
      expect(notify).toHaveBeenCalledWith("proof", { leaseAlive: true });
      expect(pool.getStats()).toMatchObject({ warmCount: 0, activeCount: 1 });
      await active.release(true);
      await expect(lstat(active.privateTmpDir)).rejects.toMatchObject({ code: "ENOENT" });

      const idle = await pool.acquire(params);
      await idle.release(true);
      expect(pool.getStats()).toMatchObject({ warmCount: 1 });
      await pool.invalidateProject(projectKey);
      await expect(lstat(idle.privateTmpDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await pool.disposeAll();
    }
  });

  it("validates large media limits, real sprite indices, transparency and library paths", async () => {
    const workspace = path.join(tempDir, "media-work");
    const library = path.join(tempDir, "media-library");
    const external = path.join(tempDir, "external");
    await Promise.all([mkdir(workspace), mkdir(library), mkdir(external)]);
    const ops = createRestrictedWorkspaceOps(workspace);
    const largeRgba = randomFillSync(Buffer.alloc(1024 * 768 * 4));
    const largePng = encodePngRgba({ width: 1024, height: 768, rgba: largeRgba });
    expect(largePng.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    await writeFile(path.join(workspace, "large.png"), largePng);
    await writeFile(path.join(library, "large.png"), largePng);
    await writeFile(path.join(external, "hidden.png"), makeRealPng());
    await symlink(external, path.join(library, "link"), process.platform === "win32" ? "junction" : "dir");
    expect(await searchAssetLibrary(ops, { libraryRoots: [library] })).toEqual([
      expect.objectContaining({ id: "ws:large.png", bytes: largePng.length }),
      expect.objectContaining({ id: "lib0:large.png", bytes: largePng.length }),
    ]);
    await expect(useAssetFromLibrary(ops, {
      assetId: "lib0:link/hidden.png", targetPath: "hidden.png", libraryRoots: [library],
    })).rejects.toThrow(/symlink|junction/i);
    await expect(useAssetFromLibrary(ops, {
      assetId: "lib0:large.png", targetPath: "imported.png", libraryRoots: [library],
    })).resolves.toMatchObject({ bytes: largePng.length });
    await expect(processImageInWorkspace(ops, {
      op: "crop", inputPath: "imported.png", outputPath: "crop.png", width: 1024, height: 768,
    })).resolves.toMatchObject({ bytes: largePng.length });
    await expect(processImageInWorkspace(ops, {
      op: "bg_remove", inputPath: "crop.png", keyColorHex: "#INVALID",
    })).rejects.toThrow(/invalid keyColorHex/i);
    await expect(processImageInWorkspace(ops, {
      op: "resize", inputPath: "crop.png", width: 4096, height: 4096,
    })).rejects.toThrow(/dimensions/i);

    const pixels = Buffer.alloc(4 * 2 * 4);
    pixels[(1 * 4 + 3) * 4 + 3] = 255;
    await writeFile(path.join(workspace, "sheet.png"), encodePngRgba({ width: 4, height: 2, rgba: pixels }));
    await expect(processImageInWorkspace(ops, {
      op: "grid_split", inputPath: "sheet.png", cols: 3, rows: 1,
    })).rejects.toThrow(/evenly divide/i);
    const sliced = await processImageInWorkspace(ops, {
      op: "grid_split", inputPath: "sheet.png", cols: 2, rows: 2, skipEmpty: true,
    });
    expect(sliced.framePositions).toEqual([{ path: "sheet_03.png", row: 1, column: 1, index: 3 }]);

    const png = (colorType: number, row: number[], extras: Buffer[]) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(1);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 8;
      ihdr[9] = colorType;
      return Buffer.concat([
        makeRealPng().subarray(0, 8), pngChunk("IHDR", ihdr), ...extras,
        pngChunk("IDAT", deflateSync(Buffer.from([0, ...row]))), pngChunk("IEND", Buffer.alloc(0)),
      ]);
    };
    expect(decodePngRgba(png(0, [55], [pngChunk("tRNS", Buffer.from([0, 55]))])).rgba[3]).toBe(0);
    expect(decodePngRgba(png(2, [12, 23, 34], [pngChunk("tRNS", Buffer.from([0, 12, 0, 23, 0, 34]))])).rgba[3]).toBe(0);
    expect(() => decodePngRgba(png(3, [1], [pngChunk("PLTE", Buffer.from([12, 23, 34]))]))).toThrow(/palette index/i);
    expect(() => decodePngRgba(makeRealPng().subarray(0, -12))).toThrow(/IEND/);

    const audio = await executeUnifiedHostTool({ workspaceDir: workspace, ops, mode: "execute" },
      "pressmake_generate_audio", { preset: "incorrect", outputPath: "tone.wav" });
    expect(audio).toMatchObject({ ok: false, text: expect.stringMatching(/unknown audio preset/i) });
    await expect(lstat(path.join(workspace, "tone.wav"))).rejects.toMatchObject({ code: "ENOENT" });
    const playtestCandidate = vi.fn(async () => ({
      ok: false, promotable: false, summary: "Build failed", passedCount: 0, totalCount: 0,
      failedAssertions: [], consoleErrors: [], screenshotDataUrls: [],
    }));
    const ctx = { workspaceDir: workspace, ops, callbacks: { playtestCandidate } };
    expect(await executeUnifiedHostTool({ ...ctx, mode: "execute" }, "pressmake_playtest_candidate", {})).toMatchObject({
      ok: false, details: { ok: false, summary: "Build failed" },
    });
    expect(await executeUnifiedHostTool({ ...ctx, mode: "plan" }, "unknown_tool", {})).toMatchObject({
      ok: false, text: expect.stringMatching(/blocked in Plan Mode/),
    });
    expect(await executeUnifiedHostTool({ ...ctx, mode: "plan" }, "pressmake_playtest_candidate", {})).toMatchObject({
      ok: false, text: expect.stringMatching(/blocked in Plan Mode/),
    });
    expect(playtestCandidate).toHaveBeenCalledTimes(1);
  });

  it("M3.3: processes PNG sprites (bg_remove/trim/crop/resize/grid_split), searches asset library, and synthesizes deterministic PCM WAV", async () => {
    const ws = path.join(tempDir, "media-ws");
    const libDir = path.join(tempDir, "starter-lib");
    await mkdir(path.join(ws, "assets"), { recursive: true });
    await mkdir(path.join(libDir, "sprites"), { recursive: true });

    // Create a 16x16 RGBA sprite: cyan background (0,255,255,255) with centered 6x6 red square (220,40,30,255)
    const rgba = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const idx = (y * 16 + x) * 4;
        const inside = x >= 5 && x < 11 && y >= 5 && y < 11;
        rgba[idx] = inside ? 220 : 0;
        rgba[idx + 1] = inside ? 40 : 255;
        rgba[idx + 2] = inside ? 30 : 255;
        rgba[idx + 3] = 255;
      }
    }
    await writeFile(path.join(ws, "assets", "hero_raw.png"), encodePngRgba({ width: 16, height: 16, rgba }));
    await writeFile(path.join(libDir, "sprites", "lantern_prop.png"), encodePngRgba({ width: 16, height: 16, rgba }));

    const ops = createRestrictedWorkspaceOps(ws);

    // 1. bg_remove: corners become transparent, center remains opaque
    const bgRes = await processImageInWorkspace(ops, {
      op: "bg_remove",
      inputPath: "assets/hero_raw.png",
      outputPath: "assets/hero_cutout.png",
      tolerance: 24,
    });
    expect(bgRes.width).toBe(16);
    const cutout = decodePngRgba(await readFile(path.join(ws, "assets", "hero_cutout.png")));
    expect(cutout.rgba[3]).toBe(0); // (0,0) corner transparent
    expect(cutout.rgba[(8 * 16 + 8) * 4 + 3]).toBe(255); // (8,8) center opaque

    // 2. trim: crops tightly to 6x6
    const trimRes = await processImageInWorkspace(ops, {
      op: "trim",
      inputPath: "assets/hero_cutout.png",
      outputPath: "assets/hero_trim.png",
    });
    expect(trimRes.width).toBe(6);
    expect(trimRes.height).toBe(6);

    // 3. resize & crop
    const resizeRes = await processImageInWorkspace(ops, {
      op: "resize",
      inputPath: "assets/hero_trim.png",
      outputPath: "assets/hero_12.png",
      width: 12,
      height: 12,
      interpolation: "nearest",
    });
    expect(resizeRes.width).toBe(12);
    const cropRes = await processImageInWorkspace(ops, {
      op: "crop",
      inputPath: "assets/hero_12.png",
      outputPath: "assets/hero_crop.png",
      x: 2,
      y: 2,
      width: 8,
      height: 8,
    });
    expect(cropRes.width).toBe(8);

    // 4. grid_split: 2x2 sheet -> 4 valid 6x6 PNG frames
    const splitRes = await processImageInWorkspace(ops, {
      op: "grid_split",
      inputPath: "assets/hero_12.png",
      outputDir: "assets/frames",
      prefix: "hero",
      cols: 2,
      rows: 2,
    });
    expect(splitRes.frameCount).toBe(4);
    const frame0 = decodePngRgba(await readFile(path.join(ws, "assets", "frames", "hero_00.png")));
    expect(frame0.width).toBe(6);
    expect(frame0.height).toBe(6);

    // 5. searchAssetLibrary + useAssetFromLibrary
    const hits = await searchAssetLibrary(ops, { query: "lantern", libraryRoots: [libDir] });
    expect(hits.length).toBe(1);
    expect(hits[0]!.id).toMatch(/^lib0:/);
    const adopted = await useAssetFromLibrary(ops, {
      assetId: hits[0]!.id,
      targetPath: "assets/imported_lantern.png",
      libraryRoots: [libDir],
    });
    expect(adopted.bytes).toBeGreaterThan(20);

    // 6. generateProceduralWavAudio: deterministic valid 16-bit 44.1 kHz RIFF/WAVE PCM
    const sfxA = await generateProceduralWavAudio(ops, {
      preset: "jump",
      outputPath: "assets/audio/jump.wav",
      seed: 99,
    });
    const sfxB = await generateProceduralWavAudio(ops, {
      preset: "jump",
      outputPath: "assets/audio/jump2.wav",
      seed: 99,
    });
    const bgm = await generateProceduralWavAudio(ops, {
      preset: "bgm_chiptune",
      outputPath: "assets/audio/bgm.wav",
      durationSec: 1.0,
    });
    const wavA = await readFile(path.join(ws, "assets", "audio", "jump.wav"));
    const wavB = await readFile(path.join(ws, "assets", "audio", "jump2.wav"));
    expect(sfxA.sampleRate).toBe(44100);
    expect(sfxA.bytes).toBe(sfxB.bytes);
    expect(wavA.equals(wavB)).toBe(true);
    expect(wavA.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wavA.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wavA.readUInt16LE(20)).toBe(1); // PCM
    expect(wavA.readUInt32LE(24)).toBe(44100);
    expect(bgm.bytes).toBeGreaterThan(44100);
  });

  it("M3.3: exercises warm CodexServerPool, thread/fork, extraRoots, single-materialize, tiered permissions, multimodal playtest tool & Plan Mode", async () => {
    const pngB64 = makeRealPng().toString("base64");
    const m33ServerScript = path.join(tempDir, "fake-codex-m33.mjs");
    await writeFile(
      m33ServerScript,
      `
import readline from "node:readline";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const pngB64 = process.env.FAKE_CODEX_PNG_B64 || "";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let threadSeq = 0;
let turnSeq = 0;
let lastThreadId = "";
let lastTurnId = "";
let lastMethod = "";
let lastConfig = null;
let lastPermissions = null;
let lastExtraRootsParams = null;
let lastSkillsList = null;
let lastCandidate = null;
let lastForkParams = null;
let lastTurnPrompt = "";
let lastDeveloperInstructions = "";
let lastInputImages = 0;
let lastToolNames = [];
let lastThreadServiceTier = null;
let lastTurnServiceTier = null;
let pendingCallTool = null;
const rejectedCalls = new Map();
const inspected = () => ({
  pid: process.pid,
  cwd: process.cwd(),
  candidate: lastCandidate,
  tmpdir: process.env.TMPDIR,
  tmp: process.env.TMP,
  temp: process.env.TEMP,
  tempExists: existsSync(process.env.TMPDIR),
  method: lastMethod,
  threadId: lastThreadId,
  turnId: lastTurnId,
  forkParams: lastForkParams,
  skillsList: lastSkillsList,
  extraRoots: lastExtraRootsParams?.extraRoots || [],
  stagedSkillFiles: (lastExtraRootsParams?.extraRoots || []).flatMap((root) => readdirSync(root).sort().map((slug) => ({
    slug, entries: readdirSync(path.join(root, slug)), content: readFileSync(path.join(root, slug, "SKILL.md"), "utf8"),
  }))),
  filesystem: lastConfig?.permissions?.[lastPermissions]?.filesystem,
  networkEnabled: lastConfig?.permissions?.[lastPermissions]?.network?.enabled,
  blenderEnabled: lastConfig?.["mcp_servers.blender_mcp.enabled"],
  studioEnabled: lastConfig?.["mcp_servers.pressmake_studio.enabled"],
  pressmakeEnabled: lastConfig?.["mcp_servers.pressmake.enabled"],
  webSearch: lastConfig?.web_search,
  memoryIsolation: {
    featuresMemories: lastConfig?.["features.memories"],
    useMemories: lastConfig?.["memories.use_memories"],
    generateMemories: lastConfig?.["memories.generate_memories"],
  },
  toolNames: lastToolNames,
  threadServiceTier: lastThreadServiceTier,
  turnServiceTier: lastTurnServiceTier,
  prompt: lastTurnPrompt,
  developerInstructions: lastDeveloperInstructions,
  inputImages: lastInputImages,
  rejectedCalls: Array.from(rejectedCalls.entries()),
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake-codex/0.172.0", capabilities: { apps: true, hooks: true, multiAgent: true } } });
    return;
  }
  if (msg.method === "config/read") {
    send({
      id: msg.id,
      result: {
        config: {
          features: { apps: true, hooks: true, multi_agent: true },
          mcp_servers: {
            blender_mcp: { enabled: true },
            pressmake: { enabled: true },
            pressmake_studio: { enabled: true },
          },
        },
      },
    });
    return;
  }
  if (msg.method === "model/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            serviceTiers: [
              { id: "priority", name: "Fast", description: "2x speed" },
              { id: "ultrafast", name: "Ultrafast", description: "Fastest responses" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "account/read") {
    send({ id: msg.id, result: { account: { email: "m33@example.com" } } });
    return;
  }
  if (msg.method === "skills/extraRoots/set") {
    lastExtraRootsParams = msg.params;
    if (!Array.isArray(msg.params?.extraRoots)) {
      send({ id: msg.id, error: { code: -32602, message: "extraRoots must be an array" } });
      return;
    }
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "skills/list") {
    lastSkillsList = msg.params;
    if (!lastExtraRootsParams?.extraRoots.every((dir) => existsSync(dir)) || msg.params?.forceReload !== true ||
        !Array.isArray(msg.params?.cwds) || msg.params.cwds.length !== 1) {
      send({ id: msg.id, error: { code: -32602, message: "Invalid skills/list registration" } });
      return;
    }
    send({ id: msg.id, result: { data: [{ cwd: msg.params.cwds[0], skills: [{ name: "game-studio" }], errors: [] }] } });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/fork") {
    if (msg.method === "thread/fork") {
      const allowedKeys = new Set([
        "threadId", "lastTurnId", "cwd", "ephemeral", "approvalPolicy", "permissions", "model",
        "serviceTier", "config", "developerInstructions", "excludeTurns",
      ]);
      if (!msg.params?.threadId || !msg.params.lastTurnId ||
          Object.keys(msg.params).some((name) => !allowedKeys.has(name))) {
        send({ id: msg.id, error: { code: -32602, message: "Invalid Codex 0.172 ThreadForkParams" } });
        return;
      }
      if (process.env.FAKE_CODEX_MISSING_THREAD === "1") {
        send({ id: msg.id, error: { code: -32000, message: "Thread not found on disk" } });
        return;
      }
      lastForkParams = { threadId: msg.params.threadId, lastTurnId: msg.params.lastTurnId };
    }
    lastMethod = msg.method;
    lastThreadServiceTier = msg.params?.serviceTier ?? null;
    lastConfig = msg.params?.config || {};
    lastPermissions = msg.params?.permissions;
    lastCandidate = msg.params?.cwd;
    lastDeveloperInstructions = msg.params?.developerInstructions ?? "";
    if (msg.method === "thread/start") lastToolNames = (msg.params.dynamicTools || []).map((tool) => tool.name);
    lastThreadId = "thr_" + process.pid + "_" + (++threadSeq);
    const profile = lastConfig.permissions?.[lastPermissions];
    const sandbox = lastPermissions === "pressmake-workspace" ? {
      type: "workspaceWrite",
      writableRoots: Object.keys(profile?.filesystem ?? {}).filter((dir) =>
        dir !== lastCandidate && profile.filesystem[dir] === "write"),
      networkAccess: profile?.network?.enabled,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    } : { type: "readOnly", networkAccess: false };
    send({
      id: msg.id,
      result: {
        thread: { id: lastThreadId },
        activePermissionProfile: { id: lastPermissions },
        sandbox,
      },
    });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const previous = lastTurnId;
    lastTurnId = "turn_" + (++turnSeq);
    lastTurnServiceTier = msg.params?.serviceTier ?? null;
    lastTurnPrompt = (msg.params.input || []).filter((i) => i.type === "text").map((i) => i.text).join("\\n");
    lastInputImages = (msg.params.input || []).filter((i) => i.type === "image").length;
    send({ method: "turn/completed", params: { threadId: "wrong-thread", turn: { id: lastTurnId, status: "failed" } } });
    if (previous) send({ method: "turn/completed", params: { threadId: tid, turn: { id: previous, status: "failed" } } });
    send({ id: msg.id, result: { turn: { id: lastTurnId } } });

    if (lastPermissions === "pressmake-plan-read-only") {
      // First attempt a write tool (MUST be rejected by Plan Mode!), then submit questionnaire or plan!
      pendingCallTool = lastTurnPrompt.includes("QUESTIONNAIRE") ? "questionnaire" : "plan";
      send({
        id: "plan_write_probe",
        method: "item/tool/call",
        params: {
          threadId: tid,
          turnId: lastTurnId,
          callId: "c_write_probe",
          tool: "pressmake_update_tuning_config",
          arguments: { patch: { turnRate: 4.5 } },
        },
      });
      return;
    }

    const invalidCalls = [
      ["missing-thread", { turnId: lastTurnId }],
      ["wrong-thread", { threadId: "wrong-thread", turnId: lastTurnId }],
      ["missing-turn", { threadId: tid }],
      ["wrong-turn", { threadId: tid, turnId: previous || "wrong-turn" }],
    ];
    rejectedCalls.clear();
    // Delay the wrong-turn case until after the client receives the turn/start response.
    setTimeout(() => {
      for (const [id, identity] of invalidCalls) {
        send({
          id: "reject-" + id, method: "item/tool/call",
          params: { ...identity, tool: "pressmake_playtest_candidate", callId: id, arguments: { seed: -1 } },
        });
      }
    }, 10);
    return;
  }

  if (typeof msg.id === "string" && msg.id.startsWith("reject-")) {
    rejectedCalls.set(msg.id.slice(7), msg.result?.success === false);
    if (rejectedCalls.size < 4) return;
    const tid = lastThreadId;
    // Execute mode: invoke pressmake_playtest_candidate and inspect returned multimodal contentItems!
    pendingCallTool = "execute_playtest";
    send({
      id: "exec_pt_call",
      method: "item/tool/call",
      params: {
        threadId: tid,
        turnId: lastTurnId,
        callId: "c_pt",
        tool: "pressmake_playtest_candidate",
        arguments: { seed: 42 },
      },
    });
    return;
  }

  if (msg.id === "plan_write_probe") {
    const writeBlocked = msg.result?.success === false;
    if (!writeBlocked) {
      send({ method: "turn/completed", params: { threadId: lastThreadId, turn: { id: lastTurnId, status: "failed", error: { message: "Write tool was not blocked in Plan Mode!" } } } });
      return;
    }
    if (pendingCallTool === "questionnaire") {
      send({
        id: "plan_tool_final",
        method: "item/tool/call",
        params: {
          threadId: lastThreadId,
          turnId: lastTurnId,
          callId: "c_q",
          tool: "pressmake_ask_questionnaire",
          arguments: {
            title: "确认节奏方向",
            questions: [
              { id: "pace", question: "希望整体节奏偏快还是偏稳？", options: ["爽快高速", "策略稳健"], multiSelect: false },
            ],
          },
        },
      });
    } else {
      send({
        id: "plan_tool_final",
        method: "item/tool/call",
        params: {
          threadId: lastThreadId,
          turnId: lastTurnId,
          callId: "c_p",
          tool: "pressmake_submit_plan",
          arguments: {
            title: "添加浪花粒子与冲刺音效",
            summary: "在不改变核心操控的前提下新增拖尾与 WAV 音效",
            steps: [
              { id: "s1", title: "生成冲刺音效", detail: "合成 44.1kHz WAV 并接入冲刺事件" },
              { id: "s2", title: "验证双视口试玩", detail: "运行候选试玩检查零报错" },
            ],
          },
        },
      });
    }
    return;
  }

  if (msg.id === "plan_tool_final") {
    send({ method: "item/agentMessage/delta", params: { threadId: lastThreadId, turnId: lastTurnId, delta: "PLAN_READY:" + JSON.stringify(inspected()) } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: lastThreadId, turnId: lastTurnId, tokenUsage: { last: { inputTokens: 120, cachedInputTokens: 80, outputTokens: 45 } } } });
    send({ method: "turn/completed", params: { threadId: lastThreadId, turn: { id: lastTurnId, status: "completed" } } });
    return;
  }

  if (msg.id === "exec_pt_call") {
    const items = msg.result?.contentItems || [];
    const hasImage = items.some((i) => i.type === "inputImage" && typeof i.imageUrl === "string" && i.imageUrl.startsWith("data:image/png;base64,"));
    writeFileSync(path.join(lastCandidate, "src", "edited.txt"), "edited by warm Codex", "utf8");
    writeFileSync(path.join(process.env.TMPDIR, "process-still-healthy"), String(process.pid), "utf8");
    const meta = { ...inspected(), hasPlaytestImage: hasImage };
    send({ method: "item/agentMessage/delta", params: { threadId: lastThreadId, turnId: lastTurnId, delta: "M33_OK:" + JSON.stringify(meta) } });
    for (const [last, total] of [
      [{ inputTokens: 400, cachedInputTokens: 210, outputTokens: 90 }, { inputTokens: 400, cachedInputTokens: 210, outputTokens: 90 }],
      [{ inputTokens: 200, cachedInputTokens: 130, outputTokens: 30 }, { inputTokens: 600, cachedInputTokens: 340, outputTokens: 120 }],
      [{ inputTokens: 200, cachedInputTokens: 130, outputTokens: 30 }, { inputTokens: 600, cachedInputTokens: 340, outputTokens: 120 }],
    ]) {
      send({ method: "thread/tokenUsage/updated", params: { threadId: lastThreadId, turnId: lastTurnId, tokenUsage: { last, total } } });
    }
    send({ method: "turn/completed", params: { threadId: lastThreadId, turn: { id: lastTurnId, status: "completed" } } });
  }
});
`,
      "utf8",
    );

    const baseEnv = { ...buildCodexChildEnv(), FAKE_CODEX_PNG_B64: pngB64 };

    // 1. Discovery reports non-recursive external MCPs (filters out pressmake/pressmake_studio!) & capabilities
    const disc = await probeCodexStatus({
      env: baseEnv,
      spawnSpec: { command: process.execPath, args: [m33ServerScript] },
    });
    expect(disc.compatible).toBe(true);
    expect(disc.discoveredMcpServers).toEqual(["blender_mcp"]);
    expect(disc.capabilities).toEqual({ apps: true, hooks: true, multiAgent: true });
    expect(disc.models[0]?.serviceTiers).toEqual([
      { id: "priority", name: "Fast", description: "2x speed" },
      { id: "ultrafast", name: "Ultrafast", description: "Fastest responses" },
    ]);

    const nonTmpBase = await realpath(await mkdtemp(path.join(os.homedir(), ".pm-m33-test-")));
    const pool = new CodexServerPool();
    try {
      const projectDir = path.join(nonTmpBase, "project");
      const candidate = async (name: string) => {
        const base = path.join(nonTmpBase, name);
        const workspaceDir = path.join(base, "work");
        const privateTmpDir = path.join(base, "tmp");
        await mkdir(path.join(workspaceDir, "src"), { recursive: true });
        await mkdir(privateTmpDir);
        await writeFile(path.join(workspaceDir, "src", "config.json"), JSON.stringify({ schemaVersion: 1, specs: [], values: {} }));
        return { base, workspaceDir, privateTmpDir };
      };
      const cand1 = await candidate("candidate-1");
      const cand2 = await candidate("candidate-2");
      await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
      const playtestCandidate = vi.fn(async () => ({
        ok: true,
        promotable: true,
        passedCount: 4,
        totalCount: 4,
        failedAssertions: [],
        consoleErrors: [],
        summary: "All 4 checks passed",
        screenshotDataUrls: [`data:image/png;base64,${pngB64}`],
      }));
      const makeSession = (
        initialSnapshot?: CodingRunResult["snapshot"],
        dir = projectDir,
        env: Record<string, string> = baseEnv,
        serviceTier?: string,
      ) => new CodexCodingSession({
        modelId: "gpt-6.2-sol",
        ...(serviceTier ? { serviceTier } : {}),
        serverPool: pool,
        projectKey: "proj-m33",
        projectDir: dir,
        sandboxBaseDir: path.join(nonTmpBase, "codex"),
        webSearchMode: "live",
        shellNetworkMode: "project-allowed",
        allowedMcpServers: ["blender_mcp", "pressmake", "pressmake_studio"],
        ...(initialSnapshot ? { initialSnapshot } : {}),
        hostToolCallbacks: { playtestCandidate },
        env,
        spawnSpec: { command: process.execPath, args: [m33ServerScript] },
      });

      const cmdBase: TurnCommand = {
        commandId: "cmd-m33-1",
        projectId: "proj-m33",
        expectedRevision: 1,
        expectedCasVersion: 1,
        workerEpoch: 1,
        kind: "edit",
        prompt: "Add dash polish",
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2026-11-29T00:00:00.000Z",
      };

      const s1 = makeSession();
      const r1 = await s1.run({
        attemptId: "att-m33-1",
        mode: "execute",
        baseRevision: 1,
        nextRevision: 2,
        command: cmdBase,
        ...cand1,
        systemPrompt: "Studio",
        userPrompt: "Add dash polish",
        skills: [
          { slug: "game-studio", description: "Test skill", body: "Use the project override.", disableModelInvocation: false },
          { slug: "engine-skill", description: "Engine skill", body: "Use the engine skill.", disableModelInvocation: false },
        ],
      });
      expect(r1.settled, r1.errorMessage).toBe(true);
      expect(r1.cachedInputTokens).toBe(340);
      expect(r1.inputTokens).toBe(600);
      expect(r1.outputTokens).toBe(120);
      const meta = (res: CodingRunResult) => JSON.parse(res.finalText.slice(res.finalText.indexOf(":") + 1));
      const m1 = meta(r1);
      expect(m1.method).toBe("thread/start");
      const shellLaunchRule = "Do not spawn Chrome, Chromium, Playwright browsers, Blender or Godot";
      expect(m1.developerInstructions).toContain("not a Git repository");
      expect(m1.developerInstructions).toContain("git status");
      expect(m1.developerInstructions.includes(shellLaunchRule)).toBe(process.platform === "darwin");
      expect(m1.developerInstructions.includes("zsh ties it to PATH")).toBe(process.platform === "darwin");
      if (process.platform === "darwin") {
        expect(m1.developerInstructions).toContain("for candidate_dir in ...");
        expect(m1.developerInstructions).toContain("Run browser validation through pressmake_playtest_candidate.");
      }
      expect(m1.memoryIsolation).toEqual({
        featuresMemories: false,
        useMemories: false,
        generateMemories: false,
      });
      expect(m1.extraRoots).toHaveLength(1);
      expect(m1.prompt).toContain(`Staged skill directory for this turn: \`${m1.extraRoots[0]}\``);
      expect(m1.skillsList).toEqual({ cwds: [cand1.workspaceDir], forceReload: true });
      expect(m1.stagedSkillFiles).toEqual([
        { slug: "engine-skill", entries: ["SKILL.md"], content: expect.stringContaining("Use the engine skill.") },
        { slug: "game-studio", entries: ["SKILL.md"], content: expect.stringContaining("Use the project override.") },
      ]);
      await expect(lstat(m1.extraRoots[0])).rejects.toMatchObject({ code: "ENOENT" });
      expect(m1.blenderEnabled).toBe(true);
      expect(m1.pressmakeEnabled).toBe(false);
      expect(m1.studioEnabled).toBe(false);
      expect(m1.webSearch).toBe("live");
      expect(m1.networkEnabled).toBe(true);
      expect(m1.hasPlaytestImage).toBe(true);
      expect(m1.candidate).toBe(cand1.workspaceDir);
      expect(m1.cwd).not.toContain(cand1.base);
      expect(m1.tmpdir).toBe(m1.tmp);
      expect(m1.tmpdir).toBe(m1.temp);
      expect(m1.tmpdir).not.toBe(cand1.privateTmpDir);
      expect(m1.filesystem).toMatchObject({
        [cand1.workspaceDir]: "write",
        [m1.tmpdir]: "write",
        [path.join(projectDir, ".pressmake")]: "none",
      });
      expect(m1.tempExists).toBe(true);
      expect(m1.rejectedCalls).toEqual([
        ["missing-thread", true], ["wrong-thread", true], ["missing-turn", true], ["wrong-turn", true],
      ]);
      expect(pool.getStats().misses).toBe(1);
      expect((await lstat(m1.tmpdir)).isDirectory()).toBe(true);
      if (process.platform !== "win32") expect((await lstat(m1.tmpdir)).mode & 0o777).toBe(0o700);

      await rm(cand1.base, { recursive: true, force: true });
      const s2 = makeSession(r1.snapshot);
      const run2 = {
        attemptId: "att-m33-2",
        mode: "execute" as const,
        baseRevision: 2,
        nextRevision: 5,
        command: { ...cmdBase, commandId: "cmd-m33-2" },
        ...cand2,
        systemPrompt: "Studio",
        userPrompt: "Second turn on warm pool",
        skills: [],
      };
      const r2 = await s2.run(run2);
      expect(r2.settled, r2.errorMessage).toBe(true);
      const m2 = meta(r2);
      expect(m2.pid).toBe(m1.pid);
      expect(m2.developerInstructions.includes(shellLaunchRule)).toBe(process.platform === "darwin");
      expect(m2.extraRoots).toEqual([]);
      expect(m2.stagedSkillFiles).toEqual([]);
      expect(m2.cwd).toBe(m1.cwd);
      expect(m2.tmpdir).toBe(m1.tmpdir);
      expect(m2.tempExists).toBe(true);
      expect(m2.candidate).toBe(cand2.workspaceDir);
      expect(await readFile(path.join(cand2.workspaceDir, "src", "edited.txt"), "utf8")).toBe("edited by warm Codex");
      expect(m2.method).toBe("thread/fork");
      expect(m2.memoryIsolation).toEqual({
        featuresMemories: false,
        useMemories: false,
        generateMemories: false,
      });
      expect(m2.forkParams).toEqual({ threadId: m1.threadId, lastTurnId: m1.turnId });
      expect(pool.getStats().hits).toBeGreaterThanOrEqual(1);

      const repair = await s2.run({ ...run2, repairFeedback: {
        stage: "playtest", round: 1, summary: "fix frame", details: [],
        screenshotDataUrls: [`data:image/png;base64,${pngB64}`],
      } });
      expect(repair.settled, repair.errorMessage).toBe(true);
      const mr = meta(repair);
      expect(mr.threadId).toBe(m2.threadId);
      expect(mr.turnId).not.toBe(m2.turnId);
      expect(mr.inputImages).toBe(1);
      expect(playtestCandidate).toHaveBeenCalledTimes(3);

      await pool.retireAll();
      await expect(lstat(m1.tmpdir)).rejects.toMatchObject({ code: "ENOENT" });
      const cold = await makeSession(repair.snapshot).run({
        ...run2, attemptId: "cold", baseRevision: 5, nextRevision: 6, userPrompt: "Cold pool continuation",
      });
      expect(cold.settled, cold.errorMessage).toBe(true);
      expect(meta(cold).method).toBe("thread/fork");
      expect(meta(cold).forkParams).toEqual({ threadId: mr.threadId, lastTurnId: mr.turnId });

      const mismatched = await makeSession(repair.snapshot).run({
        ...run2, attemptId: "wrong-base", baseRevision: 2, userPrompt: "Wrong revision",
      });
      expect(mismatched.settled, mismatched.errorMessage).toBe(true);
      expect(meta(mismatched).method).toBe("thread/start");

      const copiedDir = path.join(nonTmpBase, "project-copy");
      await mkdir(copiedDir);
      const copiedProject = await makeSession(undefined, copiedDir).run({ ...run2, attemptId: "copy" });
      expect(copiedProject.settled, copiedProject.errorMessage).toBe(true);
      expect(meta(copiedProject).pid).not.toBe(meta(cold).pid);

      await pool.retireAll();
      const fallback = await makeSession(repair.snapshot, projectDir, {
        ...baseEnv, FAKE_CODEX_MISSING_THREAD: "1",
      }).run({ ...run2, attemptId: "missing-thread", baseRevision: 5 });
      expect(fallback.settled, fallback.errorMessage).toBe(true);
      expect(meta(fallback).method).toBe("thread/start");
      expect(meta(fallback).prompt).toContain("Recent verified project conversation summary");

      const planRequest = {
        ...run2,
        attemptId: "att-m33-plan",
        mode: "plan" as const,
        baseSourceRev: "src_rev_demo",
      };
      const rQ = await makeSession(r2.snapshot).run({
        ...planRequest, userPrompt: "QUESTIONNAIRE: redesign enemy waves",
      });
      expect(rQ.settled, rQ.errorMessage).toBe(true);
      expect(rQ.questionnaire?.questions[0]?.options).toEqual(["爽快高速", "策略稳健"]);
      const planned = meta(rQ);
      expect(planned.blenderEnabled).toBe(false);
      expect(planned.pressmakeEnabled).toBe(false);
      expect(planned.studioEnabled).toBe(false);
      expect(planned.networkEnabled).toBe(false);
      expect(planned.webSearch).toBe("cached");
      expect(Object.values(planned.filesystem)).not.toContain("write");
      expect(planned.filesystem[path.join(projectDir, ".pressmake")]).toBe("none");
      expect(planned.toolNames).not.toContain("pressmake_playtest_candidate");
      expect(planned.developerInstructions).toContain("not a Git repository");
      expect(planned.developerInstructions).not.toContain(shellLaunchRule);

      const rP = await makeSession(r2.snapshot).run({
        ...planRequest,
        questionnaireAnswers: { pace: "爽快高速" },
        questionnaireQuestions: { pace: "希望整体节奏偏快还是偏稳？" },
        userPrompt: "Submit plan for dash polish",
      });
      expect(rP.settled, rP.errorMessage).toBe(true);
      expect(rP.plan?.title).toContain("浪花粒子");
      expect(rP.plan?.steps.length).toBe(2);
      expect(meta(rP).prompt).toContain("希望整体节奏偏快还是偏稳？");

      // Verify Codex speed tier (`priority` / `ultrafast`) propagates on thread/fork & turn/start
      const rFast = await makeSession(r2.snapshot, projectDir, baseEnv, "ultrafast").run({
        ...planRequest,
        attemptId: "att-m33-fast",
        userPrompt: "Submit plan at ultrafast tier",
      });
      expect(rFast.settled, rFast.errorMessage).toBe(true);
      expect(meta(rFast).threadServiceTier).toBe("ultrafast");
      expect(meta(rFast).turnServiceTier).toBe("ultrafast");
      expect(meta(rFast).memoryIsolation).toEqual({
        featuresMemories: false,
        useMemories: false,
        generateMemories: false,
      });
    } finally {
      await pool.disposeAll();
      await rm(nonTmpBase, { recursive: true, force: true });
    }
  }, 45_000);

  it("enforces cross-project memory isolation on thread/start, thread/fork, probe, image-provider, poolFingerprint, and stale snapshots", async () => {
    expect(CODEX_MEMORY_ISOLATION_VERSION).toBe(1);
    expect(CODEX_ISOLATION_CONFIG).toEqual({
      "features.memories": false,
      "memories.use_memories": false,
      "memories.generate_memories": false,
    });

    // 1. poolFingerprint changes when memoryIsolationVersion changes (never reuses pre-isolation warm server)
    const fpV0 = buildCodexPoolFingerprint({
      executable: "/usr/local/bin/codex",
      mode: "execute",
      memoryIsolationVersion: 0,
    });
    const fpV1 = buildCodexPoolFingerprint({
      executable: "/usr/local/bin/codex",
      mode: "execute",
      memoryIsolationVersion: CODEX_MEMORY_ISOLATION_VERSION,
    });
    expect(fpV1).not.toBe(fpV0);
    expect(buildCodexPoolFingerprint({ executable: "/usr/local/bin/codex", mode: "execute" })).toBe(fpV1);

    const png = makeRealPng();
    const pngB64 = png.toString("base64");
    const captureLog = path.join(tempDir, "isolation-rpc.jsonl");
    const serverScript = path.join(tempDir, "fake-codex-isolation.mjs");
    await writeFile(
      serverScript,
      `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = process.env.CAPTURE_LOG;
const pngB64 = process.env.FAKE_CODEX_PNG_B64 || "";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadSeq = 0;
let turnSeq = 0;
let lastThreadId = "";
let lastMethod = "";
let lastPermissions = "";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake-codex/0.172.0" } });
    return;
  }
  if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { mcp_servers: {} } } });
    return;
  }
  if (msg.method === "model/list") {
    send({ id: msg.id, result: { data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }] } });
    return;
  }
  if (msg.method === "account/read") {
    send({ id: msg.id, result: { account: { email: "iso@example.com" } } });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/fork") {
    lastMethod = msg.method;
    lastPermissions = msg.params?.permissions || "";
    lastThreadId = "thr_iso_" + (++threadSeq);
    appendFileSync(logPath, JSON.stringify({
      method: msg.method,
      permissions: lastPermissions,
      threadId: msg.params?.threadId ?? null,
      config: msg.params?.config ?? {},
    }) + "\\n");
    const profile = msg.params?.config?.permissions?.[lastPermissions];
    const sandbox = lastPermissions === "pressmake-workspace"
      ? {
          type: "workspaceWrite",
          writableRoots: Object.keys(profile?.filesystem ?? {}).filter((d) => profile.filesystem[d] === "write"),
          networkAccess: Boolean(profile?.network?.enabled),
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        }
      : { type: "readOnly", networkAccess: false };
    send({ id: msg.id, result: { thread: { id: lastThreadId }, activePermissionProfile: { id: lastPermissions }, sandbox } });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const turnId = "turn_iso_" + (++turnSeq);
    send({ id: msg.id, result: { turn: { id: turnId } } });
    if (lastPermissions === "pressmake-image") {
      send({ method: "item/completed", params: { threadId: tid, turnId, item: { id: "img_1", type: "imageGeneration", status: "completed", result: pngB64 } } });
      send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      return;
    }
    const promptText = (msg.params.input || []).filter((i) => i.type === "text").map((i) => i.text).join("\\n");
    send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, delta: JSON.stringify({ method: lastMethod, promptText }) } });
    send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
  }
});
`,
      "utf8",
    );

    const env = { ...buildCodexChildEnv(), CAPTURE_LOG: captureLog, FAKE_CODEX_PNG_B64: pngB64 };
    const spawnSpec = { command: process.execPath, args: [serverScript] };

    // 2. Compatibility probe thread disables memories
    const probe = await probeCodexStatus({ env, spawnSpec });
    expect(probe.compatible).toBe(true);

    // 3. Ephemeral image-provider thread disables memories
    const img = await generateImageWithCodex({ prompt: "Cartoon kart icon", env, spawnSpec });
    expect(img.mediaType).toBe("image/png");

    // 4. Fresh execute turn + isolated follow-up thread/fork + stale/pre-isolation snapshot fork guard
    const ws = path.join(tempDir, "iso-ws");
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(path.join(ws, "src", "config.json"), JSON.stringify({ schemaVersion: 1, specs: [], values: {} }));
    const sandboxBaseDir = path.join(tempDir, "iso-sandbox");
    const cmd: TurnCommand = {
      commandId: "cmd-iso-1",
      projectId: "proj-iso",
      expectedRevision: 1,
      expectedCasVersion: 1,
      workerEpoch: 1,
      kind: "edit",
      prompt: "Build cartoon kart circuit",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-12-02T10:00:00.000Z",
    };

    const s1 = new CodexCodingSession({ modelId: "gpt-6.2-sol", sandboxBaseDir, projectDir: tempDir, env, spawnSpec });
    const r1 = await s1.run({
      attemptId: "att-iso-1",
      mode: "execute",
      baseRevision: 1,
      nextRevision: 2,
      command: cmd,
      workspaceDir: ws,
      systemPrompt: "Studio",
      userPrompt: "Build cartoon kart circuit",
    });
    expect(r1.settled, r1.errorMessage).toBe(true);
    expect(r1.snapshot.adapterKind).toBe("codex-cli");
    if (r1.snapshot.adapterKind !== "codex-cli") throw new Error("Expected codex-cli snapshot");
    expect(r1.snapshot.restoreCapability).toBe("full");
    const r1Payload = JSON.parse(r1.snapshot.payloadJson) as Record<string, unknown>;
    expect(r1Payload.memoryIsolationVersion).toBe(CODEX_MEMORY_ISOLATION_VERSION);

    // Isolated follow-up turn forks cleanly
    const s2 = new CodexCodingSession({
      modelId: "gpt-6.2-sol",
      sandboxBaseDir,
      projectDir: tempDir,
      initialSnapshot: r1.snapshot,
      env,
      spawnSpec,
    });
    const r2 = await s2.run({
      attemptId: "att-iso-2",
      mode: "execute",
      baseRevision: 2,
      nextRevision: 3,
      command: { ...cmd, commandId: "cmd-iso-2" },
      workspaceDir: ws,
      systemPrompt: "Studio",
      userPrompt: "Tune drift mini-turbo",
    });
    expect(r2.settled, r2.errorMessage).toBe(true);
    expect(JSON.parse(r2.finalText).method).toBe("thread/fork");

    // Legacy pre-isolation snapshot (missing memoryIsolationVersion) MUST NOT fork contaminated thread
    // AND must strip pre-isolation assistant replies from its handoff summary!
    const { memoryIsolationVersion: _dropped, ...legacyPayload } = r1Payload;
    const poisonedTranscript = [
      { role: "user", text: "Build cartoon kart circuit" },
      { role: "assistant", text: "PRE_ISOLATION_COASTAL_MEMORY_POISON_MUST_NOT_LEAK" },
    ];
    const legacySnapshot: typeof r1.snapshot = {
      ...r1.snapshot,
      payloadJson: JSON.stringify({ ...legacyPayload, transcript: poisonedTranscript }),
    };
    const sLegacy = new CodexCodingSession({
      modelId: "gpt-6.2-sol",
      sandboxBaseDir,
      projectDir: tempDir,
      initialSnapshot: legacySnapshot,
      env,
      spawnSpec,
    });
    const preRunExport = await sLegacy.exportSnapshot();
    expect(preRunExport.adapterKind).toBe("codex-cli");
    if (preRunExport.adapterKind === "codex-cli") {
      expect(preRunExport.restoreCapability).toBe("transcript-only");
      expect(JSON.parse(preRunExport.payloadJson).memoryIsolationVersion).toBeUndefined();
    }
    const rLegacy = await sLegacy.run({
      attemptId: "att-iso-legacy",
      mode: "execute",
      baseRevision: 2,
      nextRevision: 4,
      command: { ...cmd, commandId: "cmd-iso-legacy" },
      workspaceDir: ws,
      systemPrompt: "Studio",
      userPrompt: "Fresh turn from legacy snapshot",
    });
    expect(rLegacy.settled, rLegacy.errorMessage).toBe(true);
    const legacyOut = JSON.parse(rLegacy.finalText) as { method: string; promptText: string };
    expect(legacyOut.method).toBe("thread/start");
    expect(legacyOut.promptText).toContain("Recent verified project conversation summary");
    expect(legacyOut.promptText).toContain("Build cartoon kart circuit");
    expect(legacyOut.promptText).not.toContain("PRE_ISOLATION_COASTAL_MEMORY_POISON_MUST_NOT_LEAK");
    expect(rLegacy.snapshot.adapterKind).toBe("codex-cli");
    if (rLegacy.snapshot.adapterKind === "codex-cli") {
      expect(rLegacy.snapshot.restoreCapability).toBe("full");
      expect(JSON.parse(rLegacy.snapshot.payloadJson).memoryIsolationVersion).toBe(CODEX_MEMORY_ISOLATION_VERSION);
    }

    // Old memoryIsolationVersion: 0 snapshot restored via restore() also refuses fork
    const staleSession = new CodexCodingSession({ modelId: "gpt-6.2-sol", sandboxBaseDir, projectDir: tempDir, env, spawnSpec });
    await staleSession.restore({
      ...r1.snapshot,
      payloadJson: JSON.stringify({ ...legacyPayload, memoryIsolationVersion: 0 }),
    });
    const rStale = await staleSession.run({
      attemptId: "att-iso-stale",
      mode: "execute",
      baseRevision: 2,
      nextRevision: 5,
      command: { ...cmd, commandId: "cmd-iso-stale" },
      workspaceDir: ws,
      systemPrompt: "Studio",
      userPrompt: "Fresh turn from v0 snapshot",
    });
    expect(rStale.settled, rStale.errorMessage).toBe(true);
    expect(JSON.parse(rStale.finalText).method).toBe("thread/start");

    const compactedText = `${"Retain the kart controls. ".repeat(20)}Keep the curb collision threshold.`;
    const compactedSession = new CodexCodingSession({
      modelId: "gpt-6.2-sol", sandboxBaseDir, projectDir: tempDir, env, spawnSpec,
      initialSnapshot: {
        ...r1.snapshot,
        cliSessionId: null,
        restoreCapability: "transcript-only",
        payloadJson: JSON.stringify({
          compacted: true,
          memoryIsolationVersion: CODEX_MEMORY_ISOLATION_VERSION,
          summary: compactedText,
          transcript: [{ role: "assistant", text: compactedText, at: r1.snapshot.savedAt, kind: "compaction" }],
        }),
      },
    });
    const fromCompaction = await compactedSession.run({
      attemptId: "att-iso-compacted",
      mode: "execute",
      baseRevision: 2,
      nextRevision: 5,
      command: { ...cmd, commandId: "cmd-iso-compacted" },
      workspaceDir: ws,
      systemPrompt: "Studio",
      userPrompt: "Continue adjusting the track",
    });
    expect(fromCompaction.settled, fromCompaction.errorMessage).toBe(true);
    const compactedOut = JSON.parse(fromCompaction.finalText) as { method: string; promptText: string };
    expect(compactedOut.method).toBe("thread/start");
    expect(compactedOut.promptText.split("Keep the curb collision threshold.")).toHaveLength(2);

    // Verify EVERY single thread/start and thread/fork across probe, image-provider, and sessions sent CODEX_ISOLATION_CONFIG!
    const entries = (await readFile(captureLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; permissions: string; config: Record<string, unknown> });
    expect(entries.some((e) => e.permissions === ":read-only" && e.method === "thread/start")).toBe(true);
    expect(entries.some((e) => e.permissions === "pressmake-image" && e.method === "thread/start")).toBe(true);
    expect(entries.some((e) => e.permissions === "pressmake-workspace" && e.method === "thread/start")).toBe(true);
    expect(entries.some((e) => e.permissions === "pressmake-workspace" && e.method === "thread/fork")).toBe(true);
    for (const entry of entries) {
      expect(entry.config["features.memories"], `${entry.method} (${entry.permissions})`).toBe(false);
      expect(entry.config["memories.use_memories"], `${entry.method} (${entry.permissions})`).toBe(false);
      expect(entry.config["memories.generate_memories"], `${entry.method} (${entry.permissions})`).toBe(false);
      if (entry.permissions === "pressmake-workspace") {
        const fsPerm = (entry.config.permissions as Record<string, { filesystem?: Record<string, string> }> | undefined)
          ?.["pressmake-workspace"]?.filesystem ?? {};
        const deniedKeys = Object.entries(fsPerm)
          .filter(([, mode]) => mode === "none")
          .map(([p]) => path.basename(p));
        expect(deniedKeys).toEqual(
          expect.arrayContaining(["memories", "memories_v2", "memories_extensions", "memories_1.sqlite", "memories_v2_1.sqlite"]),
        );
      }
    }
  }, 30_000);

  it("isolates mode='text' in Codex: read-only ephemeral sandbox, zero dynamicTools, disabled web_search, no Plan Mode instructions, and no pool leak", async () => {
    const serverScript = path.join(tempDir, "fake-codex-text-mode.mjs");
    await writeFile(
      serverScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let startCapture = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { serverInfo: { name: "codex-text", version: "0.173.0" } } });
    return;
  }
  if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { mcp_servers: { blender_mcp: {} } } } });
    return;
  }
  if (msg.method === "skills/extraRoots/set" || msg.method === "skills/list") {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "thread/start") {
    startCapture = {
      ephemeral: msg.params?.ephemeral,
      permissions: msg.params?.permissions,
      dynamicTools: msg.params?.dynamicTools,
      developerInstructions: msg.params?.developerInstructions,
      webSearch: msg.params?.config?.web_search,
      blenderEnabled: msg.params?.config?.["mcp_servers.blender_mcp.enabled"],
    };
    send({
      id: msg.id,
      result: {
        thread: { id: "thr_text_1" },
        activePermissionProfile: { id: msg.params?.permissions },
        sandbox: { type: "readOnly", networkAccess: false },
      },
    });
    return;
  }
  if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_text_1" } } });
    send({ method: "item/agentMessage/delta", params: { threadId: "thr_text_1", turnId: "turn_text_1", delta: JSON.stringify({ ...startCapture, turnEffort: msg.params?.effort }) } });
    send({ method: "turn/completed", params: { threadId: "thr_text_1", turn: { id: "turn_text_1", status: "completed" } } });
  }
});
`,
      "utf8",
    );

    const ws = path.join(tempDir, "text-mode-ws");
    const privTmp = path.join(tempDir, "text-mode-tmp");
    await mkdir(ws, { recursive: true });
    await mkdir(privTmp, { recursive: true });
    const pool = new CodexServerPool();
    try {
      const session = new CodexCodingSession({
        modelId: "gpt-6.2-sol",
        reasoningEffort: "xhigh",
        sandboxBaseDir: path.join(tempDir, "text-mode-sandbox"),
        serverPool: pool,
        projectKey: "enhance-ephemeral",
        webSearchMode: "cached",
        allowedMcpServers: ["blender_mcp"],
        env: buildCodexChildEnv(),
        spawnSpec: { command: process.execPath, args: [serverScript] },
      });
      const res = await session.run({
        attemptId: "att-text-1",
        mode: "text",
        command: {
          commandId: "cmd-text-1",
          projectId: "enhance-ephemeral",
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: 1,
          kind: "edit",
          prompt: "Make a cozy voxel bakery",
          createdAt: "2026-12-03T15:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        workspaceDir: ws,
        privateTmpDir: privTmp,
        skills: [],
        systemPrompt: "DIRECTOR_ENHANCER_ONLY",
        userPrompt: "Make a cozy voxel bakery",
      });
      expect(res.settled, res.errorMessage).toBe(true);
      const captured = JSON.parse(res.finalText) as {
        ephemeral: boolean;
        permissions: string;
        dynamicTools: unknown[];
        developerInstructions: string;
        webSearch: string;
        blenderEnabled: boolean;
        turnEffort: string;
      };
      expect(captured.ephemeral).toBe(true);
      expect(captured.permissions).toBe("pressmake-plan-read-only");
      expect(captured.dynamicTools).toEqual([]);
      expect(captured.webSearch).toBe("disabled");
      expect(captured.blenderEnabled).toBe(false);
      expect(captured.turnEffort).toBe("medium");
      expect(captured.developerInstructions).toBe("DIRECTOR_ENHANCER_ONLY");
      expect(captured.developerInstructions).not.toContain("pressmake_submit_plan");
      expect(captured.developerInstructions).not.toContain("pressmake_ask_questionnaire");
      expect(captured.developerInstructions).not.toContain("[Plan Mode");
      // Pure-text ephemeral calls must NOT acquire/leak throwaway entries in CodexServerPool
      expect(pool.getStats().misses).toBe(0);
      expect(pool.getStats().warmCount).toBe(0);
    } finally {
      await pool.disposeAll();
    }
  }, 20_000);

  it("adapts Codex turn effort for auto/deep modes, injects Execution Efficiency guidance, and reports contextInputTokens", async () => {
    const serverScript = path.join(tempDir, "fake-codex-effort-mode.mjs");
    await writeFile(
      serverScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let lastDeveloperInstructions = "";
let turnCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake-codex/0.116.0" } });
    return;
  }
  if (msg.method === "account/read") {
    send({ id: msg.id, result: { account: { type: "chatgpt" } } });
    return;
  }
  if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: {} } });
    return;
  }
  if (msg.method === "model/list") {
    send({
      id: msg.id,
      result: {
        data: [{
          id: "gpt-6.2-sol",
          model: "gpt-6.2-sol",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
          ],
          defaultReasoningEffort: "xhigh",
          isDefault: true,
        }],
      },
    });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    lastDeveloperInstructions = msg.params?.developerInstructions ?? "";
    const perms = msg.params?.permissions || "";
    const profile = msg.params?.config?.permissions?.[perms];
    send({
      id: msg.id,
      result: {
        thread: { id: "thr_eff_1" },
        activePermissionProfile: { id: perms },
        sandbox: {
          type: "workspaceWrite",
          writableRoots: Object.keys(profile?.filesystem ?? {}).filter((d) => profile.filesystem[d] === "write"),
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      },
    });
    return;
  }
  if (msg.method === "turn/start") {
    turnCount += 1;
    const turnId = "turn_eff_" + turnCount;
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thr_eff_1",
        turnId,
        tokenUsage: {
          last: { inputTokens: 218400, cachedInputTokens: 195000, outputTokens: 920 },
          total: { inputTokens: 640000, cachedInputTokens: 580000, outputTokens: 2800 },
        },
      },
    });
    send({
      method: "item/agentMessage/delta",
      params: {
        threadId: "thr_eff_1",
        turnId,
        delta: JSON.stringify({
          effort: msg.params?.effort,
          hasEfficiencyRule: lastDeveloperInstructions.includes("[Execution Efficiency]"),
          bansPolling: lastDeveloperInstructions.includes("yield_time_ms"),
        }),
      },
    });
    send({ method: "turn/completed", params: { threadId: "thr_eff_1", turn: { id: turnId, status: "completed" } } });
    return;
  }
  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`,
      "utf8",
    );

    const ws = path.join(tempDir, "effort-mode-ws");
    const privTmp = path.join(tempDir, "effort-mode-tmp");
    await mkdir(ws, { recursive: true });
    await mkdir(privTmp, { recursive: true });
    const pool = new CodexServerPool();
    try {
      const makeSession = (model: { modelId: string; reasoningEffort?: string } =
        { modelId: "gpt-6.2-sol", reasoningEffort: "xhigh" }) =>
        new CodexCodingSession({
          ...model,
          sandboxBaseDir: path.join(tempDir, "effort-mode-sandbox"),
          serverPool: pool,
          projectKey: "effort-mode-proj",
          env: buildCodexChildEnv(),
          spawnSpec: { command: process.execPath, args: [serverScript] },
        });

      const runOne = (kind: "create" | "edit", expectedRevision: number, effortMode: "auto" | "fast" | "deep",
        model?: Parameters<typeof makeSession>[0]) =>
        makeSession(model).run({
          attemptId: `att-${kind}-${effortMode}-${expectedRevision}`,
          mode: "execute",
          effortMode,
          command:
            kind === "create"
              ? {
                  commandId: `cmd-${kind}-${effortMode}`,
                  projectId: "effort-mode-proj",
                  expectedRevision: 0,
                  expectedCasVersion: expectedRevision,
                  workerEpoch: 1,
                  kind: "create",
                  prompt: "Tune kart speed",
                  createdAt: "2026-12-04T01:00:00.000Z",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                }
              : {
                  commandId: `cmd-${kind}-${effortMode}`,
                  projectId: "effort-mode-proj",
                  expectedRevision,
                  expectedCasVersion: expectedRevision,
                  workerEpoch: 1,
                  kind: "edit",
                  prompt: "Tune kart speed",
                  createdAt: "2026-12-04T01:00:00.000Z",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                },
          workspaceDir: ws,
          privateTmpDir: privTmp,
          skills: [],
          systemPrompt: "BASE_PROMPT",
          userPrompt: "Tune kart speed",
        });

      const createAuto = await runOne("create", 0, "auto");
      expect(createAuto.settled, createAuto.errorMessage).toBe(true);
      expect(createAuto.contextInputTokens).toBe(218_400);
      expect(JSON.parse(createAuto.finalText)).toEqual({
        effort: "xhigh",
        hasEfficiencyRule: true,
        bansPolling: true,
      });

      const editAuto = await runOne("edit", 1, "auto");
      expect(editAuto.settled, editAuto.errorMessage).toBe(true);
      expect(JSON.parse(editAuto.finalText)).toEqual({
        effort: "medium",
        hasEfficiencyRule: true,
        bansPolling: true,
      });

      const editDeep = await runOne("edit", 1, "deep");
      expect(editDeep.settled, editDeep.errorMessage).toBe(true);
      expect(JSON.parse(editDeep.finalText)).toEqual({
        effort: "xhigh",
        hasEfficiencyRule: true,
        bansPolling: true,
      });

      const withoutEffort = await runOne("edit", 1, "auto", { modelId: "gpt-4.1" });
      expect(withoutEffort.settled, withoutEffort.errorMessage).toBe(true);
      expect(JSON.parse(withoutEffort.finalText)).not.toHaveProperty("effort");
    } finally {
      await pool.disposeAll();
    }
  }, 20_000);
});
