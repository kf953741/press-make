import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingRunResult, RuntimeEvent, TurnCommand } from "@pressmake/protocol";
import * as codexImages from "./codex/images.js";
import {
  BYOK_PRESETS,
  CodexCodingSession,
  PiCodingSession,
  StreamingSecretRedactor,
  buildCodexChildEnv,
  createConfiguredModelRuntime,
  generateImageWithCodex,
  probeCodexStatus,
  readCodexImage,
  redactSecrets,
  redactSessionSnapshot,
  testByokConnection,
} from "./index.js";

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
import { writeFileSync } from "node:fs";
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
        : { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    send({ id: msg.id, result: { thread: { id: tid }, activePermissionProfile: { id: activeId }, sandbox } });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    send({ id: msg.id, result: { turn: { id: "turn_1" } } });
    if (mode === "inline-image") {
      const notifications = [
        { method: "item/completed", params: { threadId: tid, item: { id: "img_1", type: "imageGeneration", status: "completed", result: pngB64 } } },
        { method: "turn/completed", params: { threadId: tid, turn: { status: "completed" } } },
      ];
      process.stdout.write(notifications.map((value) => JSON.stringify(value) + "\\n").join(""));
      return;
    }
    if (mode === "image-only") {
      // Assert dangerous tools were disabled & external MCP disabled & reference image received
      const cfg = lastStartParams?.config || {};
      const ok =
        cfg["features.image_generation"] === true &&
        cfg["features.shell_tool"] === false &&
        cfg["features.unified_exec"] === false &&
        cfg["features.multi_agent"] === false &&
        cfg["mcp_servers.external_tool.enabled"] === false &&
        Array.isArray(lastStartParams?.dynamicTools) &&
        lastStartParams.dynamicTools.length === 0;
      if (!ok) {
        send({ method: "turn/completed", params: { threadId: tid, turn: { status: "failed", error: { message: "Sandbox config check failed" } } } });
        return;
      }
      send({
        method: "item/completed",
        params: { threadId: tid, item: { id: "img_1", type: "imageGeneration", status: "completed", result: pngB64, revisedPrompt: "Glowing lantern sailboat" } },
      });
      send({ method: "turn/completed", params: { threadId: tid, turn: { status: "completed" } } });
      return;
    }

    // Call dynamic tool pressmake_update_tuning_config first, then finish turn with inline image!
    send({
      id: "srv_call_1",
      method: "item/tool/call",
      params: {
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
    send({ method: "item/agentMessage/delta", params: { threadId: tid, delta: "Updated sailboat steering and generated art." } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: tid, tokenUsage: { last: { inputTokens: 320, outputTokens: 85 } } } });
    send({
      method: "item/completed",
      params: { threadId: tid, item: { id: "img_inline", type: "imageGeneration", status: "completed", result: pngB64, revisedPrompt: "Lantern boat" } },
    });
    send({ method: "turn/completed", params: { threadId: tid, turn: { status: "completed" } } });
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

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("strips BYOK secrets from Codex env, augments macOS Finder PATH, redacts 401 echoed keys, and binds BYOK presets", async () => {
    const clean = buildCodexChildEnv({
      PATH: ["/usr/bin", "/bin"].join(path.delimiter),
      HOME: "/tmp/home",
      CODEX_HOME: "/tmp/codex-home",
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
});
