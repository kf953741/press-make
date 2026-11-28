import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  ExternalCliSnapshotSchema,
  GameConfigSchema,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type GeneratedTurnImage,
  type RuntimeEvent,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  CodexAppServer,
  asRecord,
  requireCodexPermissionProfile,
  type CodexSpawnSpec,
} from "./app-server.js";
import { buildCodexChildEnv, resolveCodexBinary } from "./discovery.js";
import { readCodexImage } from "./images.js";

const TURN_TIMEOUT_MS = 180_000;

interface CodexTranscriptEntry {
  role: "user" | "assistant";
  text: string;
  at: string;
}

interface CodexStoredPayload {
  transcript: CodexTranscriptEntry[];
}

export interface CodexCodingSessionOptions {
  binaryPath?: string;
  modelId?: string;
  reasoningEffort?: string;
  imageGenerationEnabled?: boolean;
  skillPaths?: string[];
  initialSnapshot?: SessionSnapshot;
  env?: Record<string, string>;
  /** Internal test hook to run a fake JSON-RPC server process. */
  spawnSpec?: CodexSpawnSpec;
}

async function copyDirectoryWithoutSymlinks(srcDir: string, dstDir: string): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    const st = await lstat(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      await copyDirectoryWithoutSymlinks(src, dst);
    } else if (st.isFile()) {
      await cp(src, dst);
    }
  }
}

async function stageSkillsOutsideWorkspace(
  skillPaths: readonly string[],
): Promise<{ root: string; cleanup: () => Promise<void> } | null> {
  if (!skillPaths.length) return null;
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-codex-skills-"));
  let copied = 0;
  for (let i = 0; i < skillPaths.length; i++) {
    const src = skillPaths[i]!;
    try {
      const st = await lstat(src);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      await copyDirectoryWithoutSymlinks(src, path.join(root, `skill-${i}`));
      copied++;
    } catch {
      // Skip missing/unreadable skill dir
    }
  }
  if (copied === 0) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  return {
    root,
    cleanup: () => rm(root, { recursive: true, force: true }).catch(() => {}),
  };
}

function parseStageImageDataUrl(dataUrl?: string): string | null {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const trimmed = dataUrl.trim();
  if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return null;
  }
  if (trimmed.length > 14 * 1024 * 1024) return null;
  return trimmed;
}

function parseStoredPayload(snapshot?: SessionSnapshot): {
  threadId: string | null;
  transcript: CodexTranscriptEntry[];
} {
  if (!snapshot || snapshot.adapterKind !== "codex-cli") {
    return { threadId: null, transcript: [] };
  }
  try {
    const parsed = JSON.parse(snapshot.payloadJson) as Partial<CodexStoredPayload>;
    const transcript = Array.isArray(parsed.transcript)
      ? parsed.transcript
          .filter(
            (e): e is CodexTranscriptEntry =>
              Boolean(e && (e.role === "user" || e.role === "assistant") && typeof e.text === "string"),
          )
          .slice(-16)
      : [];
    return { threadId: snapshot.cliSessionId, transcript };
  } catch {
    return { threadId: null, transcript: [] };
  }
}

function buildHandoffPrefix(transcript: readonly CodexTranscriptEntry[]): string {
  if (transcript.length === 0) return "";
  const lines = transcript
    .slice(-8)
    .map((t) => `[${t.role === "user" ? "Creator" : "Assistant"}]: ${t.text.slice(0, 400)}`);
  return `Recent verified project conversation summary (for continuity):\n${lines.join("\n")}\n\nCurrent creator request:\n`;
}

/**
 * Press Make CodingSession adapter for local Codex CLI via `codex app-server`.
 * Runs STRICTLY inside Press Make's isolated `request.workspaceDir` (candidate staging copy,
 * never touching `.pressmake/ledger.sqlite` or CAS!), passes Press Make dynamicTools,
 * captures built-in `imageGeneration` outputs safely, and supports clean abort & rollback.
 */
export class CodexCodingSession implements CodingSession {
  readonly adapterKind = "codex-cli" as const;

  private threadId: string | null = null;
  private transcript: CodexTranscriptEntry[] = [];
  private activeAttempt: {
    attemptId: string;
    server: CodexAppServer | null;
    threadId: string | null;
    turnId: string | null;
    aborted: boolean;
    settledPromise: Promise<void>;
    resolveSettled: () => void;
  } | null = null;
  private readonly settledPromises = new Map<string, Promise<void>>();

  constructor(private readonly options: CodexCodingSessionOptions = {}) {
    const restored = parseStoredPayload(options.initialSnapshot);
    this.threadId = restored.threadId;
    this.transcript = restored.transcript;
  }

  async run(
    request: CodingRunRequest,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<CodingRunResult> {
    if (this.activeAttempt) {
      throw new Error(`CodexCodingSession already running attempt "${this.activeAttempt.attemptId}"`);
    }

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const attempt = {
      attemptId: request.attemptId,
      server: null as CodexAppServer | null,
      threadId: null as string | null,
      turnId: null as string | null,
      aborted: Boolean(request.signal?.aborted),
      settledPromise,
      resolveSettled,
    };
    this.activeAttempt = attempt;
    this.settledPromises.set(request.attemptId, settledPromise);

    const env = this.options.env ?? buildCodexChildEnv();
    const modelId = this.options.modelId?.trim() || "gpt-6.2-sol";
    const onAbort = () => {
      attempt.aborted = true;
      if (attempt.server && attempt.threadId && attempt.turnId) {
        void attempt.server
          .request("turn/interrupt", { threadId: attempt.threadId, turnId: attempt.turnId }, 3_000)
          .catch(() => {});
      }
      void attempt.server?.stop();
    };
    if (!attempt.aborted) {
      request.signal?.addEventListener("abort", onAbort, { once: true });
    }

    let stagedSkills: { root: string; cleanup: () => Promise<void> } | null = null;
    const ops = createRestrictedWorkspaceOps(request.workspaceDir);
    const emit = (ev: RuntimeEvent) => onEvent?.(ev);

    try {
      if (attempt.aborted) {
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "codex-cli",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      const resolved = this.options.spawnSpec
        ? { path: this.options.spawnSpec.command, realPath: this.options.spawnSpec.command }
        : await resolveCodexBinary({
            ...(this.options.binaryPath ? { overridePath: this.options.binaryPath } : {}),
            env,
          });
      if (!resolved) {
        throw new Error("本机未找到可用的 Codex CLI，请在设置中检查 Codex 路径或改用 API Key 模式。");
      }

      stagedSkills = await stageSkillsOutsideWorkspace(this.options.skillPaths ?? []);

      let streamedText = "";
      let inputTokens = 0;
      let outputTokens = 0;
      let activeThreadId: string | null = null;
      const toolStarts = new Map<string, number>();
      const imageImports = new Map<string, Promise<GeneratedTurnImage>>();

      let resolveTurn!: (status: { ok: boolean; errorMessage?: string }) => void;
      const turnDone = new Promise<{ ok: boolean; errorMessage?: string }>((resolve) => {
        resolveTurn = resolve;
      });
      let turnFinished = false;
      const settleTurn = (status: { ok: boolean; errorMessage?: string }) => {
        if (turnFinished) return;
        turnFinished = true;
        resolveTurn(status);
      };

      const executable = process.platform === "darwin" ? resolved.realPath : resolved.path;
      const server = new CodexAppServer(
        executable,
        request.workspaceDir,
        env,
        {
          onExit: (msg) => settleTurn({ ok: false, errorMessage: msg }),
          onServerRequest: async (_id, method, params) => {
            if (method === "item/tool/call") {
              const toolName = String(params.tool ?? params.name ?? "");
              const rawArgs = asRecord(params.arguments) ?? {};
              const callId = String(params.callId ?? params.id ?? `dyn-${Date.now()}`);
              const t0 = Date.now();
              emit({
                type: "tool_started",
                attemptId: request.attemptId,
                callId,
                toolName,
                timestamp: new Date().toISOString(),
              });
              try {
                let text = "";
                if (toolName === "pressmake_get_stage_context") {
                  const readOpt = async (rel: string) => {
                    try {
                      return JSON.parse(await ops.readText(rel));
                    } catch {
                      return null;
                    }
                  };
                  const [config, assets, constraints] = await Promise.all([
                    readOpt("src/config.json"),
                    readOpt("src/assets.manifest.json"),
                    readOpt("design-constraints.json"),
                  ]);
                  text = JSON.stringify({ config, assets, constraints }, null, 2);
                } else if (toolName === "pressmake_update_tuning_config") {
                  const patch = asRecord(rawArgs.patch) as Record<string, number | boolean> | undefined;
                  if (!patch || Object.keys(patch).length === 0) {
                    throw new Error("patch must be a non-empty object");
                  }
                  await ops.updateJsonFile("src/config.json", (parsed) => {
                    const cur = GameConfigSchema.parse(parsed);
                    return GameConfigSchema.parse({
                      ...cur,
                      values: { ...cur.values, ...patch },
                    });
                  });
                  text = `Updated src/config.json keys: ${Object.keys(patch).join(", ")}`;
                } else {
                  throw new Error(`Unsupported dynamic tool: ${toolName}`);
                }
                emit({
                  type: "tool_finished",
                  attemptId: request.attemptId,
                  callId,
                  toolName,
                  ok: true,
                  durationMs: Math.max(0, Date.now() - t0),
                  timestamp: new Date().toISOString(),
                });
                return {
                  contentItems: [{ type: "inputText", text }],
                  success: true,
                };
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                emit({
                  type: "tool_finished",
                  attemptId: request.attemptId,
                  callId,
                  toolName,
                  ok: false,
                  durationMs: Math.max(0, Date.now() - t0),
                  errorMessage: msg,
                  timestamp: new Date().toISOString(),
                });
                return {
                  contentItems: [{ type: "inputText", text: `Error: ${msg}` }],
                  success: false,
                };
              }
            }
            // Reject unexpected out-of-workspace approval prompts safely
            return { decision: "decline" };
          },
          onNotification: (method, params) => {
            if (activeThreadId && params.threadId && params.threadId !== activeThreadId) {
              return;
            }
            const ts = new Date().toISOString();
            if (method === "item/agentMessage/delta" || method === "agentMessage/delta") {
              const delta = typeof params.delta === "string" ? params.delta : "";
              if (delta) {
                streamedText += delta;
                emit({
                  type: "assistant_delta",
                  attemptId: request.attemptId,
                  text: delta,
                  timestamp: ts,
                });
              }
              return;
            }
            if (method === "thread/tokenUsage/updated") {
              const usage = asRecord(asRecord(params.tokenUsage)?.last ?? params.tokenUsage);
              if (typeof usage?.inputTokens === "number") inputTokens = Math.max(inputTokens, usage.inputTokens);
              if (typeof usage?.outputTokens === "number") outputTokens = Math.max(outputTokens, usage.outputTokens);
              return;
            }
            if (method === "item/started") {
              const item = asRecord(params.item);
              const itemId = typeof item?.id === "string" ? item.id : undefined;
              const itemType = typeof item?.type === "string" ? item.type : undefined;
              if (itemId && itemType && itemType !== "agentMessage" && itemType !== "reasoning") {
                toolStarts.set(itemId, Date.now());
                emit({
                  type: "tool_started",
                  attemptId: request.attemptId,
                  callId: itemId,
                  toolName: itemType === "imageGeneration" ? "generate_image" : itemType,
                  timestamp: ts,
                });
              }
              return;
            }
            if (method === "item/completed") {
              const item = asRecord(params.item);
              const itemId = typeof item?.id === "string" ? item.id : undefined;
              const itemType = typeof item?.type === "string" ? item.type : undefined;
              if (itemType === "agentMessage" && typeof item?.text === "string" && !streamedText) {
                streamedText = item.text;
              }
              if (itemType === "imageGeneration" && itemId && activeThreadId && !imageImports.has(itemId)) {
                const startMs = toolStarts.get(itemId) ?? Date.now();
                toolStarts.delete(itemId);
                const importTask = (async (): Promise<GeneratedTurnImage> => {
                  if (item?.status !== "completed" || item?.failure) {
                    throw new Error("Codex built-in image generation failed");
                  }
                  const decoded = await readCodexImage(item, activeThreadId, env);
                  const ext = decoded.mediaType === "image/jpeg" ? "jpg" : decoded.mediaType.slice(6);
                  const hash = createHash("sha256")
                    .update(activeThreadId)
                    .update("\0")
                    .update(itemId)
                    .update("\0")
                    .update(decoded.bytes)
                    .digest("hex")
                    .slice(0, 16);
                  const revisedPrompt =
                    typeof item.revisedPrompt === "string" ? item.revisedPrompt : undefined;
                  emit({
                    type: "tool_finished",
                    attemptId: request.attemptId,
                    callId: itemId,
                    toolName: "generate_image",
                    ok: true,
                    durationMs: Math.max(0, Date.now() - startMs),
                    timestamp: new Date().toISOString(),
                  });
                  return {
                    id: `codex-${hash}`,
                    filename: `codex-${hash}.${ext}`,
                    mediaType: decoded.mediaType,
                    dataBase64: decoded.bytes.toString("base64"),
                    ...(revisedPrompt ? { prompt: revisedPrompt } : {}),
                    source: "codex-inline",
                  };
                })();
                void importTask.catch(() => {});
                imageImports.set(itemId, importTask);
                return;
              }
              if (itemId && itemType && itemType !== "agentMessage" && itemType !== "reasoning") {
                const startMs = toolStarts.get(itemId) ?? Date.now();
                toolStarts.delete(itemId);
                emit({
                  type: "tool_finished",
                  attemptId: request.attemptId,
                  callId: itemId,
                  toolName: itemType,
                  ok: item?.status !== "failed",
                  durationMs: Math.max(0, Date.now() - startMs),
                  timestamp: ts,
                });
              }
              return;
            }
            if (method === "turn/completed") {
              const turn = asRecord(params.turn);
              const status = turn?.status;
              if (status === "completed") {
                settleTurn({ ok: true });
              } else {
                const errMsg =
                  String(asRecord(turn?.error)?.message ?? `Codex turn ended with status=${String(status)}`);
                settleTurn({ ok: false, errorMessage: errMsg });
              }
            }
          },
        },
        this.options.spawnSpec,
      );
      attempt.server = server;

      await server.initialize(20_000);
      if (attempt.aborted) {
        throw new Error("Turn cancelled");
      }

      const readCfg = await server.request<{ config?: Record<string, unknown> }>(
        "config/read",
        { cwd: request.workspaceDir },
        15_000,
      );
      const config: Record<string, unknown> = {
        notify: [],
        "features.image_generation": this.options.imageGenerationEnabled !== false,
      };
      for (const name of Object.keys(asRecord(readCfg?.config?.mcp_servers) ?? {})) {
        config[`mcp_servers.${name}.enabled`] = false;
      }

      if (stagedSkills) {
        await server
          .request("skills/extraRoots/set", { roots: [stagedSkills.root] }, 10_000)
          .catch(() => {});
      }

      const started = await server.request<{
        thread?: { id?: string };
        activePermissionProfile?: { id?: string };
      }>(
        "thread/start",
        {
          cwd: request.workspaceDir,
          ephemeral: true,
          approvalPolicy: "never",
          permissions: ":workspace",
          ...(this.options.modelId ? { model: this.options.modelId } : {}),
          config,
          developerInstructions: request.systemPrompt,
          dynamicTools: [
            {
              type: "function",
              name: "pressmake_get_stage_context",
              description:
                "Read src/config.json, src/assets.manifest.json, and design-constraints.json from the Press Make project.",
              inputSchema: { type: "object", properties: {} },
            },
            {
              type: "function",
              name: "pressmake_update_tuning_config",
              description:
                "Atomically update numeric/boolean values in src/config.json with range & step validation.",
              inputSchema: {
                type: "object",
                properties: {
                  patch: { type: "object", additionalProperties: true },
                },
                required: ["patch"],
              },
            },
          ],
        },
        20_000,
      );
      requireCodexPermissionProfile(started, ":workspace");
      activeThreadId = started.thread?.id ?? null;
      if (!activeThreadId) {
        throw new Error("Codex app-server did not return a thread ID");
      }
      attempt.threadId = activeThreadId;

      const fullPrompt = `${buildHandoffPrefix(this.transcript)}${request.userPrompt}`;
      const inputItems: Array<Record<string, unknown>> = [
        { type: "text", text: fullPrompt, text_elements: [] },
      ];
      const stageImg = parseStageImageDataUrl(request.stageScreenshotDataUrl);
      if (stageImg) {
        inputItems.push({ type: "image", url: stageImg });
      }

      const turnStart = await server.request<{ turn?: { id?: string } }>(
        "turn/start",
        {
          threadId: activeThreadId,
          input: inputItems,
          ...(this.options.reasoningEffort ? { effort: this.options.reasoningEffort } : {}),
        },
        20_000,
      );
      attempt.turnId = turnStart?.turn?.id ?? null;

      const timer = setTimeout(() => {
        settleTurn({ ok: false, errorMessage: `Codex turn timed out after ${TURN_TIMEOUT_MS}ms` });
      }, TURN_TIMEOUT_MS);

      const outcome = await turnDone;
      clearTimeout(timer);

      const generatedImages = imageImports.size
        ? await Promise.all(imageImports.values())
        : [];

      if (attempt.aborted) {
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: streamedText,
          inputTokens,
          outputTokens,
          costUsd: 0,
          provider: "codex-cli",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      if (!outcome.ok) {
        return {
          attemptId: request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText: streamedText,
          inputTokens,
          outputTokens,
          costUsd: 0,
          provider: "codex-cli",
          modelId,
          snapshot: await this.exportSnapshot(),
          errorMessage: outcome.errorMessage ?? "Codex turn failed",
        };
      }

      this.threadId = activeThreadId;
      const now = new Date().toISOString();
      this.transcript = [
        ...this.transcript,
        { role: "user" as const, text: request.userPrompt.slice(0, 800), at: now },
        {
          role: "assistant" as const,
          text: (streamedText.trim() || "Applied requested changes.").slice(0, 800),
          at: now,
        },
      ].slice(-16);

      return {
        attemptId: request.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: streamedText.trim(),
        inputTokens,
        outputTokens,
        costUsd: 0,
        provider: "codex-cli",
        modelId,
        snapshot: await this.exportSnapshot(),
        ...(generatedImages.length ? { generatedImages } : {}),
      };
    } catch (err) {
      const cancelled = attempt.aborted;
      return {
        attemptId: request.attemptId,
        disposition: cancelled ? "cancelled" : "failed",
        settled: false,
        cancelled,
        finalText: "",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: "codex-cli",
        modelId,
        snapshot: await this.exportSnapshot(),
        ...(cancelled ? {} : { errorMessage: err instanceof Error ? err.message : String(err) }),
      };
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      await attempt.server?.stop();
      await stagedSkills?.cleanup();
      if (this.activeAttempt === attempt) {
        this.activeAttempt = null;
      }
      resolveSettled();
    }
  }

  async cancel(attemptId: string): Promise<void> {
    if (this.activeAttempt && this.activeAttempt.attemptId === attemptId) {
      this.activeAttempt.aborted = true;
      if (this.activeAttempt.server && this.activeAttempt.threadId && this.activeAttempt.turnId) {
        await this.activeAttempt.server
          .request(
            "turn/interrupt",
            { threadId: this.activeAttempt.threadId, turnId: this.activeAttempt.turnId },
            3_000,
          )
          .catch(() => {});
      }
      await this.activeAttempt.server?.stop();
    }
  }

  async awaitSettled(attemptId: string): Promise<void> {
    const p = this.settledPromises.get(attemptId);
    if (p) await p;
  }

  async exportSnapshot(): Promise<SessionSnapshot> {
    const payload: CodexStoredPayload = { transcript: this.transcript };
    return ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "codex-cli",
      provider: "codex-cli",
      modelId: this.options.modelId?.trim() || "gpt-6.2-sol",
      restoreCapability: "transcript-only",
      cliSessionId: this.threadId,
      payloadJson: JSON.stringify(payload),
      activeLeafId: this.threadId,
      savedAt: new Date().toISOString(),
    });
  }

  async restore(snapshot: SessionSnapshot): Promise<void> {
    if (this.activeAttempt) {
      throw new Error(`Cannot restore CodexCodingSession while attempt "${this.activeAttempt.attemptId}" is active`);
    }
    const parsed = parseStoredPayload(snapshot);
    this.threadId = parsed.threadId;
    this.transcript = parsed.transcript;
  }
}
