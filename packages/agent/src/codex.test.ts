import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingRunResult, RuntimeEvent, TurnCommand } from "@pressmake/protocol";
import * as codexImages from "./codex/images.js";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  BYOK_PRESETS,
  CodexCodingSession,
  CodexServerPool,
  PiCodingSession,
  StreamingSecretRedactor,
  buildCodexChildEnv,
  createConfiguredModelRuntime,
  decodePngRgba,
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
import { writeFileSync } from "node:fs";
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
let pendingCallTool = null;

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
    send({ id: msg.id, result: { data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] } });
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
  if (msg.method === "thread/start" || msg.method === "thread/fork") {
    lastMethod = msg.method;
    lastConfig = msg.params?.config || {};
    lastPermissions = msg.params?.permissions;
    lastThreadId = "thr_" + (++threadSeq);
    const sandbox = {
      type: "workspaceWrite",
      writableRoots: msg.params?.sandboxPolicy?.writableRoots || [],
      networkAccess: Boolean(lastConfig?.["sandbox_workspace_write.network_access"]),
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    };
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
    lastTurnId = "turn_" + (++turnSeq);
    send({ id: msg.id, result: { turn: { id: lastTurnId } } });
    const promptText = (msg.params.input || []).filter((i) => i.type === "text").map((i) => i.text).join("\\n");
    const imageCount = (msg.params.input || []).filter((i) => i.type === "image").length;

    if (lastPermissions === ":read-only") {
      // First attempt a write tool (MUST be rejected by Plan Mode!), then submit questionnaire or plan!
      pendingCallTool = promptText.includes("QUESTIONNAIRE") ? "questionnaire" : "plan";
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
    send({ method: "item/agentMessage/delta", params: { threadId: lastThreadId, delta: "PLAN_READY:" + pendingCallTool } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: lastThreadId, tokenUsage: { last: { inputTokens: 120, cachedInputTokens: 80, outputTokens: 45 } } } });
    send({ method: "turn/completed", params: { threadId: lastThreadId, turn: { id: lastTurnId, status: "completed" } } });
    return;
  }

  if (msg.id === "exec_pt_call") {
    const items = msg.result?.contentItems || [];
    const hasImage = items.some((i) => i.type === "inputImage" && typeof i.imageUrl === "string" && i.imageUrl.startsWith("data:image/png;base64,"));
    const meta = {
      pid: process.pid,
      cwd: process.cwd(),
      tmpdir: process.env.TMPDIR || process.env.TEMP || "",
      method: lastMethod,
      extraRootsOk: Array.isArray(lastExtraRootsParams?.extraRoots) && lastExtraRootsParams.extraRoots.length === 1,
      blenderEnabled: lastConfig?.["mcp_servers.blender_mcp.enabled"],
      pressmakeEnabled: lastConfig?.["mcp_servers.pressmake.enabled"],
      webSearch: lastConfig?.["web_search"],
      hasPlaytestImage: hasImage,
    };
    writeFileSync(path.join(process.cwd(), "src", "m33-meta.json"), JSON.stringify(meta), "utf8");
    send({ method: "item/agentMessage/delta", params: { threadId: lastThreadId, delta: "M33_OK:" + JSON.stringify(meta) } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: lastThreadId, tokenUsage: { last: { inputTokens: 400, cachedInputTokens: 210, outputTokens: 90 } } } });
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

    // Create candidate workspace OUTSIDE shared os.tmpdir() (so single-materialize triggers with zero double-copy!)
    const nonTmpBase = await mkdtemp(path.join(process.cwd(), ".pm-m33-test-"));
    const pool = new CodexServerPool();
    try {
      const cand1 = path.join(nonTmpBase, "cand1");
      const privTmp1 = path.join(nonTmpBase, "priv-tmp-1");
      const skillsDir = path.join(nonTmpBase, "skills");
      await mkdir(path.join(cand1, "src"), { recursive: true });
      await mkdir(privTmp1, { recursive: true });
      await mkdir(path.join(skillsDir, "game-studio"), { recursive: true });
      await writeFile(path.join(skillsDir, "game-studio", "SKILL.md"), "# Game Studio\n", "utf8");
      await writeFile(path.join(cand1, "src", "config.json"), JSON.stringify({ schemaVersion: 1, specs: [], values: {} }), "utf8");

      const makeSession = (initialSnapshot?: CodingRunResult["snapshot"]) =>
        new CodexCodingSession({
          modelId: "gpt-6.2-sol",
          serverPool: pool,
          projectKey: "proj-m33",
          skillPaths: [path.join(skillsDir, "game-studio", "SKILL.md")],
          webSearchMode: "live",
          shellNetworkMode: "disabled",
          allowedMcpServers: ["blender_mcp", "pressmake"], // pressmake MUST STILL be blocked!
          ...(initialSnapshot ? { initialSnapshot } : {}),
          hostToolCallbacks: {
            playtestCandidate: async () => ({
              ok: true,
              promotable: true,
              passedCount: 4,
              totalCount: 4,
              failedAssertions: [],
              consoleErrors: [],
              summary: "All 4 checks passed",
              screenshotDataUrls: [`data:image/png;base64,${pngB64}`],
            }),
          },
          env: baseEnv,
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

      // Turn 1: cold pool miss, thread/start, single-materialize in-place cwd, extraRoots, tiered MCP/web_search, multimodal playtest image!
      const s1 = makeSession();
      const r1 = await s1.run({
        attemptId: "att-m33-1",
        mode: "execute",
        baseRevision: 1,
        command: cmdBase,
        workspaceDir: cand1,
        privateTmpDir: privTmp1,
        systemPrompt: "Studio",
        userPrompt: "Add dash polish",
      });
      expect(r1.settled, r1.errorMessage).toBe(true);
      expect(r1.cachedInputTokens).toBe(210);
      const m1 = JSON.parse(await readFile(path.join(cand1, "src", "m33-meta.json"), "utf8"));
      expect(m1.method).toBe("thread/start");
      expect(m1.extraRootsOk).toBe(true);
      expect(m1.blenderEnabled).toBe(true);
      expect(m1.pressmakeEnabled).toBe(false);
      expect(m1.webSearch).toBe("live");
      expect(m1.hasPlaytestImage).toBe(true);
      expect(path.resolve(m1.cwd)).toBe(path.resolve(cand1)); // ZERO double-copy!
      expect(pool.getStats().misses).toBe(1);

      // Turn 2 (aligned baseRevision === 2 matching Turn 1's produced revision 2): warm pool HIT (same PID!) + thread/fork!
      const r2 = await makeSession(r1.snapshot).run({
        attemptId: "att-m33-2",
        mode: "execute",
        baseRevision: 2,
        command: { ...cmdBase, commandId: "cmd-m33-2" },
        workspaceDir: cand1,
        privateTmpDir: privTmp1,
        systemPrompt: "Studio",
        userPrompt: "Second turn on warm pool",
      });
      expect(r2.settled, r2.errorMessage).toBe(true);
      const m2 = JSON.parse(await readFile(path.join(cand1, "src", "m33-meta.json"), "utf8"));
      expect(m2.pid).toBe(m1.pid); // Warm process reused!
      expect(m2.method).toBe("thread/fork"); // Forked cleanly from turn 1!
      expect(pool.getStats().hits).toBeGreaterThanOrEqual(1);

      // Turn 3 (rollback / revision mismatch: baseRevision=1 != snapshot revision=2): MUST NOT fork stale thread!
      const r3 = await makeSession(r1.snapshot).run({
        attemptId: "att-m33-3",
        mode: "execute",
        baseRevision: 1,
        command: { ...cmdBase, commandId: "cmd-m33-3" },
        workspaceDir: cand1,
        privateTmpDir: privTmp1,
        systemPrompt: "Studio",
        userPrompt: "After rollback",
      });
      expect(r3.settled, r3.errorMessage).toBe(true);
      const m3 = JSON.parse(await readFile(path.join(cand1, "src", "m33-meta.json"), "utf8"));
      expect(m3.method).toBe("thread/start");

      // Turn 4: Plan Mode -> write tool strictly blocked, Questionnaire returned!
      const rQ = await makeSession(r2.snapshot).run({
        attemptId: "att-m33-q",
        mode: "plan",
        baseRevision: 2,
        baseSourceRev: "src_rev_demo",
        command: { ...cmdBase, commandId: "cmd-m33-q" },
        workspaceDir: cand1,
        privateTmpDir: privTmp1,
        systemPrompt: "Studio Plan",
        userPrompt: "QUESTIONNAIRE: redesign enemy waves",
      });
      expect(rQ.settled, rQ.errorMessage).toBe(true);
      expect(rQ.questionnaire?.questions.length).toBe(1);
      expect(rQ.questionnaire?.questions[0]?.options).toEqual(["爽快高速", "策略稳健"]);

      // Turn 5: Plan Mode -> Execution Plan proposal returned!
      const rP = await makeSession(r2.snapshot).run({
        attemptId: "att-m33-p",
        mode: "plan",
        baseRevision: 2,
        baseSourceRev: "src_rev_demo",
        questionnaireAnswers: { pace: "爽快高速" },
        command: { ...cmdBase, commandId: "cmd-m33-p" },
        workspaceDir: cand1,
        privateTmpDir: privTmp1,
        systemPrompt: "Studio Plan",
        userPrompt: "Submit plan for dash polish",
      });
      expect(rP.settled, rP.errorMessage).toBe(true);
      expect(rP.plan?.title).toContain("浪花粒子");
      expect(rP.plan?.steps.length).toBe(2);
    } finally {
      await pool.disposeAll();
      await rm(nonTmpBase, { recursive: true, force: true });
    }
  }, 45_000);
});
