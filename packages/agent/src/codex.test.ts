import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeEvent, TurnCommand } from "@pressmake/protocol";
import {
  BYOK_PRESETS,
  CodexCodingSession,
  PiCodingSession,
  buildCodexChildEnv,
  createConfiguredModelRuntime,
  generateImageWithCodex,
  probeCodexStatus,
  readCodexImage,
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
    send({ id: msg.id, result: { account: { email: "creator@example.com" } } });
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
    send({ id: msg.id, result: { thread: { id: tid }, activePermissionProfile: { id: activeId } } });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    send({ id: msg.id, result: { turn: { id: "turn_1" } } });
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

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("strips all BYOK secrets & tokens from Codex child env and builds custom OpenAI-compatible BYOK runtimes", async () => {
    const clean = buildCodexChildEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      CODEX_HOME: "/tmp/codex-home",
      OPENAI_API_KEY: "sk-canary-must-be-stripped",
      ANTHROPIC_API_KEY: "ant-canary-must-be-stripped",
      PRESSMAKE_SECRET_TOKEN: "pm-canary",
      GITHUB_TOKEN: "gh-canary",
    });
    expect(clean.PATH).toBe("/usr/bin");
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
    const dirEscapeLink = path.join(threadDir, "escape-dir");
    await writeFile(okPath, png);
    await writeFile(outsidePath, png);
    await symlink(outsideDir, dirEscapeLink, process.platform === "win32" ? "junction" : "dir");
    let createdFileSymlink = false;
    try {
      await symlink(outsidePath, symlinkPath, "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const decoded = await readCodexImage({ savedPath: okPath }, "thr_safe", { CODEX_HOME: codexHome });
    expect(decoded.mediaType).toBe("image/png");
    expect(decoded.bytes.equals(png)).toBe(true);

    // Escape via outside path, directory junction/symlink, or file symlink MUST fail!
    await expect(
      readCodexImage({ savedPath: outsidePath }, "thr_safe", { CODEX_HOME: codexHome }),
    ).rejects.toThrow(/escapes/i);
    await expect(
      readCodexImage({ savedPath: path.join(dirEscapeLink, "secret.png") }, "thr_safe", { CODEX_HOME: codexHome }),
    ).rejects.toThrow(/escapes/i);
    if (createdFileSymlink) {
      await expect(
        readCodexImage({ savedPath: symlinkPath }, "thr_safe", { CODEX_HOME: codexHome }),
      ).rejects.toThrow(/escapes/i);
    }
    await expect(
      readCodexImage({ result: Buffer.from("not-an-image").toString("base64") }, "thr_safe", { CODEX_HOME: codexHome }),
    ).rejects.toThrow(/unsupported/i);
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

    // 2. CodexCodingSession executes dynamic tool + edits workspace + captures inline image!
    const session = new CodexCodingSession({
      modelId: "gpt-6.2-sol",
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
    expect(res.settled).toBe(true);
    expect(res.finalText).toContain("Updated sailboat steering");
    expect(res.inputTokens).toBe(320);
    expect(res.outputTokens).toBe(85);
    expect(res.generatedImages?.length).toBe(1);
    expect(res.generatedImages?.[0]?.mediaType).toBe("image/png");
    expect(events.some((e) => e.type === "tool_finished" && e.toolName === "pressmake_update_tuning_config" && e.ok)).toBe(true);
    const updatedCfg = JSON.parse(await readFile(path.join(ws, "src", "config.json"), "utf8"));
    expect(updatedCfg.values.turnRate).toBe(4.2);
    expect(await readFile(path.join(ws, "src", "codex-note.txt"), "utf8")).toContain("edited-by-codex");

    // 3. Migrating a codex-cli snapshot into PiCodingSession MUST NOT crash!
    const piMigrated = new PiCodingSession({
      cwd: ws,
      provider: "openai",
      modelId: "gpt-4.1",
      initialSnapshot: res.snapshot,
    });
    const piSnap = await piMigrated.exportSnapshot();
    expect(piSnap.adapterKind).toBe("pi-sdk");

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
