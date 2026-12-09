import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertNoSymlinkPath,
  createRestrictedWorkspaceOps,
  sanitizeLocalPathsForStorage,
} from "@pressmake/core";
import {
  DirectorSpecSchema,
  ExecutionPlanProposalSchema,
  ExternalCliSnapshotSchema,
  TurnQuestionnaireSchema,
  formatQuestionnaireAnswers,
  resolveEffectiveTurnEffort,
  type AcpPermissionMode,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type ExecutionPlanProposal,
  type RuntimeEvent,
  type SessionSnapshot,
  type TurnQuestionnaire,
} from "@pressmake/protocol";
import { resolveHealthyTempDir } from "../codex/discovery.js";
import { formatStagedSkillsReadHint, stageCodingSkills } from "../coding-skills.js";
import { normalizeDirectorSpecInput, type UnifiedHostToolCallbacks } from "../host-tools.js";
import {
  HostMcpBridge,
  PRESSMAKE_MCP_SERVER_NAME,
  createHostPrivateDir,
} from "../mcp/host-mcp-bridge.js";
import { downscalePngDataUrlForAi } from "../media-tools.js";
import { StreamingSecretRedactor, redactSecrets } from "../redact.js";
import {
  extractPortableTranscript,
  formatTranscriptHandoffPrefix,
  type PortableTranscriptEntry,
} from "../snapshot-transcript.js";
import type { HostToolSurface } from "../unified-tools.js";
import {
  extractAcpCapabilities,
  findAcpPlanningMode,
  parseAcpChoices,
  resolveAcpExecuteMode,
} from "./capabilities.js";
import {
  buildAcpChildEnv,
  resolveAcpBinary,
  resolveAcpExecSpec,
} from "./discovery.js";
import { AcpJsonRpcClient, getAcpRpcErrorCode } from "./json-rpc.js";
import { getAcpAgentProfile, ANTIGRAVITY_ACP_PROFILE } from "./profiles/index.js";
import { AcpToolCorrelator, matchBridgedMcpTool } from "./tool-correlator.js";
import type { AcpAgentProfile, AcpChoices, AcpSpawnSpec } from "./types.js";
import { AgentWaitStateTracker, type AgentWaitPhase } from "../wait-state-tracker.js";

const CANCEL_GRACE_MS = 2_500;
const CLOSE_GRACE_MS = 1_000;
const MAX_STAGE_IMAGE_BYTES = 12 * 1024 * 1024;
const ACP_AUTH_REQUIRED_CODE = -32000;

/**
 * Resolves an optional caller-supplied ACP inactivity timeout (for CI / evals / tests).
 * Interactive desktop runs omit `idleTimeoutMs` so long tool-argument generation is never
 * auto-killed while the CLI process and protocol transport remain alive.
 */
export function resolveAcpIdleTimeoutMs(explicitMs: number | undefined): number | undefined {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
    return explicitMs;
  }
  return undefined;
}

interface AcpStoredPayload {
  agentId: string;
  transcript: PortableTranscriptEntry[];
  revision?: number | null;
  summary?: string;
}

export interface AcpCodingSessionOptions {
  /** Built-in ACP agent ID (default `"antigravity"`) or explicit profile instance. */
  agentId?: string;
  profile?: AcpAgentProfile;
  binaryPath?: string;
  modelId?: string;
  effort?: string;
  permissionMode?: AcpPermissionMode;
  sandbox?: boolean;
  engineId?: string;
  toolSurface?: HostToolSurface;
  hostToolCallbacks?: UnifiedHostToolCallbacks;
  initialSnapshot?: SessionSnapshot;
  /**
   * Optional persistent Press Make-owned runtime base directory (e.g. `userData/acp-runtime`)
   * used to store isolated per-project ACP state so verified cross-cwd `session/fork` can inherit
   * committed sessions without touching `~/.gemini`. If omitted, execute runs use ephemeral dirs.
   */
  runtimeStateDir?: string;
  projectId?: string;
  env?: Record<string, string>;
  /** Internal test hook to run a fake ACP stdio process. */
  spawnSpec?: AcpSpawnSpec;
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

const ACP_CATASTROPHIC_COMMAND_RE =
  /(?:^|[;&|(\s])(?:sudo|su|doas|launchctl|systemctl|shutdown|reboot|halt|mkfs(?:\.\w+)?|fdisk|diskutil|dd|osascript)\b|(?:^|[;&|(\s])security\s+(?:find|dump|unlock|export)\b|(?:^|[;&|(\s])rm\s+[^\n]*(?:-[a-zA-Z]*[rf][a-zA-Z]*|--force|--recursive)\s+(?:\/(?:\s|$|[;&|])|~|\$HOME|\.\.\/)|~\/\.(?:ssh|aws|gnupg|gemini|claude|codex)\b|\/etc\/(?:passwd|shadow)\b/i;

const ACP_NETWORK_COMMAND_RE =
  /(?:^|[;&|(\s])(?:curl|wget|ssh|scp|sftp|rsync|nc|ncat|netcat|telnet|ftp)\b/i;

export function extractAcpExecuteCommand(toolCall: Record<string, unknown> | undefined): string {
  if (!toolCall) return "";
  const input = asRecord(toolCall.rawInput);
  for (const key of ["CommandLine", "commandLine", "command", "cmd"]) {
    const val = input?.[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return typeof toolCall.title === "string" ? toolCall.title.trim() : "";
}

export function isAcpExecuteCommandAllowed(
  command: string,
  permissionMode: AcpPermissionMode,
): boolean {
  if (permissionMode === "default") return false;
  const trimmed = command.trim();
  if (!trimmed) return permissionMode === "auto";
  if (ACP_CATASTROPHIC_COMMAND_RE.test(trimmed)) return false;
  if (permissionMode === "accept-edits" && ACP_NETWORK_COMMAND_RE.test(trimmed)) {
    return false;
  }
  return true;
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

function extractToolTargetFromArgs(args: unknown): string | undefined {
  const rec = asRecord(args);
  if (!rec) return undefined;
  const action = typeof rec.action === "string" && rec.action.trim() ? rec.action.trim() : undefined;
  let detail: string | undefined;
  for (const key of [
    "file_path",
    "path",
    "outputPath",
    "targetPath",
    "inputPath",
    "assetId",
    "sceneId",
    "title",
    "query",
    "prompt",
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

function parseImageDataUrl(
  rawUrl: string | undefined,
): { mimeType: string; base64: string; bytes: Buffer; ext: string } | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawUrl.trim());
  if (!match) return null;
  const mimeType = match[1]!.toLowerCase();
  const base64 = match[2]!.replace(/\s+/g, "");
  if (!base64 || base64.length > Math.ceil(MAX_STAGE_IMAGE_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_STAGE_IMAGE_BYTES) return null;
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
  return { mimeType, base64, bytes, ext };
}

function sanitizeSlug(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fence ? fence[1]!.trim() : trimmed;
}

/**
 * Extracts validated `<pressmake_questionnaire>` and `<pressmake_plan>` fallback blocks
 * from Plan Mode text, preserving `directorSpec` when present.
 */
export function extractAcpPlanAndQuestionnaire(
  text: string,
  meta: {
    userPrompt: string;
    baseSourceRev?: string;
    baseRevision?: number;
    agentId?: string;
    attemptId?: string;
  },
): {
  plan?: ExecutionPlanProposal;
  questionnaire?: TurnQuestionnaire;
  warnings?: string[];
} {
  let questionnaire: TurnQuestionnaire | undefined;
  let plan: ExecutionPlanProposal | undefined;
  const warnings: string[] = [];
  const warnMalformedBlock = (block: "questionnaire" | "plan", error: unknown) => {
    // JSON and schema exceptions can quote the assistant's raw payload.
    const reason = error instanceof SyntaxError ? "invalid_json" : "invalid_payload";
    warnings.push(`Malformed <pressmake_${block}> fallback block ignored (${reason})`);
    console.warn("[acp-session] Plan Mode fallback block parse warning", {
      block,
      reason,
      ...(meta.agentId ? { agentId: meta.agentId } : {}),
      ...(meta.attemptId ? { attemptId: meta.attemptId } : {}),
    });
  };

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
    } catch (err) {
      warnMalformedBlock("questionnaire", err);
    }
  }

  const pMatch = /<pressmake_plan>\s*([\s\S]*?)\s*<\/pressmake_plan>/i.exec(text);
  if (pMatch?.[1]) {
    try {
      const parsed = JSON.parse(stripJsonCodeFence(pMatch[1])) as Record<string, unknown>;
      const parsedDirector =
        parsed.directorSpec !== undefined
          ? DirectorSpecSchema.safeParse(parsed.directorSpec)
          : undefined;
      const fallbackDirector =
        parsed.directorSpec !== undefined && !parsedDirector?.success
          ? normalizeDirectorSpecInput(parsed.directorSpec)
          : undefined;
      const resolvedDirector = parsedDirector?.success ? parsedDirector.data : fallbackDirector;
      plan = ExecutionPlanProposalSchema.parse({
        planId: `plan-${randomUUID().slice(0, 8)}`,
        title: String(parsed.title ?? "实施计划").trim(),
        summary: String(parsed.summary ?? "").trim(),
        ...(resolvedDirector ? { directorSpec: resolvedDirector } : {}),
        steps: parsed.steps,
        prompt: meta.userPrompt,
        baseSourceRev: meta.baseSourceRev ?? "uninitialized",
        baseRevision: meta.baseRevision ?? 0,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      warnMalformedBlock("plan", err);
    }
  }

  return {
    ...(plan ? { plan } : {}),
    ...(questionnaire ? { questionnaire } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function sanitizeAcpTranscriptEntries(
  entries: readonly PortableTranscriptEntry[],
  maxEntryChars: number,
): PortableTranscriptEntry[] {
  return entries.map((entry) => {
    if (entry.role !== "assistant") return entry;
    const limit = entry.kind === "compaction" ? Math.max(maxEntryChars, 2000) : maxEntryChars;
    const cleaned = sanitizeLocalPathsForStorage(entry.text).trim().slice(0, limit).trim();
    return cleaned === entry.text ? entry : { ...entry, text: cleaned };
  });
}

function parseStoredAcpSnapshot(
  snapshot: SessionSnapshot | undefined,
  agentId: string,
): {
  cliSessionId: string | null;
  revision: number | null;
  transcript: PortableTranscriptEntry[];
} {
  if (!snapshot) return { cliSessionId: null, revision: null, transcript: [] };
  const transcript = sanitizeAcpTranscriptEntries(
    extractPortableTranscript(snapshot, { maxEntries: 16, maxEntryChars: Number.MAX_SAFE_INTEGER }),
    800,
  ).map((entry) => entry.role === "user" ? { ...entry, text: entry.text.slice(0, 800) } : entry);
  if (snapshot.adapterKind === "acp-cli") {
    try {
      const parsed = JSON.parse(snapshot.payloadJson) as Partial<AcpStoredPayload>;
      const sameAgent =
        !parsed.agentId || parsed.agentId === agentId;
      return {
        cliSessionId: sameAgent ? (snapshot.cliSessionId ?? null) : null,
        revision:
          sameAgent && typeof parsed.revision === "number" && Number.isInteger(parsed.revision)
            ? parsed.revision
            : null,
        transcript,
      };
    } catch {
      return { cliSessionId: null, revision: null, transcript };
    }
  }
  return { cliSessionId: null, revision: null, transcript };
}

function nonNegativeInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
}

function formatAcpPlanModeInstructions(advertisedTools: ReadonlySet<string>): string {
  const header = [
    "[Plan Mode — Strictly Read-Only]",
    "Do NOT modify, create, or delete any files or run mutating commands.",
    "Inspect the project using read-only file/search tools.",
  ];
  if (advertisedTools.has("pressmake_plan")) {
    header.push(
      'For critical gameplay, art direction, or scope questions, call pressmake_plan (action: "ask_questionnaire").',
      'Submit a structured step-by-step plan via pressmake_plan (action: "submit_plan").',
    );
  } else if (advertisedTools.has("pressmake_submit_plan")) {
    header.push(
      "For critical gameplay, art direction, or scope questions, call pressmake_ask_questionnaire.",
      "Submit a structured step-by-step plan via pressmake_submit_plan.",
    );
  }
  return [...header, "If the plan tool is unavailable, submit a single <pressmake_plan> JSON block."].join("\n");
}

const ACP_TEXT_MODE_INSTRUCTIONS = [
  "[Pure Text Generation Mode — Zero Tools]",
  "Do NOT call any tools, read files, or run commands.",
  "Respond directly with clean text following the requested output format exactly.",
].join("\n");

/**
 * Universal Press Make `CodingSession` adapter for ACP v1 CLIs (Antigravity first-class,
 * plus future OpenCode, DeepSeek Harness, Kimi Code, Gemini CLI, etc.).
 *
 * Each `run()` owns an isolated ACP process and ephemeral loopback `HostMcpBridge`
 * (direct HTTP MCP when advertised, automatic zero-dependency stdio relay fallback otherwise),
 * ensuring strict cleanup before returning so candidate sealing and playtest never race with
 * late writes or orphaned worker processes.
 */
export class AcpCodingSession implements CodingSession {
  readonly adapterKind = "acp-cli" as const;

  private readonly profile: AcpAgentProfile;
  private cliSessionId: string | null = null;
  private committedRevision: number | null = null;
  private transcript: PortableTranscriptEntry[] = [];

  private activeAttempt: {
    attemptId: string;
    aborted: boolean;
    cancel: () => Promise<void>;
  } | null = null;
  private readonly settledPromises = new Map<string, Promise<void>>();

  constructor(private readonly options: AcpCodingSessionOptions = {}) {
    this.profile =
      options.profile ??
      (options.agentId ? getAcpAgentProfile(options.agentId) : undefined) ??
      ANTIGRAVITY_ACP_PROFILE;
    const restored = parseStoredAcpSnapshot(options.initialSnapshot, this.profile.id);
    this.cliSessionId = restored.cliSessionId;
    this.committedRevision = restored.revision;
    this.transcript = restored.transcript;
  }

  get agentId(): string {
    return this.profile.id;
  }

  get providerId(): string {
    return this.profile.providerId;
  }

  async run(
    request: CodingRunRequest,
    onEvent?: (event: RuntimeEvent) => void,
    callbacksOverride?: UnifiedHostToolCallbacks,
  ): Promise<CodingRunResult> {
    if (this.activeAttempt) {
      throw new Error(
        `AcpCodingSession(${this.profile.id}) already running attempt "${this.activeAttempt.attemptId}"`,
      );
    }

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const mode = request.mode ?? "execute";
    const configuredModel = this.options.modelId?.trim() || "";
    const effectiveModelLabel = configuredModel || "default";
    const attemptAbort = new AbortController();
    if (request.signal?.aborted) {
      attemptAbort.abort();
    }

    let activeClient: AcpJsonRpcClient | null = null;
    let activeSessionId: string | null = null;
    let canCloseSession = false;
    let mcpBridge: HostMcpBridge | null = null;
    let cancelPromise: Promise<void> | null = null;

    const triggerCancel = async (): Promise<void> => {
      if (cancelPromise) return cancelPromise;
      cancelPromise = (async () => {
        if (!attemptAbort.signal.aborted) {
          attemptAbort.abort();
        }
        mcpBridge?.revokeDispatch();
        const client = activeClient;
        const sid = activeSessionId;
        if (client && client.running && sid) {
          try {
            client.notify("session/cancel", { sessionId: sid });
          } catch {
            // ignore notification failure on closed pipe
          }
          // Wait briefly for prompt turn to acknowledge cancellation before closing
          await new Promise((r) => setTimeout(r, 250));
          if (canCloseSession && client.running) {
            await client.request("session/close", { sessionId: sid }, CLOSE_GRACE_MS).catch(() => {});
          }
        }
        await client?.stop({ gracefulMs: 250, termMs: 1_000 });
      })();
      return cancelPromise;
    };

    const attempt = {
      attemptId: request.attemptId,
      aborted: Boolean(request.signal?.aborted),
      cancel: async () => {
        attempt.aborted = true;
        await triggerCancel();
      },
    };
    this.activeAttempt = attempt;
    this.settledPromises.set(request.attemptId, settledPromise);

    const onAbortSignal = () => {
      attempt.aborted = true;
      void triggerCancel();
    };
    if (!attempt.aborted) {
      request.signal?.addEventListener("abort", onAbortSignal, { once: true });
    }

    const effectiveHostToolCallbacks =
      mode === "text" ? undefined : (callbacksOverride ?? this.options.hostToolCallbacks);
    const emit = (ev: RuntimeEvent) => onEvent?.(ev);

    let turnPrivateDir: string | undefined;
    let ephemeralConfigDir: string | undefined;
    let emptyTextWorkspace: string | undefined;
    let stagedSkills: Awaited<ReturnType<typeof stageCodingSkills>> = null;
    let idleTimer: NodeJS.Timeout | undefined;
    let maxTurnTimer: NodeJS.Timeout | undefined;
    let timeoutError: string | undefined;
    const activeHostToolCalls = new Set<string>();
    const activeCliToolCalls = new Set<string>();
    let activeApprovals = 0;

    const currentWaitPhase = (): AgentWaitPhase =>
      activeApprovals > 0
        ? "approval"
        : activeHostToolCalls.size > 0 || activeCliToolCalls.size > 0
          ? "tool"
          : "provider";
    const waitTracker = new AgentWaitStateTracker({
      attemptId: request.attemptId,
      emit,
      ...(this.options.waitQuietMs !== undefined ? { quietMs: this.options.waitQuietMs } : {}),
      ...(this.options.waitExtendedMs !== undefined ? { extendedMs: this.options.waitExtendedMs } : {}),
    });

    const effectiveEffort = resolveEffectiveTurnEffort(this.options.effort, {
      mode,
      ...(request.effortMode ? { effortMode: request.effortMode } : {}),
      isInitialCreate:
        request.command.kind === "create" ||
        (request.baseRevision ?? request.command.expectedRevision) === 0,
      fallback: "",
    });
    const idleTimeoutMs = resolveAcpIdleTimeoutMs(this.options.idleTimeoutMs);
    const maxTurnTimeoutMs =
      typeof this.options.maxTurnTimeoutMs === "number" &&
      Number.isFinite(this.options.maxTurnTimeoutMs) &&
      this.options.maxTurnTimeoutMs > 0
        ? this.options.maxTurnTimeoutMs
        : undefined;

    const resetIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (idleTimeoutMs === undefined || attempt.aborted || activeHostToolCalls.size > 0) return;
      idleTimer = setTimeout(() => {
        timeoutError = `${this.profile.displayName} 无响应超时（${Math.round(idleTimeoutMs / 1000)}s），已终止本次执行。`;
        void triggerCancel();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const clearWatchdogs = () => {
      activeHostToolCalls.clear();
      activeCliToolCalls.clear();
      activeApprovals = 0;
      waitTracker.dispose();
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (maxTurnTimer) {
        clearTimeout(maxTurnTimer);
        maxTurnTimer = undefined;
      }
    };

    const makeCancelledResult = async (): Promise<CodingRunResult> => ({
      attemptId: request.attemptId,
      disposition: "cancelled",
      settled: false,
      cancelled: true,
      finalText: "",
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      provider: this.profile.providerId,
      modelId: effectiveModelLabel,
      snapshot: await this.exportSnapshot(),
    });

    try {
      if (attempt.aborted) return makeCancelledResult();

      const baseEnv = this.options.env ?? buildAcpChildEnv(this.profile);
      const resolved = this.options.spawnSpec
        ? {
            path: this.options.spawnSpec.command,
            realPath: this.options.spawnSpec.command,
          }
        : await resolveAcpBinary(this.profile, {
            ...(this.options.binaryPath ? { overridePath: this.options.binaryPath } : {}),
            env: baseEnv,
          });
      if (!resolved) {
        throw new Error(
          `本机未找到可用的 ${this.profile.displayName}（${this.profile.binaries[0]}），请在「设置 → 对话大脑」检查安装路径或改用其他引擎。`,
        );
      }

      const tempBase =
        request.privateTmpDir ?? (await realpath(resolveHealthyTempDir(baseEnv)).catch(() => os.tmpdir()));
      turnPrivateDir = await createHostPrivateDir(tempBase, "acp", "run");
      attemptAbort.signal.throwIfAborted();

      // Determine isolated config directory:
      // - For execute with persistent `runtimeStateDir` + `projectId` + verified cross-cwd fork:
      //   store isolated profile state in `0o700` Press Make-owned runtime dir so committed sessions can fork cleanly.
      // - For plan, text, or when no persistent state dir is given: strictly ephemeral dir deleted on finish.
      let isolatedConfigDir: string;
      let canUsePersistentFork = false;
      if (
        mode === "execute" &&
        this.profile.supportsCrossCwdFork &&
        this.options.runtimeStateDir &&
        this.options.projectId
      ) {
        const stateRoot = path.join(
          this.options.runtimeStateDir,
          sanitizeSlug(this.profile.id, "acp"),
          sanitizeSlug(this.options.projectId, "project"),
        );
        await assertNoSymlinkPath(stateRoot, { leaf: "directory", allowMissing: true });
        await mkdir(stateRoot, { recursive: true, mode: 0o700 });
        isolatedConfigDir = await realpath(stateRoot);
        canUsePersistentFork = true;
      } else {
        ephemeralConfigDir = path.join(turnPrivateDir, "cfg");
        await mkdir(ephemeralConfigDir, { recursive: true, mode: 0o700 });
        isolatedConfigDir = ephemeralConfigDir;
      }

      // Workspace root:
      // - `text` mode runs in a strictly empty private directory with zero tools.
      // - `execute` / `plan` run directly in Press Make's host-owned isolated candidate workspace
      //   so host playtest callbacks always inspect the exact directory being edited.
      let effectiveWorkspaceDir: string;
      if (mode === "text") {
        emptyTextWorkspace = path.join(turnPrivateDir, "empty-ws");
        await mkdir(emptyTextWorkspace, { recursive: true, mode: 0o700 });
        effectiveWorkspaceDir = await realpath(emptyTextWorkspace);
      } else {
        effectiveWorkspaceDir = await realpath(request.workspaceDir).catch(() =>
          path.resolve(request.workspaceDir),
        );
      }

      // Stage skills outside the game workspace (read-only private directory)
      if (mode !== "text" && request.skills?.length) {
        stagedSkills = await stageCodingSkills(request.skills);
        attemptAbort.signal.throwIfAborted();
      }

      // Start HostMcpBridge for execute & plan (never for text!)
      let planProposedEmitted = false;
      let questionnaireRequestedEmitted = false;
      const redactWithBridge = (text: string) =>
        redactSecrets(text, mcpBridge ? [mcpBridge.authToken] : []);

      if (mode !== "text" && effectiveHostToolCallbacks && effectiveWorkspaceDir) {
        const ops = createRestrictedWorkspaceOps(effectiveWorkspaceDir);
        mcpBridge = await HostMcpBridge.start({
          workspaceDir: effectiveWorkspaceDir,
          ops,
          mode,
          ...(this.options.toolSurface ? { toolSurface: this.options.toolSurface } : {}),
          ...(this.options.engineId ? { engineId: this.options.engineId } : {}),
          ...(request.baseSourceRev ? { baseSourceRev: request.baseSourceRev } : {}),
          ...(request.baseRevision !== undefined ? { baseRevision: request.baseRevision } : {}),
          ...(request.baselineArtDirection !== undefined
            ? { baselineArtDirection: request.baselineArtDirection }
            : {}),
          userPrompt: request.userPrompt,
          signal: attemptAbort.signal,
          writeConfigFile: false,
          isRunActive: () => !attempt.aborted && !attemptAbort.signal.aborted,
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
            resetIdleTimer();
            waitTracker.noteProgress(currentWaitPhase());
            const target = extractToolTargetFromArgs(args);
            emit({
              type: "tool_started",
              attemptId: request.attemptId,
              callId,
              toolName,
              ...(target ? { target: redactWithBridge(target) } : {}),
              timestamp: new Date().toISOString(),
            });
          },
          onToolFinished: ({ callId, toolName, ok, durationMs, text }) => {
            activeHostToolCalls.delete(callId);
            resetIdleTimer();
            waitTracker.noteProgress(currentWaitPhase());
            const summary = text ? truncateSingleLine(redactWithBridge(text), 200) : undefined;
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

      if (attempt.aborted) return makeCancelledResult();

      const permissionMode: AcpPermissionMode = this.options.permissionMode ?? "accept-edits";
      const logFilePath = path.join(turnPrivateDir, "acp.log");
      const addDirs = stagedSkills ? [stagedSkills.root] : [];
      const launchArgs = await this.profile.buildLaunchArgs({
        purpose: mode,
        permissionMode,
        sandbox: this.options.sandbox !== false,
        isolatedConfigDir,
        logFilePath,
        addDirs,
      });

      const execSpec = this.options.spawnSpec
        ? {
            command: this.options.spawnSpec.command,
            args: [...(this.options.spawnSpec.argsPrefix ?? []), ...launchArgs],
          }
        : await resolveAcpExecSpec(
            process.platform === "darwin" ? resolved.realPath : resolved.path,
            launchArgs,
          );

      const childEnv: Record<string, string> = {
        ...baseEnv,
        TMPDIR: turnPrivateDir,
        TMP: turnPrivateDir,
        TEMP: turnPrivateDir,
      };

      const advertisedTools = mcpBridge?.advertisedToolNames ?? new Set<string>();
      const correlator = new AcpToolCorrelator(advertisedTools, PRESSMAKE_MCP_SERVER_NAME);
      const textRedactor = new StreamingSecretRedactor(mcpBridge ? [mcpBridge.authToken] : []);
      const thinkingRedactor = new StreamingSecretRedactor(mcpBridge ? [mcpBridge.authToken] : []);

      let streamedText = "";
      let thinkingChars = 0;
      let thinkingBuffer = "";
      let lastThinkingEmitAt = 0;
      let contextInputTokens: number | undefined;
      let currentChoices: AcpChoices = {};

      const emitThinking = (ts: string, force = false) => {
        const now = Date.now();
        if (!force && lastThinkingEmitAt > 0 && now - lastThinkingEmitAt < 1_500) return;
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

      const handlePermissionRequest = async (
        params: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        if (attempt.aborted || attemptAbort.signal.aborted) {
          return { outcome: { outcome: "cancelled" } };
        }
        const rawOptions = Array.isArray(params.options) ? params.options : [];
        const options = rawOptions.flatMap((raw) => {
          const item = asRecord(raw);
          return typeof item?.optionId === "string"
            ? [{ optionId: item.optionId, kind: typeof item.kind === "string" ? item.kind : "" }]
            : [];
        });
        const pick = (...kinds: string[]) =>
          kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
        const select = (opt: { optionId: string } | undefined) =>
          opt
            ? { outcome: { outcome: "selected", optionId: opt.optionId } }
            : { outcome: { outcome: "cancelled" } };

        const rejectOpt = pick("reject_once", "reject_always");
        const allowOpt = pick("allow_once", "allow_always");

        // `text` mode strictly refuses every tool permission request.
        if (mode === "text") {
          return select(rejectOpt);
        }

        // Strictly verify whether the request targets an advertised Press Make host MCP tool.
        const toolCall = asRecord(params.toolCall);
        const bridged = matchBridgedMcpTool(toolCall, advertisedTools, PRESSMAKE_MCP_SERVER_NAME);
        if (bridged && mcpBridge && allowOpt) {
          return select(allowOpt);
        }

        const kind = typeof toolCall?.kind === "string" ? toolCall.kind : "";
        const locations = Array.isArray(toolCall?.locations)
          ? toolCall.locations
              .map(asRecord)
              .map((l) => (typeof l?.path === "string" ? l.path : ""))
              .filter(Boolean)
          : [];
        const readRoots = stagedSkills?.root
          ? [effectiveWorkspaceDir, stagedSkills.root]
          : [effectiveWorkspaceDir];
        const isWithinRoots = (roots: readonly string[]) =>
          locations.length === 0 ||
          locations.every((loc) => {
            const resolvedLoc = path.resolve(effectiveWorkspaceDir, loc);
            return roots.some(
              (root) => resolvedLoc === root || resolvedLoc.startsWith(`${root}${path.sep}`),
            );
          });

        // Read/search tools scoped inside the isolated workspace (or read-only staged skills) are safe in both plan & execute.
        if ((kind === "read" || kind === "search") && isWithinRoots(readRoots) && allowOpt) {
          return select(allowOpt);
        }

        // `plan` mode is strictly read-only: refuse any non-bridged write/exec permission prompt.
        if (mode === "plan") {
          return select(rejectOpt);
        }

        // In execute mode, Press Make runs inside an isolated candidate workspace (and `--sandbox` by default).
        // Approve workspace-scoped edits and safe workspace shell commands under `accept-edits` / `auto`,
        // while deterministically blocking out-of-workspace paths and destructive/network-exfil commands.
        if (
          (permissionMode === "accept-edits" || permissionMode === "auto") &&
          (kind === "edit" || kind === "move" || kind === "delete") &&
          isWithinRoots([effectiveWorkspaceDir]) &&
          allowOpt
        ) {
          return select(allowOpt);
        }
        if (
          kind === "execute" &&
          isWithinRoots([effectiveWorkspaceDir]) &&
          allowOpt &&
          isAcpExecuteCommandAllowed(extractAcpExecuteCommand(toolCall), permissionMode)
        ) {
          return select(allowOpt);
        }

        return select(rejectOpt);
      };

      const client = new AcpJsonRpcClient({
        command: execSpec.command,
        args: execSpec.args,
        cwd: effectiveWorkspaceDir,
        env: childEnv,
        label: this.profile.displayName,
        handlers: {
          onActivity: () => resetIdleTimer(),
          redactSecretsList: () => (mcpBridge ? [mcpBridge.authToken] : []),
          onNotification: (method, params) => {
            if (method !== "session/update") return;
            if (activeSessionId && params.sessionId !== activeSessionId) return;
            const update = asRecord(params.update);
            if (!update) return;

            if (update.sessionUpdate === "config_option_update") {
              currentChoices = { ...currentChoices, ...parseAcpChoices(update) };
              return;
            }
            if (
              update.sessionUpdate === "current_mode_update" &&
              typeof update.currentModeId === "string" &&
              currentChoices.mode
            ) {
              currentChoices.mode.current = update.currentModeId;
              return;
            }

            if (attempt.aborted || attemptAbort.signal.aborted) return;
            const ts = new Date().toISOString();

            switch (update.sessionUpdate) {
              case "agent_message_chunk": {
                const content = asRecord(update.content);
                if (content?.type !== "text" || typeof content.text !== "string" || !content.text) {
                  return;
                }
                waitTracker.noteProgress(currentWaitPhase());
                const safe = textRedactor.push(content.text);
                if (safe) {
                  streamedText += safe;
                  emit({
                    type: "assistant_delta",
                    attemptId: request.attemptId,
                    text: safe,
                    timestamp: ts,
                  });
                }
                return;
              }
              case "agent_thought_chunk": {
                const content = asRecord(update.content);
                if (content?.type !== "text" || typeof content.text !== "string" || !content.text) {
                  return;
                }
                waitTracker.noteProgress(currentWaitPhase());
                const safe = thinkingRedactor.push(content.text);
                if (safe) {
                  thinkingChars += safe.length;
                  thinkingBuffer = `${thinkingBuffer}${safe}`.slice(-1024);
                  emitThinking(ts);
                }
                return;
              }
              case "tool_call":
              case "tool_call_update": {
                const merged = correlator.mergeUpdate(update);
                if (!merged) return;
                if (merged.emitStart) {
                  activeCliToolCalls.add(merged.emitStart.callId);
                  waitTracker.noteProgress(currentWaitPhase());
                  emit({
                    type: "tool_started",
                    attemptId: request.attemptId,
                    callId: merged.emitStart.callId,
                    toolName: merged.emitStart.toolName,
                    ...(merged.emitStart.target
                      ? { target: redactWithBridge(merged.emitStart.target) }
                      : {}),
                    timestamp: ts,
                  });
                }
                if (merged.emitFinish) {
                  activeCliToolCalls.delete(merged.emitFinish.callId);
                  waitTracker.noteProgress(currentWaitPhase());
                  const safeSummary = merged.emitFinish.summary
                    ? redactWithBridge(merged.emitFinish.summary)
                    : undefined;
                  emit({
                    type: "tool_finished",
                    attemptId: request.attemptId,
                    callId: merged.emitFinish.callId,
                    toolName: merged.emitFinish.toolName,
                    ok: merged.emitFinish.ok,
                    durationMs: merged.emitFinish.durationMs,
                    ...(safeSummary ? { summary: safeSummary } : {}),
                    ...(!merged.emitFinish.ok
                      ? { errorMessage: safeSummary || `${merged.emitFinish.toolName} failed` }
                      : {}),
                    timestamp: ts,
                  });
                }
                return;
              }
              case "usage_update": {
                // `usage_update.used` is context window occupancy, NOT cumulative turn spend!
                const used = nonNegativeInt(update.used);
                if (used > 0) {
                  contextInputTokens = used;
                }
                return;
              }
            }
          },
          onServerRequest: async (method, params) => {
            if (method === "session/request_permission") {
              activeApprovals += 1;
              waitTracker.noteProgress(currentWaitPhase());
              try {
                return await handlePermissionRequest(params);
              } finally {
                activeApprovals = Math.max(0, activeApprovals - 1);
                waitTracker.noteProgress(currentWaitPhase());
              }
            }
            throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
          },
        },
      });
      activeClient = client;

      resetIdleTimer();
      if (maxTurnTimeoutMs !== undefined) {
        maxTurnTimer = setTimeout(() => {
          timeoutError = `${this.profile.displayName} 单轮执行超过最大时长限制（${Math.round(maxTurnTimeoutMs / 60_000)} 分钟），已中止。`;
          void triggerCancel();
        }, maxTurnTimeoutMs);
        maxTurnTimer.unref?.();
      }

      // 1. ACP initialize handshake
      const initResult = await client.request<Record<string, unknown>>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "pressmake", version: "0.1.0" },
        },
        30_000,
      );
      attemptAbort.signal.throwIfAborted();

      const caps = extractAcpCapabilities(initResult);
      if (caps.protocolVersion !== 1) {
        throw new Error(
          `${this.profile.displayName} 使用 ACP v${caps.protocolVersion}，Press Make 需要 ACP v1。`,
        );
      }
      canCloseSession = caps.canClose;

      // 2. Build dual-mode MCP server registration (HTTP direct if supported, stdio relay fallback otherwise)
      const mcpServers: unknown[] = [];
      if (mcpBridge) {
        if (caps.supportsHttpMcp) {
          mcpServers.push(mcpBridge.toAcpHttpServerConfig(PRESSMAKE_MCP_SERVER_NAME));
        } else {
          mcpServers.push(mcpBridge.toAcpStdioRelayConfig(PRESSMAKE_MCP_SERVER_NAME));
        }
      }

      const modeInstructions =
        mode === "text"
          ? ACP_TEXT_MODE_INSTRUCTIONS
          : mode === "plan"
            ? formatAcpPlanModeInstructions(advertisedTools)
            : "";
      const skillIndexLines =
        stagedSkills && stagedSkills.files.size > 0
          ? [
              "[Available Project Skills (Read-Only)]",
              ...[...stagedSkills.files.keys()].map((filePath) => {
                const slug = path.basename(path.dirname(filePath));
                return `- ${slug}: ${filePath}`;
              }),
            ].join("\n")
          : "";
      const effectiveSystemPrompt = [
        request.systemPrompt.trim(),
        modeInstructions,
        stagedSkills ? formatStagedSkillsReadHint(stagedSkills.root, "your filesystem read tool") : "",
        skillIndexLines,
      ]
        .filter(Boolean)
        .join("\n\n");

      const revisionAligned =
        this.committedRevision === null ||
        request.baseRevision === undefined ||
        this.committedRevision === request.baseRevision;
      const shouldAttemptFork =
        canUsePersistentFork &&
        caps.canFork &&
        mode === "execute" &&
        Boolean(this.cliSessionId) &&
        revisionAligned;

      const sessionMeta =
        caps.supportsAntigravitySystemPromptAppend && effectiveSystemPrompt
          ? this.profile.buildSessionMeta?.({
              systemPrompt: effectiveSystemPrompt,
              isForkOrResume: shouldAttemptFork,
            })
          : undefined;

      let sessionResult: Record<string, unknown> | null = null;
      let usedNativeFork = false;

      if (shouldAttemptFork && this.cliSessionId) {
        try {
          const forked = await client.request<Record<string, unknown>>(
            "session/fork",
            {
              sessionId: this.cliSessionId,
              cwd: effectiveWorkspaceDir,
              mcpServers,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            },
            30_000,
          );
          const forkId = typeof forked.sessionId === "string" ? forked.sessionId.trim() : "";
          if (forkId && forkId !== this.cliSessionId) {
            sessionResult = forked;
            activeSessionId = forkId;
            usedNativeFork = true;
          }
        } catch (err) {
          if (getAcpRpcErrorCode(err) === ACP_AUTH_REQUIRED_CODE) {
            throw new Error(
              `${this.profile.displayName} 尚未登录，请在终端运行 \`${this.profile.loginCommand}\` 完成登录后重试。`,
            );
          }
          // Pre-prompt fork failure gracefully falls back to a fresh session with bounded transcript handoff
          sessionResult = null;
        }
      }

      if (!sessionResult) {
        try {
          sessionResult = await client.request<Record<string, unknown>>(
            "session/new",
            {
              cwd: effectiveWorkspaceDir,
              mcpServers,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            },
            30_000,
          );
        } catch (err) {
          if (getAcpRpcErrorCode(err) === ACP_AUTH_REQUIRED_CODE) {
            throw new Error(
              `${this.profile.displayName} 尚未登录，请在终端运行 \`${this.profile.loginCommand}\` 完成登录后重试。`,
            );
          }
          throw err;
        }
        const sid = typeof sessionResult.sessionId === "string" ? sessionResult.sessionId.trim() : "";
        if (!sid) {
          throw new Error(`${this.profile.displayName} ACP did not return a valid sessionId`);
        }
        activeSessionId = sid;
      }

      attemptAbort.signal.throwIfAborted();
      currentChoices = parseAcpChoices(sessionResult);

      // 3. Apply model first, then re-read configOptions before setting thought_level & mode
      const applyChoice = async (
        key: keyof AcpChoices,
        value: string,
        legacyMethod?: string,
        legacyField?: string,
      ): Promise<boolean> => {
        const choice = currentChoices[key];
        if (!choice || !value) return false;
        if (choice.current === value) return true;
        if (!choice.values.some((item) => item.value === value)) return false;
        if (choice.configId) {
          const answer = await client.request<Record<string, unknown>>(
            "session/set_config_option",
            { sessionId: activeSessionId, configId: choice.configId, value },
            15_000,
          );
          if (Array.isArray(answer?.configOptions)) {
            currentChoices = { ...currentChoices, ...parseAcpChoices(answer) };
          } else if (currentChoices[key]) {
            currentChoices[key]!.current = value;
          }
          return true;
        }
        if (legacyMethod && legacyField) {
          await client.request(
            legacyMethod,
            { sessionId: activeSessionId, [legacyField]: value },
            15_000,
          );
          if (currentChoices[key]) currentChoices[key]!.current = value;
          return true;
        }
        return false;
      };

      if (configuredModel) {
        await applyChoice("model", configuredModel, "session/set_model", "modelId");
      }

      if (effectiveEffort && currentChoices.thought) {
        await applyChoice("thought", effectiveEffort);
      }

      // Select strict mode (must succeed for plan/text when mode option is advertised)
      if (currentChoices.mode) {
        if (mode === "plan" || mode === "text") {
          const planModeValue = findAcpPlanningMode(currentChoices.mode);
          if (planModeValue) {
            await applyChoice("mode", planModeValue, "session/set_mode", "modeId");
          }
        } else {
          const execModeValue = resolveAcpExecuteMode(currentChoices.mode, permissionMode);
          if (execModeValue) {
            await applyChoice("mode", execModeValue, "session/set_mode", "modeId");
          }
        }
      }

      attemptAbort.signal.throwIfAborted();

      // 4. Assemble prompt blocks (bounded instructions + handoff + user request + inline/staged images)
      const promptBlocks: Array<Record<string, unknown>> = [];
      const includeInlineInstructions =
        Boolean(effectiveSystemPrompt) && (!sessionMeta || usedNativeFork);
      if (includeInlineInstructions) {
        promptBlocks.push({
          type: "text",
          text: `<pressmake-instructions>\n${effectiveSystemPrompt}\n</pressmake-instructions>`,
        });
      }

      const handoffPrefix =
        !usedNativeFork && mode !== "text"
          ? formatTranscriptHandoffPrefix(this.transcript)
          : "";
      const answersBlock = formatQuestionnaireAnswers(
        request.questionnaireAnswers,
        request.questionnaireQuestions,
      );

      // Process visual attachments (stage screenshot, creator attachments, repair screenshots)
      const visualBlocks: Array<{ label: string; parsed: NonNullable<ReturnType<typeof parseImageDataUrl>> }> = [];
      if (mode !== "text") {
        if (request.stageScreenshotDataUrl) {
          const compact = downscalePngDataUrlForAi(request.stageScreenshotDataUrl, 1280);
          const parsed = parseImageDataUrl(compact);
          if (parsed) visualBlocks.push({ label: "Current rendered stage screenshot", parsed });
        }
        const attachments = (request.userAttachments ?? []).slice(0, 4);
        for (let i = 0; i < attachments.length; i++) {
          const att = attachments[i]!;
          const compact = downscalePngDataUrlForAi(att.dataUrl, 1280);
          const parsed = parseImageDataUrl(compact);
          if (parsed) {
            visualBlocks.push({
              label: `Creator reference image${att.name ? ` (${att.name})` : ` #${i + 1}`}`,
              parsed,
            });
          }
        }
        const repairShots = (request.repairFeedback?.screenshotDataUrls ?? []).slice(0, 4);
        for (let i = 0; i < repairShots.length; i++) {
          const compact = downscalePngDataUrlForAi(repairShots[i]!, 1024);
          const parsed = parseImageDataUrl(compact);
          if (parsed) {
            visualBlocks.push({ label: `Playtest failure screenshot #${i + 1}`, parsed });
          }
        }
      }

      const stagedFallbackLines: string[] = [];
      if (visualBlocks.length > 0 && !caps.supportsImages) {
        for (let i = 0; i < visualBlocks.length; i++) {
          const item = visualBlocks[i]!;
          const imgPath = path.join(turnPrivateDir, `visual-${i + 1}.${item.parsed.ext}`);
          await writeFile(imgPath, item.parsed.bytes, {
            mode: 0o600,
            flag: "wx",
            signal: attemptAbort.signal,
          });
          stagedFallbackLines.push(`- ${item.label}: ${imgPath}`);
        }
      }

      const mainText = [
        `${handoffPrefix}${request.userPrompt}`,
        answersBlock,
        stagedFallbackLines.length
          ? `[Attached Visual Context]\n${stagedFallbackLines.join("\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      promptBlocks.push({ type: "text", text: mainText });

      if (caps.supportsImages) {
        for (const item of visualBlocks) {
          promptBlocks.push({
            type: "image",
            data: item.parsed.base64,
            mimeType: item.parsed.mimeType,
          });
        }
      }

      // 5. Execute turn via `session/prompt`
      waitTracker.start(currentWaitPhase());
      const promptResponse = await client.request<Record<string, unknown>>(
        "session/prompt",
        {
          sessionId: activeSessionId,
          prompt: promptBlocks,
        },
        Infinity,
      );
      waitTracker.dispose();

      // Flush streaming redactors
      const tailText = textRedactor.flush();
      if (tailText) {
        streamedText += tailText;
        emit({
          type: "assistant_delta",
          attemptId: request.attemptId,
          text: tailText,
          timestamp: new Date().toISOString(),
        });
      }
      const tailThinking = thinkingRedactor.flush();
      if (tailThinking) {
        thinkingChars += tailThinking.length;
        thinkingBuffer = `${thinkingBuffer}${tailThinking}`.slice(-1024);
        emitThinking(new Date().toISOString(), true);
      }

      clearWatchdogs();
      mcpBridge?.revokeDispatch();

      // Close session cleanly before stopping process
      if (caps.canClose && activeSessionId && client.running) {
        await client.request("session/close", { sessionId: activeSessionId }, CLOSE_GRACE_MS).catch(() => {});
      }
      await client.stop();
      activeClient = null;
      await mcpBridge?.close();

      if (timeoutError) {
        return {
          attemptId: request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText: streamedText.trim(),
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: this.profile.providerId,
          modelId: currentChoices.model?.current || effectiveModelLabel,
          snapshot: await this.exportSnapshot(),
          errorMessage: timeoutError,
        };
      }

      const stopReason =
        typeof promptResponse?.stopReason === "string" ? promptResponse.stopReason : "end_turn";

      if (attempt.aborted || stopReason === "cancelled") {
        return makeCancelledResult();
      }

      const usageRec = asRecord(promptResponse?.usage);
      const inputTokens = nonNegativeInt(usageRec?.inputTokens);
      const cachedInputTokens = nonNegativeInt(usageRec?.cachedReadTokens);
      const outputTokens = nonNegativeInt(usageRec?.outputTokens);
      const resolvedModelId = currentChoices.model?.current || effectiveModelLabel;
      const finalText = redactWithBridge(streamedText.trim());

      if (stopReason === "refusal") {
        return {
          attemptId: request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText,
          inputTokens,
          ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
          ...(contextInputTokens !== undefined ? { contextInputTokens } : {}),
          outputTokens,
          costUsd: 0,
          provider: this.profile.providerId,
          modelId: resolvedModelId,
          snapshot: await this.exportSnapshot(),
          errorMessage: `${this.profile.displayName} 拒绝执行当前请求（stopReason: refusal）。`,
        };
      }

      if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
        return {
          attemptId: request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText,
          inputTokens,
          ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
          ...(contextInputTokens !== undefined ? { contextInputTokens } : {}),
          outputTokens,
          costUsd: 0,
          provider: this.profile.providerId,
          modelId: resolvedModelId,
          snapshot: await this.exportSnapshot(),
          errorMessage: `${this.profile.displayName} 在完成前触发上限中止（stopReason: ${stopReason}）。`,
        };
      }

      // Extract Plan Mode structured plan / questionnaire (MCP tool first, validated XML tag fallback second)
      let plan = mcpBridge?.plan;
      let questionnaire = mcpBridge?.questionnaire;
      if (mode === "plan" && !plan && !questionnaire && finalText) {
        const extracted = extractAcpPlanAndQuestionnaire(finalText, {
          userPrompt: request.userPrompt,
          ...(request.baseSourceRev ? { baseSourceRev: request.baseSourceRev } : {}),
          ...(request.baseRevision !== undefined ? { baseRevision: request.baseRevision } : {}),
          agentId: this.profile.id,
          attemptId: request.attemptId,
        });
        if (extracted.questionnaire) {
          questionnaire = extracted.questionnaire;
          if (!questionnaireRequestedEmitted) {
            questionnaireRequestedEmitted = true;
            emit({
              type: "questionnaire_requested",
              attemptId: request.attemptId,
              questionnaireId: questionnaire.questionnaireId,
              questionCount: questionnaire.questions.length,
              timestamp: new Date().toISOString(),
            });
          }
        }
        if (extracted.plan) {
          plan = extracted.plan;
          if (!planProposedEmitted) {
            planProposedEmitted = true;
            emit({
              type: "plan_proposed",
              attemptId: request.attemptId,
              planId: plan.planId,
              title: plan.title,
              baseSourceRev: plan.baseSourceRev,
              timestamp: new Date().toISOString(),
            });
          }
        }
      }

      // Update provisional snapshot state ONLY on completed execute turns (never pollute committed state on plan/text!)
      if (mode === "execute") {
        const now = new Date().toISOString();
        const sanitizedAssistantTranscript = finalText
          ? sanitizeLocalPathsForStorage(finalText).trim().slice(0, 1200).trim()
          : "";
        this.transcript = [
          ...this.transcript,
          { role: "user" as const, text: redactSecrets(request.userPrompt, []).slice(0, 1000), at: now },
          ...(sanitizedAssistantTranscript
            ? [{ role: "assistant" as const, text: sanitizedAssistantTranscript, at: now }]
            : []),
        ].slice(-16);
        if (canUsePersistentFork && activeSessionId) {
          this.cliSessionId = activeSessionId;
        } else {
          this.cliSessionId = null;
        }
        if (request.nextRevision !== undefined) {
          this.committedRevision = request.nextRevision;
        } else if (request.baseRevision !== undefined) {
          this.committedRevision = request.baseRevision + 1;
        }
      }

      return {
        attemptId: request.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText,
        inputTokens,
        ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
        ...(contextInputTokens !== undefined ? { contextInputTokens } : {}),
        outputTokens,
        costUsd: 0,
        provider: this.profile.providerId,
        modelId: resolvedModelId,
        snapshot: await this.exportSnapshot(),
        ...(plan ? { plan } : {}),
        ...(questionnaire ? { questionnaire } : {}),
      };
    } catch (err) {
      clearWatchdogs();
      mcpBridge?.revokeDispatch();
      await activeClient?.stop().catch(() => {});
      await mcpBridge?.close().catch(() => {});

      if (timeoutError) {
        return {
          attemptId: request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: this.profile.providerId,
          modelId: effectiveModelLabel,
          snapshot: await this.exportSnapshot(),
          errorMessage: timeoutError,
        };
      }
      if (attempt.aborted || attemptAbort.signal.aborted) {
        return makeCancelledResult();
      }
      const message = redactSecrets(
        err instanceof Error ? err.message : String(err),
        mcpBridge ? [mcpBridge.authToken] : [],
      );
      return {
        attemptId: request.attemptId,
        disposition: "failed",
        settled: false,
        cancelled: false,
        finalText: "",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: this.profile.providerId,
        modelId: effectiveModelLabel,
        snapshot: await this.exportSnapshot(),
        errorMessage: message,
      };
    } finally {
      clearWatchdogs();
      request.signal?.removeEventListener("abort", onAbortSignal);
      await activeClient?.stop().catch(() => {});
      await mcpBridge?.close().catch(() => {});
      await stagedSkills?.cleanup().catch(() => {});
      if (turnPrivateDir) {
        await rm(turnPrivateDir, { recursive: true, force: true }).catch(() => {});
      }
      if (this.activeAttempt?.attemptId === request.attemptId) {
        this.activeAttempt = null;
      }
      this.settledPromises.delete(request.attemptId);
      resolveSettled();
    }
  }

  async cancel(attemptId: string): Promise<void> {
    if (this.activeAttempt?.attemptId === attemptId) {
      await this.activeAttempt.cancel();
    }
  }

  async awaitSettled(attemptId: string): Promise<void> {
    const p = this.settledPromises.get(attemptId);
    if (p) {
      await p;
      this.settledPromises.delete(attemptId);
    }
  }

  async exportSnapshot(): Promise<SessionSnapshot> {
    const payload: AcpStoredPayload = {
      agentId: this.profile.id,
      transcript: sanitizeAcpTranscriptEntries(this.transcript.slice(-16), 1200),
      ...(this.committedRevision !== null ? { revision: this.committedRevision } : {}),
    };
    return ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "acp-cli",
      provider: this.profile.providerId,
      modelId: this.options.modelId?.trim() || "default",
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
        `Cannot restore AcpCodingSession while attempt "${this.activeAttempt.attemptId}" is active`,
      );
    }
    const restored = parseStoredAcpSnapshot(snapshot, this.profile.id);
    this.cliSessionId = restored.cliSessionId;
    this.committedRevision = restored.revision;
    this.transcript = restored.transcript;
  }
}
