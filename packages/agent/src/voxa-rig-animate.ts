import {
  MAX_MODEL3D_FILE_BYTES,
  MODEL3D_TARGET_TEXTURE_SIZE,
  VOXA_ALLOWED_ANIMATION_PRESETS,
  VOXA_DEFAULT_ANIMATION_PRESETS,
  VOXA_MAX_ANIMATION_CLIPS,
  type MediaJobCheckpoint,
  type VoxaAnimationPreset,
  type VoxaAnimationSubtaskCheckpoint,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { inspectGlbBufferAsync, mergeGlbAnimations } from "@pressmake/core";
import { redactMediaProviderText } from "./media-network.js";
import {
  Model3dProviderError,
  type DownloadedModel3dArtifact,
  type Model3dProviderConfig,
  type RigModel3dOptions,
  type RigModel3dResult,
} from "./model3d-shared.js";
import {
  allVoxaSecrets,
  asVoxaRecord,
  callVoxaMcpTool,
  defaultVoxaSleep,
  extractMessageFromVoxaErrorRecord,
  fetchVoxaRestTaskWithBeta,
  formatVoxa3dConcurrencyQueueHint,
  listVoxaMcpToolCapabilities,
  pickVoxaUrlString,
  safeVoxaId,
  VOXA_3D_PHASE_MESSAGES,
} from "./voxa-mcp.js";

const DEFAULT_VOXA_RIG_POLL_INTERVAL_MS = 2_500;
const DEFAULT_VOXA_RIG_MAX_POLLS = 180;
const DEFAULT_VOXA_RIG_MAX_WAIT_MS = 900_000;
const VOXA_FACE_LIMIT = 200_000;
const MAX_TRANSIENT_SUBMIT_RETRIES = 6;
const MAX_TRANSIENT_POLL_RETRIES = 4;

const VOXA_PRESET_SET = new Set<string>(VOXA_ALLOWED_ANIMATION_PRESETS);

const SLOT_TO_CANONICAL_CLIP: Readonly<Record<string, string>> = {
  idle: "idle",
  move: "walk",
  walk: "walk",
  run: "run",
  block: "guard",
  guard: "guard",
  light: "light_attack",
  heavy: "heavy_attack",
  special: "special_attack",
  hit: "hit",
  ko: "ko",
  jump: "jump",
  wave: "wave",
  combat_idle: "combat_idle",
};

export interface VoxaResolvedAnimationAction {
  readonly slot: string;
  readonly clipName: string;
  readonly kind: "preset" | "prompt";
  readonly value: string;
}

export interface VoxaResolvedAnimationPlan {
  readonly entries: readonly VoxaResolvedAnimationAction[];
  readonly uniqueActions: readonly VoxaResolvedAnimationAction[];
  readonly warning?: string;
}

export type DownloadVoxaArtifactFn = (
  cfg: Pick<Model3dProviderConfig, "apiKey" | "baseUrl" | "fetchImpl" | "timeoutMs" | "diagnosticSecrets"> &
    Partial<Pick<Model3dProviderConfig, "protocol">>,
  downloadUrl: string,
  opts?: { maxBytes?: number; signal?: AbortSignal; timeoutMs?: number },
) => Promise<DownloadedModel3dArtifact>;

function sanitizeClipName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^\w.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function normalizeVoxaPresetName(raw: string): VoxaAnimationPreset | null {
  const trimmed = raw.trim().toLowerCase();
  const tail = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  if (tail === "walking" || tail === "move") return "walk";
  if (tail === "running") return "run";
  if (tail === "standing" || tail === "stand") return "idle";
  if (VOXA_PRESET_SET.has(tail)) return tail as VoxaAnimationPreset;
  return null;
}

function canonicalClipNameForSlot(slot: string, preset?: VoxaAnimationPreset | null): string {
  const lowerSlot = slot.trim().toLowerCase();
  if (preset) {
    if (lowerSlot === "idle" || lowerSlot === "move" || lowerSlot === "walk" || lowerSlot === "run") {
      return preset;
    }
    return SLOT_TO_CANONICAL_CLIP[lowerSlot] ?? sanitizeClipName(slot, preset);
  }
  return SLOT_TO_CANONICAL_CLIP[lowerSlot] ?? sanitizeClipName(slot, "action");
}

function isRetryableVoxaError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (err instanceof Model3dProviderError) {
    if (err.providerErrorCode === "daily_quota_exceeded" || err.providerErrorCode === "feature_disabled") {
      return false;
    }
    if (err.retryable) return true;
    return err.category === "network" || err.category === "server" || err.category === "rate_limit";
  }
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    return /timeout|timed out|econnreset|etimedout|eai_again|enotfound|fetch failed|network|socket|502|503|504|429/i.test(
      `${err.name} ${err.message}`,
    );
  }
  return false;
}

function isVoxaTooManyFacesError(err: unknown): boolean {
  if (!(err instanceof Model3dProviderError)) return false;
  if (err.providerErrorCode === "too_many_faces" || err.providerErrorCode === "face_count_unconfirmed") {
    return true;
  }
  return err.httpStatus === 422 && /too_many_faces|face_count_unconfirmed/i.test(err.message);
}

function extractActualFacesFromError(err: unknown): number | undefined {
  if (!(err instanceof Model3dProviderError)) return undefined;
  const raw = err.errorDetails?.actual_faces;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  const m = /actual_faces[^0-9]*(\d+)/i.exec(err.message);
  if (m) {
    const parsed = Number.parseInt(m[1]!, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function computeVoxaRemeshTargetFaces(params: {
  targetPolycount?: number | undefined;
  actualFaces?: number | undefined;
}): number {
  const budget = Math.max(100, Math.min(VOXA_FACE_LIMIT, Math.round(params.targetPolycount ?? 50_000)));
  if (params.actualFaces !== undefined && Number.isFinite(params.actualFaces) && params.actualFaces > 100) {
    return Math.max(100, Math.min(budget, Math.round(params.actualFaces) - 1));
  }
  return budget;
}

export function resolveVoxaRequestedAnimations(opts?: RigModel3dOptions): {
  plan?: VoxaResolvedAnimationPlan;
  error?: string;
} {
  const rawItems: Array<{ slot: string; clipNameHint?: string; kind: "preset" | "prompt"; value: string }> = [];

  const pushRawValue = (slot: string, rawVal: string | number, clipNameHint?: string): string | undefined => {
    if (typeof rawVal === "number") {
      return `Voxa3D animate_model requires preset names or natural-language prompts, not numeric action IDs (${rawVal})`;
    }
    const trimmed = rawVal.trim();
    if (!trimmed) return undefined;
    if (/^prompt:/i.test(trimmed)) {
      const promptText = trimmed.slice("prompt:".length).trim();
      if (!promptText) return `Empty animation prompt for slot "${slot}"`;
      if (promptText.length > 1024) {
        return `Voxa3D animation prompt for slot "${slot}" exceeds 1,024 characters`;
      }
      rawItems.push({ slot, ...(clipNameHint ? { clipNameHint } : {}), kind: "prompt", value: promptText });
      return undefined;
    }
    const preset = normalizeVoxaPresetName(trimmed);
    if (preset) {
      rawItems.push({ slot, ...(clipNameHint ? { clipNameHint } : {}), kind: "preset", value: preset });
      return undefined;
    }
    if (/^preset:/i.test(trimmed)) {
      return `Unsupported Voxa3D animation preset "${trimmed}" (supported: ${VOXA_ALLOWED_ANIMATION_PRESETS.join(", ")})`;
    }
    if (trimmed.length > 1024) {
      return `Voxa3D animation prompt for slot "${slot}" exceeds 1,024 characters`;
    }
    rawItems.push({ slot, ...(clipNameHint ? { clipNameHint } : {}), kind: "prompt", value: trimmed });
    return undefined;
  };

  if (opts?.animationPrompts && opts.animationPrompts.length > 0) {
    for (const item of opts.animationPrompts) {
      const clipName = sanitizeClipName(item.clipName, "custom_motion");
      const promptText = item.prompt.trim();
      if (!promptText || promptText.length > 1024) {
        return { error: `Voxa3D animation prompt for "${clipName}" must be 1..1,024 characters` };
      }
      rawItems.push({ slot: clipName, clipNameHint: clipName, kind: "prompt", value: promptText });
    }
  } else if (opts?.animationActions && Object.keys(opts.animationActions).length > 0) {
    for (const [slot, val] of Object.entries(opts.animationActions)) {
      const cleanSlot = slot.trim();
      if (!cleanSlot) continue;
      const err = pushRawValue(cleanSlot, val);
      if (err) return { error: err };
    }
  } else if (opts?.animationPresets && opts.animationPresets.length > 0) {
    for (const rawPreset of opts.animationPresets) {
      const preset = normalizeVoxaPresetName(rawPreset);
      const slot = preset === "walk" ? "move" : (preset ?? sanitizeClipName(rawPreset, "action"));
      const err = pushRawValue(slot, rawPreset);
      if (err) return { error: err };
    }
  } else if (opts?.animationPreset !== undefined) {
    const trimmed = opts.animationPreset.trim().toLowerCase();
    if (trimmed === "none" || trimmed === "rig-only" || trimmed === "rig_only") {
      return { plan: { entries: [], uniqueActions: [] } };
    }
    const preset = normalizeVoxaPresetName(opts.animationPreset);
    const slot = preset === "walk" ? "move" : (preset ?? "action");
    const err = pushRawValue(slot, opts.animationPreset);
    if (err) return { error: err };
  } else {
    for (const preset of VOXA_DEFAULT_ANIMATION_PRESETS) {
      rawItems.push({
        slot: preset === "walk" ? "move" : preset,
        kind: "preset",
        value: preset,
      });
    }
  }

  const entries: VoxaResolvedAnimationAction[] = [];
  const uniqueActions: VoxaResolvedAnimationAction[] = [];
  const actionToClip = new Map<string, VoxaResolvedAnimationAction>();
  const usedClipNames = new Set<string>();
  const droppedSlots: string[] = [];

  for (const item of rawItems) {
    const actionKey = `${item.kind}:${item.value}`;
    const existing = actionToClip.get(actionKey);
    if (existing) {
      entries.push({
        slot: item.slot,
        clipName: existing.clipName,
        kind: existing.kind,
        value: existing.value,
      });
      continue;
    }
    if (uniqueActions.length >= VOXA_MAX_ANIMATION_CLIPS) {
      droppedSlots.push(item.slot);
      continue;
    }
    const baseClip =
      item.clipNameHint ??
      canonicalClipNameForSlot(item.slot, item.kind === "preset" ? (item.value as VoxaAnimationPreset) : null);
    let clipName = baseClip;
    let suffix = 2;
    while (usedClipNames.has(clipName)) {
      clipName = `${baseClip.slice(0, 56)}_${suffix++}`;
    }
    usedClipNames.add(clipName);
    const resolved: VoxaResolvedAnimationAction = {
      slot: item.slot,
      clipName,
      kind: item.kind,
      value: item.value,
    };
    actionToClip.set(actionKey, resolved);
    uniqueActions.push(resolved);
    entries.push(resolved);
  }

  const warning =
    droppedSlots.length > 0
      ? `Voxa3D animate_model capped at ${VOXA_MAX_ANIMATION_CLIPS} clips to control credits; kept ${uniqueActions.length} clips and skipped [${droppedSlots.join(", ")}].`
      : undefined;

  return {
    plan: {
      entries,
      uniqueActions,
      ...(warning ? { warning } : {}),
    },
  };
}

function buildJobKeyPrefix(opts: RigModel3dOptions | undefined, baseTaskId: string): string {
  const raw = (opts?.jobId ?? baseTaskId).trim().replace(/[^A-Za-z0-9_-]/g, "_");
  return raw.slice(0, 96) || "voxa_job";
}

function extractModelIdFromTask(task: Record<string, unknown>, secrets: readonly string[]): string | undefined {
  const resultRec = asVoxaRecord(task.result);
  const outputRec = asVoxaRecord(task.output);
  return (
    safeVoxaId(task.model_id, secrets) ??
    safeVoxaId(resultRec?.model_id, secrets) ??
    safeVoxaId(outputRec?.model_id, secrets)
  );
}

function extractRigVersionIdFromTask(task: Record<string, unknown>, secrets: readonly string[]): string | undefined {
  const resultRec = asVoxaRecord(task.result);
  const outputRec = asVoxaRecord(task.output);
  return (
    safeVoxaId(resultRec?.rig_version_id, secrets) ??
    safeVoxaId(outputRec?.rig_version_id, secrets) ??
    safeVoxaId(task.rig_version_id, secrets)
  );
}

function extractModelUrlFromTask(task: Record<string, unknown>): string | undefined {
  const resultRec = asVoxaRecord(task.result);
  const outputRec = asVoxaRecord(task.output);
  const modelUrls = asVoxaRecord(task.model_urls);
  return (
    pickVoxaUrlString(resultRec?.model_url) ??
    pickVoxaUrlString(outputRec?.model_url) ??
    pickVoxaUrlString(modelUrls?.glb) ??
    pickVoxaUrlString(task.model_url)
  );
}

function safeErr(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactMediaProviderText(raw || "Unknown Voxa3D rigging error", secrets);
}

async function callVoxaToolWithTransientRetry(
  cfg: Model3dProviderConfig,
  toolName: string,
  args: Record<string, unknown>,
  opts: {
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal | undefined;
    onProgress?: RigModel3dOptions["onProgress"] | undefined;
  },
): Promise<Record<string, unknown>> {
  const secrets = allVoxaSecrets(cfg);
  for (let retry = 0; ; retry++) {
    opts.signal?.throwIfAborted();
    try {
      const res = await callVoxaMcpTool(cfg, toolName, args, opts.signal);
      if (toolName === "remesh_model" || toolName === "rig_model" || toolName === "animate_model") {
        const taskId = safeVoxaId(res.id ?? res.task_id, secrets);
        if (!taskId) {
          throw new Model3dProviderError(`Voxa3D ${toolName} response missing task id`, {
            category: "protocol",
            confirmedNotExecuted: false,
            retryable: true,
            ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
          });
        }
      }
      return res;
    } catch (err) {
      if (!isRetryableVoxaError(err, opts.signal) || retry >= MAX_TRANSIENT_SUBMIT_RETRIES) {
        throw err;
      }
      if (err instanceof Model3dProviderError && err.waitingForCapacity) {
        opts.onProgress?.({
          status: "pending",
          warning: err.userMessage ?? formatVoxa3dConcurrencyQueueHint(),
        });
      }
      const delayMs = Math.min(20_000, 2_000 * 2 ** retry);
      await opts.sleep(delayMs, opts.signal);
    }
  }
}

async function pollVoxaTaskUntilReady(
  cfg: Model3dProviderConfig,
  taskId: string,
  opts: {
    actionLabel: string;
    phaseMessage?: string;
    requireModelUrl?: boolean;
    requireModelId?: boolean;
    preferModelId?: boolean;
    includeBeta?: boolean;
    pollIntervalMs: number;
    maxPollAttempts: number;
    deadline: number;
    now: () => number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal | undefined;
    onProgress?: RigModel3dOptions["onProgress"] | undefined;
  },
): Promise<{ task: Record<string, unknown>; modelId?: string; rigVersionId?: string; modelUrl?: string }> {
  const secrets = allVoxaSecrets(cfg);
  let consecutiveErrors = 0;

  for (let attempt = 0; attempt < opts.maxPollAttempts && opts.now() <= opts.deadline; attempt++) {
    opts.signal?.throwIfAborted();
    let task: Record<string, unknown>;
    try {
      const getTaskArgs: Record<string, unknown> = opts.includeBeta
        ? { task_id: taskId, include_beta: true }
        : { task_id: taskId };
      task = await callVoxaMcpTool(
        cfg,
        "get_task",
        getTaskArgs,
        opts.signal,
      );
      consecutiveErrors = 0;
    } catch (err) {
      if (isRetryableVoxaError(err, opts.signal) && consecutiveErrors < MAX_TRANSIENT_POLL_RETRIES && opts.now() < opts.deadline) {
        consecutiveErrors += 1;
        await opts.sleep(Math.min(12_000, 2_000 * 2 ** (consecutiveErrors - 1)), opts.signal);
        continue;
      }
      throw err;
    }

    const statusUpper = typeof task.status === "string" ? task.status.trim().toUpperCase() : "";
    const progress = typeof task.progress === "number" && Number.isFinite(task.progress)
      ? Math.max(0, Math.min(100, Math.round(task.progress)))
      : undefined;

    if (statusUpper === "SUCCEEDED" || statusUpper === "COMPLETED") {
      let modelId = extractModelIdFromTask(task, secrets);
      let rigVersionId = extractRigVersionIdFromTask(task, secrets);
      let modelUrl = extractModelUrlFromTask(task);
      if ((opts.requireModelId || opts.preferModelId) && !modelId && !rigVersionId) {
        const restTask = await fetchVoxaRestTaskWithBeta(cfg, taskId, opts.signal);
        if (restTask) {
          modelId = extractModelIdFromTask(restTask, secrets) ?? modelId;
          rigVersionId = extractRigVersionIdFromTask(restTask, secrets) ?? rigVersionId;
          modelUrl = modelUrl ?? extractModelUrlFromTask(restTask);
        }
      }
      const missingUrl = opts.requireModelUrl && !modelUrl;
      const missingId = opts.requireModelId && !modelId && !rigVersionId;
      if ((missingUrl || missingId) && attempt + 1 < opts.maxPollAttempts && opts.now() < opts.deadline) {
        await opts.sleep(Math.min(opts.pollIntervalMs, 1_500), opts.signal);
        continue;
      }
      return {
        task,
        ...(modelId ? { modelId } : {}),
        ...(rigVersionId ? { rigVersionId } : {}),
        ...(modelUrl ? { modelUrl } : {}),
      };
    }

    if (
      statusUpper === "FAILED" ||
      statusUpper === "CANCELED" ||
      statusUpper === "CANCELLED" ||
      statusUpper === "EXPIRED"
    ) {
      const detail = redactMediaProviderText(
        extractMessageFromVoxaErrorRecord(task.task_error ?? task.error, `Voxa3D ${opts.actionLabel} ${statusUpper}`),
        secrets,
      ).slice(0, 400);
      throw new Model3dProviderError(`Voxa3D ${opts.actionLabel} failed (${statusUpper}): ${detail}`, {
        category: "bad_request",
        confirmedNotExecuted: false,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }

    if (opts.phaseMessage) {
      opts.onProgress?.({
        status: statusUpper === "PENDING" || statusUpper === "QUEUED" ? "pending" : "running",
        ...(progress !== undefined ? { progressPct: progress } : {}),
        warning: opts.phaseMessage,
      });
    }

    if (attempt + 1 < opts.maxPollAttempts && opts.now() < opts.deadline) {
      const remaining = opts.deadline - opts.now();
      if (remaining > 0) {
        await opts.sleep(Math.min(opts.pollIntervalMs, remaining), opts.signal);
      }
    }
  }

  throw new Model3dProviderError(`Timed out waiting for Voxa3D ${opts.actionLabel}`, {
    category: "network",
    confirmedNotExecuted: false,
    retryable: true,
    ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
  });
}

async function downloadWithVoxaUrlRefresh(
  cfg: Model3dProviderConfig,
  downloadArtifact: DownloadVoxaArtifactFn,
  params: {
    taskId: string;
    initialUrl?: string | undefined;
    actionLabel: string;
    maxBytes: number;
    pollIntervalMs: number;
    maxPollAttempts: number;
    deadline: number;
    now: () => number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal | undefined;
  },
): Promise<DownloadedModel3dArtifact> {
  let url = params.initialUrl;
  if (!url) {
    const refreshed = await pollVoxaTaskUntilReady(cfg, params.taskId, {
      actionLabel: `${params.actionLabel} refresh`,
      requireModelUrl: true,
      pollIntervalMs: params.pollIntervalMs,
      maxPollAttempts: Math.min(params.maxPollAttempts, 10),
      deadline: params.deadline,
      now: params.now,
      sleep: params.sleep,
      signal: params.signal,
    });
    url = refreshed.modelUrl;
  }
  if (!url) {
    throw new Model3dProviderError(`Voxa3D ${params.actionLabel} did not provide a downloadable GLB URL`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  try {
    return await downloadArtifact(cfg, url, {
      maxBytes: params.maxBytes,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Signed Voxa CDN URLs expire after 1 hour; refresh via get_task once.
    if (/HTTP\s+(?:401|403|404|410)\b/i.test(msg)) {
      const refreshed = await pollVoxaTaskUntilReady(cfg, params.taskId, {
        actionLabel: `${params.actionLabel} URL refresh`,
        requireModelUrl: true,
        includeBeta: false,
        pollIntervalMs: params.pollIntervalMs,
        maxPollAttempts: Math.min(params.maxPollAttempts, 10),
        deadline: params.deadline,
        now: params.now,
        sleep: params.sleep,
        signal: params.signal,
      });
      if (refreshed.modelUrl) {
        return await downloadArtifact(cfg, refreshed.modelUrl, {
          maxBytes: params.maxBytes,
          ...(params.signal ? { signal: params.signal } : {}),
        });
      }
    }
    throw err;
  }
}

function buildSlotClipMap(
  entries: readonly VoxaResolvedAnimationAction[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    out[entry.slot] = entry.clipName;
  }
  return out;
}

/**
 * Voxa3D cloud auto-rigging, >200k-face `remesh_model` guardrail, multi-clip `animate_model`
 * (preset + natural-language prompt), idempotent crash recovery, signed URL refresh,
 * and zero-Blender GLB animation merging with honest fallback.
 */
export async function rigVoxaModel3dTask(
  cfg: Model3dProviderConfig,
  baseTaskId: string,
  downloadArtifact: DownloadVoxaArtifactFn,
  opts?: RigModel3dOptions,
): Promise<RigModel3dResult> {
  const secrets = allVoxaSecrets(cfg);
  const cleanBaseTaskId = safeVoxaId(baseTaskId, secrets);
  if (!cleanBaseTaskId && !opts?.resumeState?.rigTaskId && !opts?.resumeState?.voxaModelId) {
    return { rigged: false, rigFallbackReason: "Invalid Voxa3D task ID for cloud rigging" };
  }

  const parsedPlan = resolveVoxaRequestedAnimations(opts);
  if (parsedPlan.error || !parsedPlan.plan) {
    return { rigged: false, rigFallbackReason: parsedPlan.error ?? "Invalid Voxa3D animation options" };
  }
  const plan = parsedPlan.plan;

  const sleep = opts?.sleepImpl ?? defaultVoxaSleep;
  const now = opts?.nowImpl ?? Date.now;
  const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_VOXA_RIG_POLL_INTERVAL_MS;
  const maxPollAttempts = opts?.maxPollAttempts ?? DEFAULT_VOXA_RIG_MAX_POLLS;
  const deadline = now() + (opts?.maxWaitMs ?? DEFAULT_VOXA_RIG_MAX_WAIT_MS);
  const maxBytes = Math.min(opts?.maxBytes ?? MAX_MODEL3D_FILE_BYTES, MAX_MODEL3D_FILE_BYTES);
  const jobKeyPrefix = buildJobKeyPrefix(opts, cleanBaseTaskId ?? "voxa");

  let voxaModelId = safeVoxaId(opts?.resumeState?.voxaModelId, secrets);
  let voxaRigSourceModelId = safeVoxaId(opts?.resumeState?.voxaRigSourceModelId, secrets);
  let remeshTaskId = safeVoxaId(opts?.resumeState?.voxaRemeshTaskId, secrets);
  let remeshIdempotencyKey = opts?.resumeState?.voxaRemeshIdempotencyKey;
  let remeshTargetFaces = opts?.resumeState?.voxaRemeshTargetFaces;
  let rigIdempotencyKey = opts?.resumeState?.voxaRigIdempotencyKey;
  let rigTaskId = safeVoxaId(opts?.resumeState?.rigTaskId, secrets);
  let voxaRiggedModelId = safeVoxaId(opts?.resumeState?.voxaRiggedModelId, secrets);
  let voxaRigVersionId = safeVoxaId(opts?.resumeState?.voxaRigVersionId, secrets);
  let animationTaskId = safeVoxaId(opts?.resumeState?.animationTaskId, secrets);
  let subtasks: VoxaAnimationSubtaskCheckpoint[] = opts?.resumeState?.voxaAnimationSubtasks
    ? opts.resumeState.voxaAnimationSubtasks.map((s) => ({ ...s }))
    : [];

  const emitCheckpoint = (patch: Partial<MediaJobCheckpoint>) => {
    opts?.onCheckpoint?.(patch);
  };

  try {
    opts?.signal?.throwIfAborted();

    // 1. Probe MCP tools/list unless resuming an already-submitted cloud rig/animate flow
    let canRemesh = true;
    let getTaskSupportsIncludeBeta = false;
    if (!rigTaskId && !remeshTaskId && !voxaRiggedModelId && !rigIdempotencyKey && !remeshIdempotencyKey) {
      const caps = await listVoxaMcpToolCapabilities(cfg, opts?.signal);
      if (caps !== null) {
        const availableTools = caps.tools;
        getTaskSupportsIncludeBeta = caps.getTaskSupportsIncludeBeta;
        if (!availableTools.includes("rig_model")) {
          return {
            rigged: false,
            rigFallbackReason: "Voxa3D MCP tools/list does not expose rig_model; falling back to local auto-rigging",
          };
        }
        if (plan.uniqueActions.length > 0 && !availableTools.includes("animate_model")) {
          return {
            rigged: false,
            rigFallbackReason: "Voxa3D MCP tools/list does not expose animate_model; falling back to local auto-rigging",
          };
        }
        canRemesh = availableTools.includes("remesh_model");
      }
    }

    // 2. Resolve reusable `model_id` via MCP get_task (or REST GET /openapi/v1/tasks/{id}?include_beta=true fallback)
    if (!voxaModelId && cleanBaseTaskId && !rigTaskId && !voxaRiggedModelId) {
      const baseRes = await pollVoxaTaskUntilReady(cfg, cleanBaseTaskId, {
        actionLabel: "get_task",
        requireModelId: true,
        includeBeta: getTaskSupportsIncludeBeta,
        pollIntervalMs,
        maxPollAttempts: Math.min(maxPollAttempts, 10),
        deadline,
        now,
        sleep,
        signal: opts?.signal,
      });
      voxaModelId = baseRes.modelId;
      if (!voxaModelId) {
        return {
          rigged: false,
          rigFallbackReason: "Voxa3D task did not expose a reusable model_id; falling back to local auto-rigging",
        };
      }
      emitCheckpoint({ voxaModelId });
    }

    const runRemeshAndResolveModelId = async (actualFaces?: number): Promise<string> => {
      if (!voxaModelId) {
        throw new Model3dProviderError("Cannot remesh without base model_id", {
          category: "bad_request",
          confirmedNotExecuted: true,
          retryable: false,
        });
      }
      if (!remeshTaskId) {
        remeshIdempotencyKey = remeshIdempotencyKey ?? `${jobKeyPrefix}:remesh`;
        remeshTargetFaces =
          remeshTargetFaces ??
          computeVoxaRemeshTargetFaces({
            targetPolycount: opts?.targetPolycount,
            actualFaces: actualFaces ?? opts?.sourceTriangleCount,
          });
        emitCheckpoint({
          voxaModelId,
          voxaRemeshIdempotencyKey: remeshIdempotencyKey,
          voxaRemeshTargetFaces: remeshTargetFaces,
          rigStage: "remesh_submitting",
        });
        opts?.onProgress?.({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.remeshing });
        const remeshCreated = await callVoxaToolWithTransientRetry(
          cfg,
          "remesh_model",
          {
            model_id: voxaModelId,
            target_faces: remeshTargetFaces,
            texture_resolution: MODEL3D_TARGET_TEXTURE_SIZE,
            idempotency_key: remeshIdempotencyKey,
          },
          { sleep, signal: opts?.signal, onProgress: opts?.onProgress },
        );
        remeshTaskId = safeVoxaId(remeshCreated.id ?? remeshCreated.task_id, secrets);
        if (!remeshTaskId) {
          throw new Model3dProviderError("Voxa3D remesh_model response missing task id", {
            category: "protocol",
            confirmedNotExecuted: false,
            retryable: true,
          });
        }
        emitCheckpoint({
          voxaRemeshTaskId: remeshTaskId,
          rigStage: "remesh_submitted",
        });
      }
      const remeshDone = await pollVoxaTaskUntilReady(cfg, remeshTaskId, {
        actionLabel: "remesh_model",
        phaseMessage: VOXA_3D_PHASE_MESSAGES.remeshing,
        requireModelId: true,
        includeBeta: getTaskSupportsIncludeBeta,
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        now,
        sleep,
        signal: opts?.signal,
        onProgress: opts?.onProgress,
      });
      if (!remeshDone.modelId) {
        throw new Model3dProviderError("Voxa3D remesh_model completed without result.model_id", {
          category: "protocol",
          confirmedNotExecuted: false,
          retryable: false,
        });
      }
      voxaRigSourceModelId = remeshDone.modelId;
      rigIdempotencyKey = `${jobKeyPrefix}:rig:remeshed`;
      emitCheckpoint({
        voxaRigSourceModelId,
        voxaRigIdempotencyKey: rigIdempotencyKey,
        rigStage: "remesh_completed",
      });
      return voxaRigSourceModelId;
    };

    // Resume an in-flight remesh by stage priority (never skip due to pre-existing base voxaRigSourceModelId)
    if (
      !rigTaskId &&
      !voxaRiggedModelId &&
      (opts?.resumeState?.rigStage === "remesh_submitting" ||
        opts?.resumeState?.rigStage === "remesh_submitted")
    ) {
      await runRemeshAndResolveModelId();
    }

    // Proactive triangle-budget preflight BEFORE spending credits on rig_model / animate_model
    // Never skip/override an already in-flight rig_submitting replay that has a persisted rigIdempotencyKey.
    const resumingRigSubmit =
      opts?.resumeState?.rigStage === "rig_submitting" && Boolean(rigIdempotencyKey);
    const needsBudgetPreRemesh =
      !rigTaskId &&
      !voxaRiggedModelId &&
      !resumingRigSubmit &&
      opts?.resumeState?.rigStage !== "remesh_completed" &&
      opts?.sourceTriangleCount !== undefined &&
      opts?.targetPolycount !== undefined &&
      opts.sourceTriangleCount > opts.targetPolycount &&
      (!voxaRigSourceModelId || voxaRigSourceModelId === voxaModelId);
    if (needsBudgetPreRemesh) {
      if (!canRemesh) {
        return {
          rigged: false,
          ...(voxaModelId ? { voxaModelId } : {}),
          rigFallbackReason: `Source model (${opts!.sourceTriangleCount} triangles) exceeds game triangle budget (${opts!.targetPolycount}) and remesh_model is unavailable; falling back to static base`,
        };
      }
      await runRemeshAndResolveModelId(opts!.sourceTriangleCount);
    }

    // 3. Submit & poll rig_model (with automatic 422 >200k faces remesh guardrail)
    let rigModelUrl: string | undefined;
    if (!rigTaskId) {
      let targetModelId = voxaRigSourceModelId ?? voxaModelId;
      if (!targetModelId) {
        return { rigged: false, rigFallbackReason: "Voxa3D model_id unavailable for rig_model" };
      }
      const hasLegacyBaseRigKey =
        Boolean(rigIdempotencyKey) &&
        !rigIdempotencyKey!.includes(":rig:remeshed") &&
        !rigIdempotencyKey!.includes("-post-remesh") &&
        (rigIdempotencyKey === `${jobKeyPrefix}:rig` || rigIdempotencyKey!.endsWith(":rig"));
      if (
        voxaRigSourceModelId &&
        voxaModelId &&
        voxaRigSourceModelId !== voxaModelId &&
        (!rigIdempotencyKey ||
          (opts?.resumeState?.rigStage === "remesh_completed" && hasLegacyBaseRigKey))
      ) {
        if (opts?.resumeState?.rigStage === "remesh_completed" && hasLegacyBaseRigKey) {
          const sourceSuffix = targetModelId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
          rigIdempotencyKey = `${jobKeyPrefix}:rig:remeshed:${sourceSuffix}`.slice(0, 160);
        } else {
          rigIdempotencyKey = `${jobKeyPrefix}:rig:remeshed`;
        }
      } else if (!rigIdempotencyKey) {
        rigIdempotencyKey = `${jobKeyPrefix}:rig`;
      }
      emitCheckpoint({
        ...(voxaModelId ? { voxaModelId } : {}),
        voxaRigSourceModelId: targetModelId,
        voxaRigIdempotencyKey: rigIdempotencyKey,
        rigStage: "rig_submitting",
      });
      opts?.onProgress?.({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.rigging });

      let rigCreated: Record<string, unknown>;
      try {
        rigCreated = await callVoxaToolWithTransientRetry(
          cfg,
          "rig_model",
          {
            model_id: targetModelId,
            idempotency_key: rigIdempotencyKey,
          },
          { sleep, signal: opts?.signal, onProgress: opts?.onProgress },
        );
      } catch (rigErr) {
        const canAutoRemesh =
          isVoxaTooManyFacesError(rigErr) &&
          canRemesh &&
          (!voxaRigSourceModelId || voxaRigSourceModelId === voxaModelId);
        if (!canAutoRemesh) {
          throw rigErr;
        }
        const actualFaces = extractActualFacesFromError(rigErr);
        targetModelId = await runRemeshAndResolveModelId(actualFaces);
        rigIdempotencyKey = `${jobKeyPrefix}:rig:remeshed`;
        emitCheckpoint({
          voxaRigSourceModelId: targetModelId,
          voxaRigIdempotencyKey: rigIdempotencyKey,
          rigStage: "rig_submitting",
        });
        opts?.onProgress?.({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.rigging });
        rigCreated = await callVoxaToolWithTransientRetry(
          cfg,
          "rig_model",
          {
            model_id: targetModelId,
            idempotency_key: rigIdempotencyKey,
          },
          { sleep, signal: opts?.signal, onProgress: opts?.onProgress },
        );
      }

      rigTaskId = safeVoxaId(rigCreated.id ?? rigCreated.task_id, secrets);
      if (!rigTaskId) {
        throw new Model3dProviderError("Voxa3D rig_model response missing task id", {
          category: "protocol",
          confirmedNotExecuted: false,
          retryable: true,
        });
      }
      emitCheckpoint({ rigTaskId, rigStage: "rig_submitted" });
    }

    if (!voxaRiggedModelId && !voxaRigVersionId) {
      const rigDone = await pollVoxaTaskUntilReady(cfg, rigTaskId, {
        actionLabel: "rig_model",
        phaseMessage: VOXA_3D_PHASE_MESSAGES.rigging,
        requireModelUrl: true,
        preferModelId: true,
        includeBeta: getTaskSupportsIncludeBeta,
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        now,
        sleep,
        signal: opts?.signal,
        onProgress: opts?.onProgress,
      });
      voxaRiggedModelId = rigDone.modelId;
      voxaRigVersionId = rigDone.rigVersionId;
      rigModelUrl = rigDone.modelUrl;
      if (!voxaRiggedModelId && !voxaRigVersionId && plan.uniqueActions.length > 0) {
        return {
          rigged: false,
          rigTaskId,
          ...(remeshTaskId ? { remeshTaskId } : {}),
          ...(voxaModelId ? { voxaModelId } : {}),
          rigFallbackReason: "Voxa3D rig_model completed without model_id or rig_version_id",
        };
      }
      emitCheckpoint({
        rigTaskId,
        ...(voxaRiggedModelId ? { voxaRiggedModelId } : {}),
        ...(voxaRigVersionId ? { voxaRigVersionId } : {}),
        rigStage: "rig_completed",
      });
    }

    // Download the rigged base GLB (with automatic 1h signed URL refresh)
    const baseRiggedArtifact = await downloadWithVoxaUrlRefresh(cfg, downloadArtifact, {
      taskId: rigTaskId,
      initialUrl: rigModelUrl,
      actionLabel: "rig_model",
      maxBytes,
      pollIntervalMs,
      maxPollAttempts,
      deadline,
      now,
      sleep,
      signal: opts?.signal,
    });

    // Enforce active game triangle budget on the rigged GLB BEFORE spending credits on animate_model
    const gameTriangleBudget = opts?.maxGameTriangles;
    if (gameTriangleBudget !== undefined && baseRiggedArtifact.bytes.byteLength >= 20) {
      const dv = new DataView(
        baseRiggedArtifact.bytes.buffer,
        baseRiggedArtifact.bytes.byteOffset,
        baseRiggedArtifact.bytes.byteLength,
      );
      if (dv.getUint32(0, true) === 0x46546c67) {
        try {
          const rigBuf = Buffer.from(
            baseRiggedArtifact.bytes.buffer,
            baseRiggedArtifact.bytes.byteOffset,
            baseRiggedArtifact.bytes.byteLength,
          );
          const rigInspect = await inspectGlbBufferAsync(rigBuf, opts?.signal ? { signal: opts.signal } : {});
          if (rigInspect.valid && rigInspect.triangleCount > gameTriangleBudget) {
            return {
              rigged: false,
              rigTaskId,
              ...(remeshTaskId ? { remeshTaskId } : {}),
              ...(voxaModelId ? { voxaModelId } : {}),
              rigFallbackReason: `Cloud-rigged GLB (${rigInspect.triangleCount} triangles) exceeds game triangle-budget (${gameTriangleBudget}); aborted before animate_model and fell back to static base`,
            };
          }
        } catch (err) {
          opts?.signal?.throwIfAborted();
          return {
            rigged: false,
            rigTaskId,
            ...(remeshTaskId ? { remeshTaskId } : {}),
            ...(voxaModelId ? { voxaModelId } : {}),
            rigFallbackReason: `Cloud-rigged GLB failed pre-animation inspection (${safeErr(err, secrets)}); fell back to static base`,
          };
        }
      }
    }

    // Rig-only mode (0 animation clips requested)
    if (plan.uniqueActions.length === 0) {
      emitCheckpoint({
        rigTaskId,
        rigStage: "settled",
        rigSettledResultHash: baseRiggedArtifact.contentHash,
      });
      return {
        rigged: true,
        artifact: baseRiggedArtifact,
        rigTaskId,
        ...(remeshTaskId ? { remeshTaskId } : {}),
        ...(voxaModelId ? { voxaModelId } : {}),
        ...(parsedPlan.plan.warning ? { warning: parsedPlan.plan.warning } : {}),
      };
    }

    // 4. Initialize or reconcile persisted animation subtasks (never re-create submitted/completed tasks!)
    if (subtasks.length === 0) {
      subtasks = plan.uniqueActions.map((act, idx) => ({
        slot: act.slot,
        clipName: act.clipName,
        kind: act.kind,
        value: act.value,
        idempotencyKey: `${jobKeyPrefix}:anim:${idx}:${sanitizeClipName(act.clipName, `clip${idx}`).slice(0, 24)}`,
        status: "pending" as const,
      }));
      emitCheckpoint({
        voxaAnimationSubtasks: subtasks,
        rigStage: "animation_submitting",
      });
    }

    const animDonors: Array<{ clipName: string; bytes: Uint8Array }> = [];
    for (let i = 0; i < subtasks.length; i++) {
      const sub = subtasks[i]!;
      opts?.signal?.throwIfAborted();

      if (!sub.taskId) {
        const sourceArg = voxaRiggedModelId
          ? { model_id: voxaRiggedModelId }
          : { rig_version_id: voxaRigVersionId };
        const actionArg = sub.kind === "preset" ? { preset: sub.value } : { prompt: sub.value };
        emitCheckpoint({
          voxaAnimationSubtasks: subtasks,
          rigStage: "animation_submitting",
        });
        opts?.onProgress?.({ status: "running", warning: VOXA_3D_PHASE_MESSAGES.animating });

        const animCreated = await callVoxaToolWithTransientRetry(
          cfg,
          "animate_model",
          {
            ...sourceArg,
            ...actionArg,
            idempotency_key: sub.idempotencyKey,
          },
          { sleep, signal: opts?.signal, onProgress: opts?.onProgress },
        );
        const createdTaskId = safeVoxaId(animCreated.id ?? animCreated.task_id, secrets);
        if (!createdTaskId) {
          throw new Model3dProviderError(`Voxa3D animate_model (${sub.clipName}) response missing task id`, {
            category: "protocol",
            confirmedNotExecuted: false,
            retryable: true,
          });
        }
        sub.taskId = createdTaskId;
        sub.status = "submitted";
        animationTaskId = createdTaskId;
        emitCheckpoint({
          animationTaskId: createdTaskId,
          voxaAnimationSubtasks: subtasks,
          rigStage: "animation_submitted",
        });
      }

      const animDone = await pollVoxaTaskUntilReady(cfg, sub.taskId, {
        actionLabel: `animate_model(${sub.clipName})`,
        phaseMessage: VOXA_3D_PHASE_MESSAGES.animating,
        requireModelUrl: true,
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        now,
        sleep,
        signal: opts?.signal,
        onProgress: opts?.onProgress,
      });

      const animArtifact = await downloadWithVoxaUrlRefresh(cfg, downloadArtifact, {
        taskId: sub.taskId,
        initialUrl: animDone.modelUrl,
        actionLabel: `animate_model(${sub.clipName})`,
        maxBytes,
        pollIntervalMs,
        maxPollAttempts,
        deadline,
        now,
        sleep,
        signal: opts?.signal,
      });

      sub.status = "completed";
      animationTaskId = sub.taskId;
      emitCheckpoint({
        animationTaskId,
        voxaAnimationSubtasks: subtasks,
      });
      animDonors.push({ clipName: sub.clipName, bytes: animArtifact.bytes });
    }

    // 5. Merge all single-clip animations into the rigged base GLB (zero Blender)
    const clipMap = buildSlotClipMap(plan.entries);
    const lockHorizontalRootMotion =
      opts?.lockHorizontalRootMotion ?? (opts?.animationInPlace !== false);
    const merged = await mergeGlbAnimations({
      baseRiggedBytes: baseRiggedArtifact.bytes,
      donors: animDonors,
      lockHorizontalRootMotion,
      cloudRigMetadata: {
        provider: cfg.providerId ?? "voxa3d",
        rigTaskId,
        ...(voxaRigVersionId ? { rigVersionId: voxaRigVersionId } : {}),
        clipMap,
      },
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    const mergedBuffer = Buffer.from(merged.bytes.buffer, merged.bytes.byteOffset, merged.bytes.byteLength);
    const inspection = await inspectGlbBufferAsync(mergedBuffer, opts?.signal ? { signal: opts.signal } : {});
    if (
      !inspection.valid ||
      !inspection.selfContained ||
      !inspection.hasSkinningAttributes ||
      inspection.unsupportedSkinningInfluences ||
      (inspection.playableAnimationCount ?? 0) !== animDonors.length
    ) {
      throw new Error("Merged Voxa3D rigged GLB failed skinning/animation verification");
    }

    const contentHash = sha256Hex(merged.bytes);
    if (
      opts?.resumeState?.rigSettledResultHash &&
      opts.resumeState.rigSettledResultHash !== contentHash
    ) {
      throw new Error("The merged Voxa3D GLB changed after the rigging artifact was recorded");
    }

    const settledArtifact: DownloadedModel3dArtifact = {
      bytes: merged.bytes,
      mediaType: "model/gltf-binary",
      contentHash,
    };

    emitCheckpoint({
      rigTaskId,
      ...(animationTaskId ? { animationTaskId } : {}),
      voxaAnimationSubtasks: subtasks,
      rigStage: "animation_completed",
      rigSettledResultHash: contentHash,
    });

    return {
      rigged: true,
      artifact: settledArtifact,
      rigTaskId,
      ...(animationTaskId ? { animationTaskId } : {}),
      ...(remeshTaskId ? { remeshTaskId } : {}),
      ...(voxaModelId ? { voxaModelId } : {}),
      animationClipMap: clipMap,
      appliedActions: plan.uniqueActions.map((a) => `${a.kind}:${a.value}`),
      animationPresetApplied: `voxa3d:${plan.uniqueActions.map((a) => a.clipName).join(",")}`,
      ...(plan.warning ? { warning: safeErr(plan.warning, secrets) } : {}),
    };
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      const msg = safeErr(err, secrets);
      const abortErr = new Error(msg);
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const hasPersistedVoxaState = Boolean(
      rigTaskId ||
      remeshTaskId ||
      animationTaskId ||
      rigIdempotencyKey ||
      remeshIdempotencyKey ||
      subtasks.length > 0,
    );
    if (opts?.rethrowTransientAfterSubmit && hasPersistedVoxaState && isRetryableVoxaError(err, opts.signal)) {
      throw new Model3dProviderError(safeErr(err, secrets), {
        category: "network",
        confirmedNotExecuted: false,
        retryable: true,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    return {
      rigged: false,
      ...(rigTaskId ? { rigTaskId } : {}),
      ...(animationTaskId ? { animationTaskId } : {}),
      ...(remeshTaskId ? { remeshTaskId } : {}),
      ...(voxaModelId ? { voxaModelId } : {}),
      rigFallbackReason: safeErr(err, secrets),
    };
  }
}
