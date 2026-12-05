import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  DirectorSpecSchema,
  ExecutionPlanProposalSchema,
  ExternalCliSnapshotSchema,
  TurnQuestionnaireSchema,
  formatQuestionnaireAnswers,
  resolveEffectiveTurnEffort,
  type ClaudeCodeEffort,
  type ClaudeCodePermissionMode,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type ExecutionPlanProposal,
  type RuntimeEvent,
  type SessionSnapshot,
  type TurnQuestionnaire,
} from "@pressmake/protocol";
import { resolveHealthyTempDir } from "../codex/discovery.js";
import { normalizeDirectorSpecInput, type UnifiedHostToolCallbacks } from "../host-tools.js";
import { downscalePngDataUrlForAi } from "../media-tools.js";
import { StreamingSecretRedactor, redactSecrets } from "../redact.js";
import { extractPortableTranscript } from "../snapshot-transcript.js";
import {
  buildClaudeCodeChildEnv,
  buildClaudeExecSpec,
  resolveClaudeCodeBinary,
} from "./discovery.js";
import { ClaudeHostMcpBridge, createClaudePrivateDir } from "./host-mcp-bridge.js";
import { AgentWaitStateTracker } from "../wait-state-tracker.js";

const MAX_STAGE_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;

interface ClaudeTranscriptEntry {
  role: "user" | "assistant";
  text: string;
  at: string;
}

interface ClaudeStoredPayload {
  transcript: ClaudeTranscriptEntry[];
  revision?: number | null;
}

export interface ClaudeCodeSpawnSpec {
  command: string;
  argsPrefix?: string[];
}

export interface ClaudeCodeCodingSessionOptions {
  binaryPath?: string;
  modelId?: string;
  effort?: ClaudeCodeEffort;
  permissionMode?: ClaudeCodePermissionMode;
  engineId?: string;
  hostToolCallbacks?: UnifiedHostToolCallbacks;
  initialSnapshot?: SessionSnapshot;
  env?: Record<string, string>;
  /** Internal test hook to run a fake NDJSON Claude CLI process. */
  spawnSpec?: ClaudeCodeSpawnSpec;
  idleTimeoutMs?: number;
  maxTurnTimeoutMs?: number;
  /** Optional silence-notice thresholds (defaults: 20s quiet, 150s extended; exposed for tests). */
  waitQuietMs?: number;
  waitExtendedMs?: number;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function truncateSingleLine(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function tailSnippet(raw: string, maxLen = 280): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `…${collapsed.slice(collapsed.length - (maxLen - 1)).trimStart()}`;
}

const PRESSMAKE_MCP_PREFIX = "mcp__pressmake__";

function normalizeClaudeToolName(rawName: string): string {
  return rawName.startsWith(PRESSMAKE_MCP_PREFIX)
    ? rawName.slice(PRESSMAKE_MCP_PREFIX.length)
    : rawName;
}

function extractToolTargetFromInput(input: unknown): string | undefined {
  const rec = asRecord(input);
  if (!rec) return undefined;
  const action = typeof rec.action === "string" && rec.action.trim() ? rec.action.trim() : undefined;
  let detail: string | undefined;
  for (const key of [
    "file_path",
    "path",
    "file",
    "relPath",
    "outputPath",
    "targetPath",
    "inputPath",
    "pattern",
    "glob",
    "command",
    "url",
    "query",
    "prompt",
    "assetId",
    "sceneId",
    "title",
    "description",
  ]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      detail = truncateSingleLine(val, 140);
      break;
    }
  }
  if (action && detail) return truncateSingleLine(`${action} · ${detail}`, 180);
  if (action) return truncateSingleLine(action, 180);
  return detail;
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        const rec = asRecord(item);
        if (rec?.type === "text" && typeof rec.text === "string") return rec.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const rec = asRecord(content);
  if (typeof rec?.text === "string") return rec.text;
  return "";
}

function parseDataUrlBytes(
  rawUrl: string | undefined,
): { bytes: Buffer; ext: string } | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return null;
  const mime = match[1]!.toLowerCase();
  const b64 = match[2]!.replace(/\s+/g, "");
  if (b64.length > Math.ceil(MAX_STAGE_IMAGE_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(b64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_STAGE_IMAGE_BYTES) return null;
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
  return { bytes, ext };
}

function sanitizeFileBaseName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/\.[^.]+$/, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fence ? fence[1]!.trim() : trimmed;
}

/**
 * Extracts structured `<pressmake_questionnaire>` and `<pressmake_plan>` JSON payloads
 * from Claude Code Plan Mode responses.
 */
export function extractClaudePlanAndQuestionnaire(
  text: string,
  meta: {
    userPrompt: string;
    baseSourceRev?: string;
    baseRevision?: number;
  },
): {
  plan?: ExecutionPlanProposal;
  questionnaire?: TurnQuestionnaire;
} {
  let questionnaire: TurnQuestionnaire | undefined;
  let plan: ExecutionPlanProposal | undefined;

  const qMatch = /<pressmake_questionnaire>\s*([\s\S]*?)\s*<\/pressmake_questionnaire>/i.exec(text);
  if (qMatch?.[1]) {
    try {
      const parsed = JSON.parse(stripJsonCodeFence(qMatch[1])) as Record<string, unknown>;
      questionnaire = TurnQuestionnaireSchema.parse({
        questionnaireId: `q-${randomUUID().slice(0, 8)}`,
        ...(typeof parsed.title === "string" && parsed.title.trim()
          ? { title: parsed.title.trim() }
          : {}),
        questions: parsed.questions,
        ...(meta.baseSourceRev ? { baseSourceRev: meta.baseSourceRev } : {}),
        createdAt: new Date().toISOString(),
      });
    } catch {
      // Ignore malformed tag blocks cleanly
    }
  }

  const pMatch = /<pressmake_plan>\s*([\s\S]*?)\s*<\/pressmake_plan>/i.exec(text);
  if (pMatch?.[1]) {
    try {
      const parsed = JSON.parse(stripJsonCodeFence(pMatch[1])) as Record<string, unknown>;
      const parsedDirectorSpec =
        parsed.directorSpec !== undefined
          ? DirectorSpecSchema.safeParse(parsed.directorSpec)
          : null;
      const fallbackDirectorSpec =
        parsed.directorSpec !== undefined && !parsedDirectorSpec?.success
          ? normalizeDirectorSpecInput(parsed.directorSpec)
          : undefined;
      const resolvedDirectorSpec = parsedDirectorSpec?.success
        ? parsedDirectorSpec.data
        : fallbackDirectorSpec;
      plan = ExecutionPlanProposalSchema.parse({
        planId: `plan-${randomUUID().slice(0, 8)}`,
        title: String(parsed.title ?? "实施计划").trim(),
        summary: String(parsed.summary ?? "").trim(),
        steps: parsed.steps,
        ...(resolvedDirectorSpec ? { directorSpec: resolvedDirectorSpec } : {}),
        prompt: meta.userPrompt,
        baseSourceRev: meta.baseSourceRev ?? "uninitialized",
        baseRevision: meta.baseRevision ?? 0,
        createdAt: new Date().toISOString(),
      });
    } catch {
      // Ignore malformed tag blocks cleanly
    }
  }

  return {
    ...(plan ? { plan } : {}),
    ...(questionnaire ? { questionnaire } : {}),
  };
}

function parseStoredClaudeSnapshot(snapshot?: SessionSnapshot): {
  cliSessionId: string | null;
  revision: number | null;
  transcript: ClaudeTranscriptEntry[];
} {
  if (!snapshot) return { cliSessionId: null, revision: null, transcript: [] };
  if (snapshot.adapterKind === "claude-code") {
    try {
      const parsed = JSON.parse(snapshot.payloadJson) as Partial<ClaudeStoredPayload>;
      const transcript = Array.isArray(parsed.transcript)
        ? parsed.transcript
            .filter(
              (item): item is ClaudeTranscriptEntry =>
                Boolean(
                  item &&
                    (item.role === "user" || item.role === "assistant") &&
                    typeof item.text === "string",
                ),
            )
            .slice(-16)
        : [];
      return {
        cliSessionId: snapshot.cliSessionId ?? null,
        revision:
          typeof parsed.revision === "number" && Number.isInteger(parsed.revision)
            ? parsed.revision
            : null,
        transcript,
      };
    } catch {
      return { cliSessionId: snapshot.cliSessionId ?? null, revision: null, transcript: [] };
    }
  }
  if (
    snapshot.adapterKind === "codex-cli" ||
    snapshot.adapterKind === "acp-cli" ||
    snapshot.adapterKind === "opencode"
  ) {
    const transcript = extractPortableTranscript(snapshot, { maxEntries: 12, maxEntryChars: 800 });
    return { cliSessionId: null, revision: null, transcript };
  }
  if (snapshot.adapterKind === "pi-sdk") {
    try {
      const entries = JSON.parse(snapshot.entriesJson) as Array<{
        type?: string;
        id?: string;
        parentId?: string | null;
        message?: { role?: string; content?: unknown };
      }>;
      if (snapshot.activeLeafId === null) {
        return { cliSessionId: null, revision: null, transcript: [] };
      }
      const byId = new Map<string, (typeof entries)[number]>();
      for (const e of entries) {
        if (typeof e.id === "string") byId.set(e.id, e);
      }
      const branch: typeof entries = [];
      let cursor: string | null = snapshot.activeLeafId;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const node = byId.get(cursor);
        if (!node) break;
        branch.push(node);
        cursor = typeof node.parentId === "string" ? node.parentId : null;
      }
      branch.reverse();

      const transcript: ClaudeTranscriptEntry[] = [];
      for (const e of branch) {
        if (e.type !== "message" || !e.message) continue;
        const role = e.message.role;
        if (role !== "user" && role !== "assistant") continue;
        let text = "";
        if (typeof e.message.content === "string") {
          text = e.message.content;
        } else if (Array.isArray(e.message.content)) {
          text = e.message.content
            .map((b) =>
              b && typeof b === "object" && (b as { type?: unknown }).type === "text"
                ? String((b as { text?: unknown }).text ?? "")
                : "",
            )
            .filter(Boolean)
            .join("\n");
        }
        const safeText = redactSecrets(text.trim(), []);
        if (safeText) {
          transcript.push({ role, text: safeText.slice(0, 800), at: snapshot.savedAt });
        }
      }
      return { cliSessionId: null, revision: null, transcript: transcript.slice(-12) };
    } catch {
      return { cliSessionId: null, revision: null, transcript: [] };
    }
  }
  return { cliSessionId: null, revision: null, transcript: [] };
}

function buildHandoffPrefix(transcript: readonly ClaudeTranscriptEntry[]): string {
  if (transcript.length === 0) return "";
  const lines = transcript
    .slice(-8)
    .map((t) => `[${t.role === "user" ? "Creator" : "Assistant"}]: ${t.text.slice(0, 400)}`);
  return `Recent verified project conversation summary (for continuity):\n${lines.join("\n")}\n\nCurrent creator request:\n`;
}

function killChildTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  try {
    if (process.platform !== "win32" && pid) {
      process.kill(-pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

const CLAUDE_PLAN_MODE_INSTRUCTIONS = [
  "[Plan Mode — Strictly Read-Only]",
  "Do NOT modify, create, or delete any files. Inspect the project strictly using Read, Glob, and Grep.",
  "If critical gameplay, art direction, or scope choices are genuinely ambiguous, emit a single <pressmake_questionnaire> JSON block and stop:",
  `<pressmake_questionnaire>{"title":"简短标题","questions":[{"id":"q1","question":"问题","options":["选项A","选项B"],"multiSelect":false}]}</pressmake_questionnaire>`,
  "Otherwise, emit a single structured <pressmake_plan> JSON block summarizing the exact implementation plan:",
  `<pressmake_plan>{"title":"计划标题","summary":"简要总结","steps":[{"id":"s1","title":"步骤标题","detail":"具体修改细节"}]}</pressmake_plan>`,
].join("\n");

const CLAUDE_PLAN_MODE_MCP_INSTRUCTIONS = [
  "[Plan Mode — Strictly Read-Only]",
  "Do NOT modify, create, or delete any files. Inspect the project using Read, Glob, Grep, and read-only Press Make MCP tools (such as pressmake_get_stage_context).",
  "If critical gameplay, art direction, or scope choices are genuinely ambiguous, call the MCP tool pressmake_ask_questionnaire and stop.",
  "Otherwise, call the MCP tool pressmake_submit_plan with a clear, structured step-by-step implementation plan (fallback: <pressmake_plan> JSON block).",
].join("\n");

/**
 * Press Make CodingSession adapter for local Claude Code CLI (`claude -p --output-format stream-json --verbose`).
 */
export class ClaudeCodeCodingSession implements CodingSession {
  readonly adapterKind = "claude-code" as const;

  private cliSessionId: string | null = null;
  private committedRevision: number | null = null;
  private transcript: ClaudeTranscriptEntry[] = [];

  private activeAttempt: {
    attemptId: string;
    aborted: boolean;
    kill: () => Promise<void>;
  } | null = null;
  private readonly settledPromises = new Map<string, Promise<void>>();

  constructor(private readonly options: ClaudeCodeCodingSessionOptions = {}) {
    const restored = parseStoredClaudeSnapshot(options.initialSnapshot);
    this.cliSessionId = restored.cliSessionId;
    this.committedRevision = restored.revision;
    this.transcript = restored.transcript;
  }

  async run(
    request: CodingRunRequest,
    onEvent?: (event: RuntimeEvent) => void,
    callbacksOverride?: UnifiedHostToolCallbacks,
  ): Promise<CodingRunResult> {
    if (this.activeAttempt) {
      throw new Error(
        `ClaudeCodeCodingSession already running attempt "${this.activeAttempt.attemptId}"`,
      );
    }

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const modelId = this.options.modelId?.trim() || "sonnet";
    const mode = request.mode ?? "execute";
    const env = { ...(this.options.env ?? buildClaudeCodeChildEnv()) };
    let childProc: ChildProcess | null = null;
    let killPromise: Promise<void> | null = null;

    const killActiveChild = async (): Promise<void> => {
      if (killPromise) return killPromise;
      const proc = childProc;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      killPromise = (async () => {
        const waitForExit = (ms: number) =>
          new Promise<boolean>((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) {
              resolve(true);
              return;
            }
            const timer = setTimeout(() => {
              proc.off("close", onClose);
              resolve(false);
            }, ms);
            const onClose = () => {
              clearTimeout(timer);
              resolve(true);
            };
            proc.once("close", onClose);
          });

        killChildTree(proc, "SIGTERM");
        const exited = await waitForExit(1_200);
        if (!exited && proc.exitCode === null && proc.signalCode === null) {
          killChildTree(proc, "SIGKILL");
          await waitForExit(1_000);
        }
      })();
      return killPromise;
    };

    const attemptAbort = new AbortController();
    if (request.signal?.aborted) {
      attemptAbort.abort();
    }
    const attempt = {
      attemptId: request.attemptId,
      aborted: Boolean(request.signal?.aborted),
      kill: async () => {
        attempt.aborted = true;
        if (!attemptAbort.signal.aborted) {
          attemptAbort.abort();
        }
        await killActiveChild();
      },
    };
    this.activeAttempt = attempt;
    this.settledPromises.set(request.attemptId, settledPromise);

    const onAbortSignal = () => {
      void attempt.kill();
    };
    if (!attempt.aborted) {
      request.signal?.addEventListener("abort", onAbortSignal, { once: true });
    }

    const effectiveHostToolCallbacks = callbacksOverride ?? this.options.hostToolCallbacks;
    let turnPrivateDir: string | undefined;
    let mcpBridge: ClaudeHostMcpBridge | null = null;
    let planProposedEmitted = false;
    let questionnaireRequestedEmitted = false;
    let touchActivity = () => {};
    const activeHostToolCalls = new Set<string>();
    const bridgeCallCountByTool = new Map<string, number>();
    const redactHostCredential = (text: string) => redactSecrets(text, [mcpBridge?.authToken]);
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
          provider: "claude-code",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      const resolved = this.options.spawnSpec
        ? { path: this.options.spawnSpec.command, realPath: this.options.spawnSpec.command }
        : await resolveClaudeCodeBinary({
            ...(this.options.binaryPath ? { overridePath: this.options.binaryPath } : {}),
            env,
          });
      if (!resolved) {
        throw new Error(
          "本机未找到可用的 Claude Code CLI，请在「AI 设置 → 本机 Claude Code」检查路径或改用其他引擎。",
        );
      }

      // Stage stageScreenshotDataUrl, userAttachments, and repairFeedback screenshots to a private temp dir
      const stagedLines: string[] = [];
      const ensureTurnPrivateDir = async (): Promise<string> => {
        if (turnPrivateDir) return turnPrivateDir;
        const root = request.privateTmpDir ?? await realpath(resolveHealthyTempDir(env));
        attemptAbort.signal.throwIfAborted();
        turnPrivateDir = await createClaudePrivateDir(root, "turn");
        return turnPrivateDir;
      };
      const writeAttachment = (filePath: string, bytes: Buffer) =>
        writeFile(filePath, bytes, { mode: 0o600, flag: "wx", signal: attemptAbort.signal });

      if (request.stageScreenshotDataUrl) {
        const compact = downscalePngDataUrlForAi(request.stageScreenshotDataUrl, 1280);
        const parsed = parseDataUrlBytes(compact);
        if (parsed) {
          const dir = await ensureTurnPrivateDir();
          const filePath = path.join(dir, `stage-screenshot.${parsed.ext}`);
          await writeAttachment(filePath, parsed.bytes);
          stagedLines.push(`- Current rendered stage screenshot: ${filePath}`);
        }
      }

      const attachments = (request.userAttachments ?? []).slice(0, 4);
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i]!;
        const compact = downscalePngDataUrlForAi(att.dataUrl, 1280);
        const parsed = parseDataUrlBytes(compact);
        if (!parsed) continue;
        const dir = await ensureTurnPrivateDir();
        const safeBase = sanitizeFileBaseName(att.name, `image-${i + 1}`);
        const filePath = path.join(dir, `attachment-${i + 1}-${safeBase}.${parsed.ext}`);
        await writeAttachment(filePath, parsed.bytes);
        stagedLines.push(
          `- Creator attached reference image${att.name ? ` (${att.name})` : ""}: ${filePath}`,
        );
      }

      const repairShots = (request.repairFeedback?.screenshotDataUrls ?? []).slice(0, 4);
      for (let i = 0; i < repairShots.length; i++) {
        const compact = downscalePngDataUrlForAi(repairShots[i]!, 1024);
        const parsed = parseDataUrlBytes(compact);
        if (!parsed) continue;
        const dir = await ensureTurnPrivateDir();
        const filePath = path.join(dir, `repair-screenshot-${i + 1}.${parsed.ext}`);
        await writeAttachment(filePath, parsed.bytes);
        stagedLines.push(`- Playtest failure screenshot #${i + 1}: ${filePath}`);
      }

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
          provider: "claude-code",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      const revisionAligned =
        this.committedRevision === null ||
        request.baseRevision === undefined ||
        this.committedRevision === request.baseRevision;
      const resumeSessionId =
        mode !== "text" && this.cliSessionId && revisionAligned ? this.cliSessionId : null;

      if (mode !== "text" && effectiveHostToolCallbacks && request.workspaceDir) {
        const ops = createRestrictedWorkspaceOps(request.workspaceDir);
        mcpBridge = await ClaudeHostMcpBridge.start({
          workspaceDir: request.workspaceDir,
          ops,
          mode,
          ...(this.options.engineId ? { engineId: this.options.engineId } : {}),
          ...(request.baseSourceRev ? { baseSourceRev: request.baseSourceRev } : {}),
          ...(request.baseRevision !== undefined ? { baseRevision: request.baseRevision } : {}),
          ...(request.baselineArtDirection !== undefined
            ? { baselineArtDirection: request.baselineArtDirection }
            : {}),
          userPrompt: request.userPrompt,
          signal: attemptAbort.signal,
          tempDir: await ensureTurnPrivateDir(),
          callbacks: {
            ...effectiveHostToolCallbacks,
            onQuestionnaire: (q) => {
              effectiveHostToolCallbacks.onQuestionnaire?.(q);
              questionnaireRequestedEmitted = true;
              emit({
                type: "questionnaire_requested",
                attemptId: request.attemptId,
                questionnaireId: q.questionnaireId,
                questionCount: q.questions.length,
                timestamp: new Date().toISOString(),
              });
            },
            onPlanProposed: (p) => {
              effectiveHostToolCallbacks.onPlanProposed?.(p);
              planProposedEmitted = true;
              emit({
                type: "plan_proposed",
                attemptId: request.attemptId,
                planId: p.planId,
                title: p.title,
                baseSourceRev: p.baseSourceRev,
                timestamp: new Date().toISOString(),
              });
            },
          },
          onToolStarted: ({ callId, toolName, args }) => {
            activeHostToolCalls.add(callId);
            touchActivity();
            bridgeCallCountByTool.set(toolName, (bridgeCallCountByTool.get(toolName) ?? 0) + 1);
            const target = extractToolTargetFromInput(args);
            emit({
              type: "tool_started",
              attemptId: request.attemptId,
              callId,
              toolName,
              ...(target ? { target: redactHostCredential(target) } : {}),
              timestamp: new Date().toISOString(),
            });
          },
          onToolFinished: ({ callId, toolName, ok, durationMs, text }) => {
            activeHostToolCalls.delete(callId);
            touchActivity();
            const summary = text ? truncateSingleLine(text, 200) : undefined;
            emit({
              type: "tool_finished",
              attemptId: request.attemptId,
              callId,
              toolName,
              ok,
              durationMs,
              ...(summary ? { summary } : {}),
              ...(!ok ? { errorMessage: summary || `Host tool ${toolName} failed` } : {}),
              timestamp: new Date().toISOString(),
            });
          },
        });
      }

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
          provider: "claude-code",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      const effectiveSystemPrompt = [
        request.systemPrompt.trim(),
        mode === "plan"
          ? (mcpBridge ? CLAUDE_PLAN_MODE_MCP_INSTRUCTIONS : CLAUDE_PLAN_MODE_INSTRUCTIONS)
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const cliArgs: string[] = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
      ];
      if (this.options.modelId?.trim()) {
        cliArgs.push("--model", this.options.modelId.trim());
      }
      const effectiveEffort = resolveEffectiveTurnEffort(this.options.effort, {
        mode,
        ...(request.effortMode ? { effortMode: request.effortMode } : {}),
        isInitialCreate:
          request.command.kind === "create" ||
          (request.baseRevision ?? request.command.expectedRevision) === 0,
        fallback: "",
      });
      if (effectiveEffort) {
        cliArgs.push("--effort", effectiveEffort);
      }
      if (effectiveSystemPrompt) {
        cliArgs.push("--append-system-prompt", effectiveSystemPrompt);
      }
      if (resumeSessionId) {
        cliArgs.push("--resume", resumeSessionId);
      }
      if (mode === "text") {
        cliArgs.push("--permission-mode", "plan", "--tools", "");
      } else if (mode === "plan") {
        cliArgs.push("--permission-mode", "plan", "--tools", "Read,Glob,Grep");
      } else {
        const permMode: ClaudeCodePermissionMode = this.options.permissionMode ?? "acceptEdits";
        cliArgs.push("--permission-mode", permMode);
      }
      if (mcpBridge) {
        cliArgs.push(
          "--mcp-config",
          mcpBridge.configPath,
          "--strict-mcp-config",
          "--allowedTools",
          "mcp__pressmake__*",
        );
        // Ensure ambient HTTP proxies never intercept Claude's loopback MCP connection.
        const bypassHosts = new Set(
          [env.NO_PROXY, env.no_proxy].flatMap(value => (value ?? "").split(/[,;]/))
            .map(entry => entry.trim()).filter(Boolean),
        );
        for (const host of ["127.0.0.1", "localhost", "::1"]) bypassHosts.add(host);
        // Claude's HTTP client consumes a comma-separated list.
        const noProxy = [...bypassHosts].join(",");
        env.NO_PROXY = noProxy;
        env.no_proxy = noProxy;
      }

      const answersBlock = formatQuestionnaireAnswers(
        request.questionnaireAnswers,
        request.questionnaireQuestions,
      );
      const visualContextBlock = stagedLines.length
        ? `[Attached Visual Context]\nThe following local image files have been staged for your inspection (you may inspect them with the Read tool):\n${stagedLines.join("\n")}`
        : "";
      const fullPrompt = [
        `${resumeSessionId ? "" : buildHandoffPrefix(this.transcript)}${request.userPrompt}`,
        answersBlock,
        visualContextBlock,
      ]
        .filter(Boolean)
        .join("\n\n");

      const spawnTarget = this.options.spawnSpec
        ? {
            command: this.options.spawnSpec.command,
            args: [...(this.options.spawnSpec.argsPrefix ?? []), ...cliArgs],
          }
        : buildClaudeExecSpec(
            process.platform === "darwin" ? resolved.realPath : resolved.path,
            cliArgs,
          );

      const child = spawn(spawnTarget.command, spawnTarget.args, {
        cwd: request.workspaceDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      childProc = child;

      if (attempt.aborted) {
        await killActiveChild();
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "claude-code",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      // Send prompt cleanly via stdin so arbitrary multiline / flag-like text is safe
      child.stdin?.on("error", () => {
        // ignore EPIPE if process exits early
      });
      child.stdin?.end(fullPrompt, "utf8");

      let streamedText = "";
      let resultText = "";
      let currentMsgStreamedText = false;
      let currentMsgStreamedThinking = false;
      let thinkingChars = 0;
      let thinkingBuffer = "";
      let lastThinkingEmitAt = 0;
      let capturedSessionId: string | null = resumeSessionId;
      let inputTokens = 0;
      let cachedInputTokens = 0;
      let outputTokens = 0;
      let assistantFallbackInputTokens = 0;
      let assistantFallbackCachedTokens = 0;
      let assistantFallbackOutputTokens = 0;
      let sawResultUsage = false;
      let costUsd = 0;
      let resultIsError = false;
      let resultErrorMessage: string | undefined;
      let stderrTail = "";
      let timeoutError: string | undefined;

      const deltaRedactor = mcpBridge ? new StreamingSecretRedactor([mcpBridge.authToken]) : undefined;
      const thinkingRedactor = mcpBridge ? new StreamingSecretRedactor([mcpBridge.authToken]) : undefined;
      const stderrRedactor = mcpBridge ? new StreamingSecretRedactor([mcpBridge.authToken]) : undefined;

      const emitAssistantText = (text: string, timestamp: string) => {
        if (!text) return;
        streamedText += text;
        emit({ type: "assistant_delta", attemptId: request.attemptId, text, timestamp });
      };

      const activeTools = new Map<string, { name: string; startedAt: number }>();
      const pendingMcpNdjsonCalls = new Map<
        string,
        { toolName: string; target?: string; startedAt: number }
      >();

      const recordToolUseStart = (
        callId: string,
        rawToolName: string,
        input: unknown,
        ts: string,
      ) => {
        const normalizedName = normalizeClaudeToolName(rawToolName);
        const target = extractToolTargetFromInput(input);
        if (mcpBridge && rawToolName.startsWith(PRESSMAKE_MCP_PREFIX)) {
          if (!pendingMcpNdjsonCalls.has(callId)) {
            pendingMcpNdjsonCalls.set(callId, {
              toolName: normalizedName,
              ...(target ? { target } : {}),
              startedAt: Date.now(),
            });
          }
          return;
        }
        if (!activeTools.has(callId)) {
          activeTools.set(callId, { name: normalizedName, startedAt: Date.now() });
          emit({
            type: "tool_started",
            attemptId: request.attemptId,
            callId,
            toolName: normalizedName,
            ...(target ? { target } : {}),
            timestamp: ts,
          });
        }
      };

      const emitThinking = (ts: string, force = false) => {
        const now = Date.now();
        if (!force && lastThinkingEmitAt > 0 && now - lastThinkingEmitAt < 1_500) {
          return;
        }
        lastThinkingEmitAt = now;
        const snippet = tailSnippet(thinkingBuffer, 280);
        emit({
          type: "thinking_pulse",
          attemptId: request.attemptId,
          thinkingChars,
          ...(snippet ? { thinkingSnippet: snippet } : {}),
          timestamp: ts,
        });
      };

      const processNdjsonLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line || !line.startsWith("{")) return;
        let parsed: Record<string, unknown>;
        try {
          const obj = JSON.parse(line, (_key, value: unknown) =>
            typeof value === "string" && mcpBridge ? mcpBridge.redactToken(value) : value,
          ) as unknown;
          const rec = asRecord(obj);
          if (!rec) return;
          parsed = rec;
        } catch {
          return;
        }

        const ts = new Date().toISOString();
        const type = typeof parsed.type === "string" ? parsed.type : "";
        if (typeof parsed.session_id === "string" && parsed.session_id.trim()) {
          capturedSessionId = parsed.session_id.trim();
        }

        if (type === "stream_event") {
          const inner = asRecord(parsed.event);
          const innerType = typeof inner?.type === "string" ? inner.type : "";
          if (innerType === "message_start") {
            currentMsgStreamedText = false;
            currentMsgStreamedThinking = false;
          } else if (innerType === "content_block_start") {
            const blk = asRecord(inner?.content_block);
            if (blk?.type === "tool_use" && typeof blk.id === "string" && typeof blk.name === "string") {
              recordToolUseStart(blk.id, blk.name, blk.input, ts);
            }
          } else if (innerType === "content_block_delta") {
            const delta = asRecord(inner?.delta);
            const deltaType = typeof delta?.type === "string" ? delta.type : "";
            if (deltaType === "text_delta" && typeof delta?.text === "string" && delta.text) {
              currentMsgStreamedText = true;
              emitAssistantText(deltaRedactor?.push(delta.text) ?? delta.text, ts);
            } else if (
              deltaType === "thinking_delta" &&
              typeof delta?.thinking === "string" &&
              delta.thinking
            ) {
              currentMsgStreamedThinking = true;
              thinkingChars += delta.thinking.length;
              const safeThinking = thinkingRedactor?.push(delta.thinking) ?? delta.thinking;
              thinkingBuffer = `${thinkingBuffer}${safeThinking}`.slice(-1024);
              emitThinking(ts);
            }
          }
          return;
        }

        if (type === "assistant") {
          const msg = asRecord(parsed.message);
          const usage = asRecord(msg?.usage);
          if (usage) {
            if (typeof usage.input_tokens === "number") {
              assistantFallbackInputTokens += usage.input_tokens;
            }
            if (typeof usage.cache_creation_input_tokens === "number") {
              assistantFallbackInputTokens += usage.cache_creation_input_tokens;
            }
            if (typeof usage.cache_read_input_tokens === "number") {
              assistantFallbackCachedTokens += usage.cache_read_input_tokens;
            }
            if (typeof usage.output_tokens === "number") {
              assistantFallbackOutputTokens += usage.output_tokens;
            }
          }
          const content = Array.isArray(msg?.content) ? msg.content : [];
          for (const rawBlock of content) {
            const blk = asRecord(rawBlock);
            if (!blk) continue;
            if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking) {
              if (!currentMsgStreamedThinking) {
                thinkingChars += blk.thinking.length;
                thinkingBuffer = `${thinkingBuffer}${blk.thinking}`.slice(-1024);
                emitThinking(ts, true);
              }
            } else if (blk.type === "text" && typeof blk.text === "string" && blk.text) {
              if (!currentMsgStreamedText) {
                emitAssistantText(deltaRedactor?.push(blk.text) ?? blk.text, ts);
              }
            } else if (
              blk.type === "tool_use" &&
              typeof blk.id === "string" &&
              typeof blk.name === "string"
            ) {
              recordToolUseStart(blk.id, blk.name, blk.input, ts);
            }
          }
          currentMsgStreamedText = false;
          currentMsgStreamedThinking = false;
          return;
        }

        if (type === "user") {
          const msg = asRecord(parsed.message);
          const content = Array.isArray(msg?.content) ? msg.content : [];
          for (const rawBlock of content) {
            const blk = asRecord(rawBlock);
            if (!blk || blk.type !== "tool_result") continue;
            const callId =
              typeof blk.tool_use_id === "string" && blk.tool_use_id
                ? blk.tool_use_id
                : `tool-${Date.now()}`;
            const pendingMcp = pendingMcpNdjsonCalls.get(callId);
            if (pendingMcp) {
              pendingMcpNdjsonCalls.delete(callId);
              const seenByBridge = bridgeCallCountByTool.get(pendingMcp.toolName) ?? 0;
              if (seenByBridge > 0) {
                bridgeCallCountByTool.set(pendingMcp.toolName, seenByBridge - 1);
                continue;
              }
              const isError = blk.is_error === true;
              const textOut = extractToolResultText(blk.content);
              const summary = textOut ? truncateSingleLine(textOut, 200) : undefined;
              emit({
                type: "tool_started",
                attemptId: request.attemptId,
                callId,
                toolName: pendingMcp.toolName,
                ...(pendingMcp.target ? { target: pendingMcp.target } : {}),
                timestamp: ts,
              });
              emit({
                type: "tool_finished",
                attemptId: request.attemptId,
                callId,
                toolName: pendingMcp.toolName,
                ok: !isError,
                durationMs: Math.max(0, Date.now() - pendingMcp.startedAt),
                ...(summary ? { summary } : {}),
                ...(isError ? { errorMessage: summary || "Claude Code tool failed" } : {}),
                timestamp: ts,
              });
              continue;
            }
            const tracked = activeTools.get(callId);
            activeTools.delete(callId);
            const isError = blk.is_error === true;
            const textOut = extractToolResultText(blk.content);
            const summary = textOut ? truncateSingleLine(textOut, 200) : undefined;
            emit({
              type: "tool_finished",
              attemptId: request.attemptId,
              callId,
              toolName: tracked?.name ?? "tool",
              ok: !isError,
              durationMs: tracked ? Math.max(0, Date.now() - tracked.startedAt) : 0,
              ...(summary ? { summary } : {}),
              ...(isError ? { errorMessage: summary || "Claude Code tool failed" } : {}),
              timestamp: ts,
            });
          }
          return;
        }

        if (type === "result") {
          if (typeof parsed.result === "string") {
            resultText = parsed.result;
          }
          if (parsed.is_error === true || parsed.subtype === "error_during_execution") {
            resultIsError = true;
            const errorsArr = Array.isArray(parsed.errors)
              ? parsed.errors.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
              : [];
            resultErrorMessage =
              errorsArr.join("; ") ||
              (typeof parsed.result === "string" && parsed.result.trim() ? parsed.result.trim() : undefined) ||
              `Claude Code ended with subtype=${String(parsed.subtype ?? "error")}`;
          }
          const rawCost =
            typeof parsed.total_cost_usd === "number"
              ? parsed.total_cost_usd
              : typeof parsed.cost_usd === "number"
                ? parsed.cost_usd
                : 0;
          if (Number.isFinite(rawCost) && rawCost >= 0) {
            costUsd = rawCost;
          }
          const usage = asRecord(parsed.usage);
          if (usage) {
            sawResultUsage = true;
            const baseIn = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
            const cacheCreate =
              typeof usage.cache_creation_input_tokens === "number"
                ? usage.cache_creation_input_tokens
                : 0;
            const cacheRead =
              typeof usage.cache_read_input_tokens === "number"
                ? usage.cache_read_input_tokens
                : 0;
            const outTok = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
            inputTokens = Math.max(0, baseIn + cacheCreate);
            cachedInputTokens = Math.max(0, cacheRead);
            outputTokens = Math.max(0, outTok);
          }
        }
      };

      const idleMs =
        typeof this.options.idleTimeoutMs === "number" &&
        Number.isFinite(this.options.idleTimeoutMs) &&
        this.options.idleTimeoutMs > 0
          ? this.options.idleTimeoutMs
          : undefined;
      const maxMs =
        typeof this.options.maxTurnTimeoutMs === "number" &&
        Number.isFinite(this.options.maxTurnTimeoutMs) &&
        this.options.maxTurnTimeoutMs > 0
          ? this.options.maxTurnTimeoutMs
          : undefined;
      const waitTracker = new AgentWaitStateTracker({
        attemptId: request.attemptId,
        emit,
        ...(this.options.waitQuietMs !== undefined ? { quietMs: this.options.waitQuietMs } : {}),
        ...(this.options.waitExtendedMs !== undefined ? { extendedMs: this.options.waitExtendedMs } : {}),
      });

      const exitResult = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        spawnError?: Error;
      }>((resolve) => {
        let settled = false;
        let lineBuf = "";
        let exitDrainTimer: NodeJS.Timeout | null = null;
        let stdoutEofTimer: NodeJS.Timeout | null = null;

        const finish = (res: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
          if (settled) return;
          settled = true;
          touchActivity = () => {};
          activeHostToolCalls.clear();
          waitTracker.dispose();
          attemptAbort.signal.removeEventListener("abort", onCancelled);
          attemptAbort.abort();
          if (maxTimer) clearTimeout(maxTimer);
          if (idleTimer) clearTimeout(idleTimer);
          if (exitDrainTimer) clearTimeout(exitDrainTimer);
          if (stdoutEofTimer) clearTimeout(stdoutEofTimer);
          if (lineBuf.trim()) {
            processNdjsonLine(lineBuf);
            lineBuf = "";
          }
          emitAssistantText(deltaRedactor?.flush() ?? "", new Date().toISOString());
          stderrTail = `${stderrTail}${stderrRedactor?.flush() ?? ""}`.slice(-MAX_STDERR_BYTES);
          resolve(res);
        };

        const killAndFinish = () => {
          void killActiveChild().then(() => finish({ code: child.exitCode, signal: child.signalCode }));
        };
        const onCancelled = () => {
          if (attempt.aborted) killAndFinish();
        };
        attemptAbort.signal.addEventListener("abort", onCancelled, { once: true });
        const timeOut = (message: string) => {
          timeoutError ??= message;
          attemptAbort.abort(new Error(timeoutError));
          killAndFinish();
        };

        let idleTimer: NodeJS.Timeout | null = null;
        const resetIdle = () => {
          if (settled) return;
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
          waitTracker.noteProgress(activeHostToolCalls.size > 0 ? "tool" : "provider");
          if (idleMs === undefined || activeHostToolCalls.size > 0) return;
          idleTimer = setTimeout(() => {
            timeOut(`Claude Code CLI timed out with no activity for ${Math.round(idleMs / 1000)}s`);
          }, idleMs);
          idleTimer.unref?.();
        };
        touchActivity = resetIdle;

        const maxTimer =
          maxMs !== undefined
            ? setTimeout(() => {
                timeOut(`Claude Code CLI exceeded maximum turn duration (${Math.round(maxMs / 1000)}s)`);
              }, maxMs)
            : null;
        maxTimer?.unref?.();
        waitTracker.start(activeHostToolCalls.size > 0 ? "tool" : "provider");
        resetIdle();

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          if (settled) return;
          resetIdle();
          lineBuf += chunk;
          let idx = lineBuf.indexOf("\n");
          while (idx !== -1) {
            const line = lineBuf.slice(0, idx);
            lineBuf = lineBuf.slice(idx + 1);
            processNdjsonLine(line);
            idx = lineBuf.indexOf("\n");
          }
        });
        child.stdout?.once("end", () => {
          if (settled) return;
          stdoutEofTimer = setTimeout(() => {
            stdoutEofTimer = null;
            if (!settled && child.exitCode !== null) {
              finish({ code: child.exitCode, signal: child.signalCode });
            }
          }, 150);
          stdoutEofTimer.unref?.();
        });
        child.stdout?.once("error", (err) => {
          if (settled) return;
          finish({ code: child.exitCode, signal: child.signalCode, spawnError: err });
        });

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          if (settled) return;
          stderrTail = `${stderrTail}${stderrRedactor?.push(chunk) ?? chunk}`.slice(-MAX_STDERR_BYTES);
        });

        child.once("error", (err) => {
          finish({ code: null, signal: null, spawnError: err });
        });
        child.once("exit", (code, sig) => {
          attemptAbort.abort();
          if (settled) return;
          // Descendant processes may keep stdout/stderr open and delay `close`; drain briefly then settle once.
          exitDrainTimer = setTimeout(() => {
            exitDrainTimer = null;
            finish({ code, signal: sig });
          }, 250);
          exitDrainTimer.unref?.();
        });
        child.once("close", (code, sig) => {
          finish({ code, signal: sig });
        });
      });

      if (!sawResultUsage) {
        inputTokens = assistantFallbackInputTokens;
        cachedInputTokens = assistantFallbackCachedTokens;
        outputTokens = assistantFallbackOutputTokens;
      }

      if (attempt.aborted) {
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: redactHostCredential(streamedText || resultText),
          inputTokens,
          ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
          outputTokens,
          costUsd,
          provider: "claude-code",
          modelId,
          snapshot: await this.exportSnapshot(),
        };
      }

      if (exitResult.spawnError) {
        throw exitResult.spawnError;
      }

      const finalText = redactHostCredential(streamedText.trim() || resultText.trim());
      if (timeoutError || resultIsError || exitResult.code !== 0) {
        const errMsg =
          timeoutError ||
          resultErrorMessage ||
          stderrTail.trim() ||
          `Claude Code CLI exited with code ${String(exitResult.code)}${exitResult.signal ? ` (${exitResult.signal})` : ""}`;
        return {
          attemptId: request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText,
          inputTokens,
          ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
          outputTokens,
          costUsd,
          provider: "claude-code",
          modelId,
          snapshot: await this.exportSnapshot(),
          errorMessage: redactHostCredential(errMsg),
        };
      }

      // Extract Plan Mode structured payloads: prefer MCP tool captures over XML regex fallback
      let proposedPlan: ExecutionPlanProposal | undefined =
        mode === "plan" ? mcpBridge?.plan : undefined;
      let requestedQuestionnaire: TurnQuestionnaire | undefined =
        mode === "plan" ? mcpBridge?.questionnaire : undefined;
      if (mode === "plan" && !proposedPlan && !requestedQuestionnaire && finalText) {
        const extracted = extractClaudePlanAndQuestionnaire(finalText, {
          userPrompt: request.userPrompt,
          ...(request.baseSourceRev ? { baseSourceRev: request.baseSourceRev } : {}),
          ...(request.baseRevision !== undefined ? { baseRevision: request.baseRevision } : {}),
        });
        requestedQuestionnaire = extracted.questionnaire;
        proposedPlan = extracted.plan;
        if (requestedQuestionnaire && !questionnaireRequestedEmitted) {
          effectiveHostToolCallbacks?.onQuestionnaire?.(requestedQuestionnaire);
          emit({
            type: "questionnaire_requested",
            attemptId: request.attemptId,
            questionnaireId: requestedQuestionnaire.questionnaireId,
            questionCount: requestedQuestionnaire.questions.length,
            timestamp: new Date().toISOString(),
          });
        }
        if (proposedPlan && !planProposedEmitted) {
          effectiveHostToolCallbacks?.onPlanProposed?.(proposedPlan);
          emit({
            type: "plan_proposed",
            attemptId: request.attemptId,
            planId: proposedPlan.planId,
            title: proposedPlan.title,
            baseSourceRev: proposedPlan.baseSourceRev,
            timestamp: new Date().toISOString(),
          });
        }
      }

      // Update persisted session continuity ONLY in execute mode so Plan Mode never mutates history
      if (mode === "execute") {
        if (capturedSessionId) {
          this.cliSessionId = capturedSessionId;
        }
        this.committedRevision = request.nextRevision ?? this.committedRevision;
        const now = new Date().toISOString();
        this.transcript = [
          ...this.transcript,
          { role: "user" as const, text: request.userPrompt.slice(0, 800), at: now },
          {
            role: "assistant" as const,
            text: (finalText || "Applied requested changes.").slice(0, 800),
            at: now,
          },
        ].slice(-16);
      }

      return {
        attemptId: request.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText,
        inputTokens,
        ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
        outputTokens,
        costUsd,
        provider: "claude-code",
        modelId,
        snapshot: await this.exportSnapshot(),
        ...(proposedPlan ? { plan: proposedPlan } : {}),
        ...(requestedQuestionnaire ? { questionnaire: requestedQuestionnaire } : {}),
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
        provider: "claude-code",
        modelId,
        snapshot: await this.exportSnapshot(),
        ...(cancelled ? {} : { errorMessage: redactHostCredential(err instanceof Error ? err.message : String(err)) }),
      };
    } finally {
      request.signal?.removeEventListener("abort", onAbortSignal);
      attemptAbort.abort();
      // Await pending host writes even when the child has already exited.
      await Promise.all([killActiveChild(), mcpBridge?.close()]);
      if (turnPrivateDir) {
        await rm(turnPrivateDir, { recursive: true, force: true }).catch(() => {});
      }
      if (this.activeAttempt === attempt) {
        this.activeAttempt = null;
      }
      this.settledPromises.delete(request.attemptId);
      resolveSettled();
    }
  }

  async cancel(attemptId: string): Promise<void> {
    const attempt = this.activeAttempt;
    if (attempt?.attemptId === attemptId) {
      await attempt.kill();
    }
  }

  async awaitSettled(attemptId: string): Promise<void> {
    const p = this.settledPromises.get(attemptId);
    if (p) await p;
  }

  async exportSnapshot(): Promise<SessionSnapshot> {
    const payload: ClaudeStoredPayload = {
      transcript: this.transcript,
      ...(this.committedRevision !== null ? { revision: this.committedRevision } : {}),
    };
    return ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "claude-code",
      provider: "claude-code",
      modelId: this.options.modelId?.trim() || "sonnet",
      restoreCapability: this.cliSessionId ? "full" : "transcript-only",
      cliSessionId: this.cliSessionId,
      payloadJson: JSON.stringify(payload),
      activeLeafId: this.cliSessionId,
      savedAt: new Date().toISOString(),
    });
  }

  async restore(snapshot: SessionSnapshot): Promise<void> {
    if (this.activeAttempt) {
      throw new Error(
        `Cannot restore ClaudeCodeCodingSession while attempt "${this.activeAttempt.attemptId}" is active`,
      );
    }
    const parsed = parseStoredClaudeSnapshot(snapshot);
    this.cliSessionId = parsed.cliSessionId;
    this.committedRevision = parsed.revision;
    this.transcript = parsed.transcript;
  }
}
