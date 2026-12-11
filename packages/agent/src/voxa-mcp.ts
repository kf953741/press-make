import {
  composeModel3dPromptForProfile,
  MAX_VOXA_PROMPT_CHARS,
  MAX_WORKBENCH_MODEL3D_PROMPT_CHARS,
  MODEL3D_STANDARD_POLYCOUNT,
  Model3dGenerationRequestSchema,
  Model3dJobPollResultSchema,
  VOXA_HUMANOID_POSE_PROMPT_VERSION,
  type Model3dGenerationRequest,
  type Model3dJobPollResult,
} from "@pressmake/protocol";
import { sniffImageMediaType } from "./codex/images.js";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import { normalizeMediaProviderBaseUrl, redactMediaProviderText } from "./media-network.js";
import {
  Model3dProviderError,
  type Model3dProviderConfig,
  type Model3dSubmitResult,
} from "./model3d-shared.js";

export const DEFAULT_VOXA_MCP_URL = "https://voxa3d.ai/mcp";
export const DEFAULT_VOXA_MODEL = "textured";
export const DEFAULT_VOXA_MAX_WAIT_MS = 900_000;
export const DEFAULT_VOXA_EXPORT_POLYCOUNT = MODEL3D_STANDARD_POLYCOUNT;
export const DEFAULT_VOXA_EXPORT_MAX_WAIT_MS = 600_000;
export const VOXA_MAX_CONCURRENT_TASKS = 2;
export const VOXA_VEHICLE_ARTICULATION_PROMPT_VERSION = "vehicle-articulation-v1";
export const MAX_VOXA_VEHICLE_PROMPT_CHARS = MAX_WORKBENCH_MODEL3D_PROMPT_CHARS;
export const CANONICAL_ARTICULATED_VEHICLE_CLAUSE =
  "Separate chassis body and four detached wheels (Wheel_FL, Wheel_FR, Wheel_RL, Wheel_RR) with clear gaps from wheel arches, each wheel centered on its local rotation pivot, front facing -Z and rear +Z, stationary brake calipers inside hubs.";

export type Voxa3dTaskPhase = "queued" | "generating" | "remeshing" | "rigging" | "animating" | "exporting";

export const VOXA_3D_PHASE_MESSAGES: Readonly<Record<Voxa3dTaskPhase, string>> = {
  queued: "排队等待空位，请稍候（最多同时生成 2 个 3D 模型）",
  generating: "正在建模与贴图",
  remeshing: "正在优化模型面数",
  rigging: "正在自动绑定骨骼",
  animating: "正在生成角色动作",
  exporting: "正在导出模型",
};

export interface Voxa3dFriendlyStatus {
  readonly phase: Voxa3dTaskPhase;
  readonly label: string;
  readonly hint: string;
}

export function formatVoxa3dConcurrencyQueueHint(maxConcurrent = VOXA_MAX_CONCURRENT_TASKS): string {
  return `当前 3D 生成通道已满（最多同时处理 ${maxConcurrent} 个任务），正在排队等待空位，请稍候`;
}

export function isVoxaConcurrencyLimitError(input: unknown): boolean {
  if (input instanceof Model3dProviderError) {
    return (
      input.waitingForCapacity ||
      (input.httpStatus === 429 &&
        /no_more_concurrent_tasks|concurrency_limit/i.test(`${input.providerErrorCode ?? ""} ${input.message}`))
    );
  }
  const text = typeof input === "string" ? input : input instanceof Error ? input.message : "";
  return /no_more_concurrent_tasks|concurrency_limit|active-task limit|当前 3D 生成通道已满/i.test(text);
}

export function resolveVoxa3dFriendlyStatus(params: {
  status?: string;
  progressPct?: number;
  warning?: string;
  hasExportStarted?: boolean;
  waitingForCapacity?: boolean;
  errorMessage?: string;
}): Voxa3dFriendlyStatus {
  if (params.waitingForCapacity || isVoxaConcurrencyLimitError(params.errorMessage ?? params.warning)) {
    return {
      phase: "queued",
      label: "排队等待空位",
      hint: formatVoxa3dConcurrencyQueueHint(),
    };
  }
  const warningText = (params.warning ?? "").trim();
  const pct = typeof params.progressPct === "number" && Number.isFinite(params.progressPct)
    ? ` (${Math.max(0, Math.min(100, Math.round(params.progressPct)))}%)`
    : "";
  if (/正在优化模型面数|remesh_model/i.test(warningText)) {
    return {
      phase: "remeshing",
      label: "正在优化模型面数",
      hint: `正在优化模型面数${pct}`,
    };
  }
  if (/正在自动绑定骨骼|rig_model/i.test(warningText)) {
    return {
      phase: "rigging",
      label: "正在自动绑定骨骼",
      hint: `正在自动绑定骨骼${pct}`,
    };
  }
  if (/正在生成角色动作|animate_model/i.test(warningText)) {
    return {
      phase: "animating",
      label: "正在生成角色动作",
      hint: `正在生成角色动作${pct}`,
    };
  }
  if (
    params.hasExportStarted ||
    /正在导出|get_export|create_export|optimized export/i.test(warningText)
  ) {
    return {
      phase: "exporting",
      label: "正在导出模型",
      hint: `正在导出模型${pct}，即将完成`,
    };
  }
  const statusLower = (params.status ?? "").trim().toLowerCase();
  if (statusLower === "pending" || statusLower === "queued" || /排队/.test(warningText)) {
    return {
      phase: "queued",
      label: "排队等待空位",
      hint: VOXA_3D_PHASE_MESSAGES.queued,
    };
  }
  return {
    phase: "generating",
    label: "正在建模与贴图",
    hint: `正在建模与贴图${pct}`,
  };
}

const VOXA_MODES = new Set(["textured", "mesh", "lowpoly"] as const);
type Voxa3dMode = "textured" | "mesh" | "lowpoly";

const VOXA_EXPORT_POLYCOUNT_TIERS = [5000, 10000, 20000, 50000, 100000, 200000] as const;
const MAX_VOXA_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_EXPORT_POLL_INTERVAL_MS = 2_500;
const DEFAULT_EXPORT_MAX_POLLS = 24;

let nextRpcId = 1;

export interface VoxaMcpConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  endpointUrl: string;
  toolCount?: number;
  tools?: string[];
  balanceSummary?: string;
  errorMessage?: string;
}

export interface PollVoxaMcpOptions {
  model?: string;
  targetPolycount?: number;
  /**
   * Legacy opt-in for Voxa cloud `create_export`. Defaults to `false` so tasks download the watertight
   * `task.model_urls.glb` directly and run PressMake's zero-Blender local WASM optimizer instead.
   */
  useCloudExport?: boolean;
  waitSeconds?: number;
  exportPollIntervalMs?: number;
  exportMaxPolls?: number;
  exportStartedAtMs?: number;
  exportMaxWaitMs?: number;
  existingExportId?: string;
  existingExportFallbackReason?: string;
  beforeExportCreate?: () => boolean;
  onExportCreated?: (info: { exportId: string; targetPolycount: number; textureSize?: number }) => void;
  onExportFallback?: (reason: string) => void;
  onModelId?: (modelId: string) => void;
  nowImpl?: () => number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

type VoxaExportResolution =
  | {
      readonly state: "ready";
      readonly url: string;
      readonly exportId?: string;
    }
  | {
      readonly state: "pending";
      readonly exportId: string;
      readonly exportStatus: string;
      readonly exportProgressPct?: number;
      readonly warning?: string;
    }
  | {
      readonly state: "fallback";
      readonly reason: string;
      readonly exportId?: string;
    };

function isRetryableExportError(err: unknown): boolean {
  if (err instanceof Model3dProviderError) return err.retryable;
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    return /timeout|timed out|econnreset|etimedout|eai_again|enotfound|fetch failed|network|socket|502|503|504|429/i.test(
      `${err.name} ${err.message}`,
    );
  }
  return false;
}

export function asVoxaRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const asRecord = asVoxaRecord;

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function defaultVoxaSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
const defaultSleep = defaultVoxaSleep;

export function allVoxaSecrets(cfg: Pick<Model3dProviderConfig, "apiKey" | "diagnosticSecrets">): string[] {
  return [...(cfg.apiKey ? [cfg.apiKey] : []), ...(cfg.diagnosticSecrets ?? [])];
}
const allSecrets = allVoxaSecrets;

function normalizeVoxaEndpoint(rawUrl?: string): string {
  try {
    return normalizeMediaProviderBaseUrl(rawUrl?.trim() || DEFAULT_VOXA_MCP_URL);
  } catch {
    throw new Model3dProviderError(
      "Voxa3D MCP URL must use HTTPS or loopback HTTP and contain no credentials, query or fragment",
      { category: "bad_request", confirmedNotExecuted: true, retryable: false },
    );
  }
}

function resolveVoxaAuthHeader(
  endpointUrl: string,
  apiKey: string | undefined,
): Record<string, string> {
  const trimmedKey = apiKey?.trim() ?? "";
  if (!trimmedKey) {
    if (isLoopbackBaseUrl(endpointUrl)) return {};
    throw new Model3dProviderError("Missing API key for Voxa3D MCP", {
      category: "auth",
      confirmedNotExecuted: true,
      retryable: false,
    });
  }
  return { Authorization: `Bearer ${trimmedKey}` };
}

export function safeVoxaId(value: unknown, secrets: readonly string[]): string | undefined {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && redactMediaProviderText(id, secrets) === id
    ? id
    : undefined;
}

export function pickVoxaUrlString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}
const pickUrlString = pickVoxaUrlString;

function clampProgressPct(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function snapVoxaExportPolycount(targetPolycount: number): number {
  const clamped = Math.max(VOXA_EXPORT_POLYCOUNT_TIERS[0], Math.round(targetPolycount));
  for (const tier of VOXA_EXPORT_POLYCOUNT_TIERS) {
    if (clamped <= tier) return tier;
  }
  return 200000;
}

export function resolveVoxaMode(rawModel: string | undefined, texture: boolean): Voxa3dMode {
  const normalized = rawModel?.trim().toLowerCase() ?? DEFAULT_VOXA_MODEL;
  if (normalized === "lowpoly_textured") {
    // Deprecated in Voxa3D MCP (returns 503 feature_disabled); gracefully fall back to textured/mesh.
    return texture ? DEFAULT_VOXA_MODEL : "mesh";
  }
  const base: Voxa3dMode = VOXA_MODES.has(normalized as Voxa3dMode)
    ? (normalized as Voxa3dMode)
    : DEFAULT_VOXA_MODEL;
  if (!texture && base === "textured") {
    return "mesh";
  }
  return base;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

function parseSseOrJson(rawBody: string, contentType: string, requestId: number): unknown {
  const trimmed = rawBody.trim();
  if (!trimmed) return undefined;
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (asRecord(parsed)?.id === requestId) return parsed;
    } catch {
      // ignore non-JSON SSE keepalives
    }
  }
  return undefined;
}

export function extractMessageFromVoxaErrorRecord(errObj: unknown, fallback: string): string {
  const rec = asRecord(errObj);
  if (!rec) return typeof errObj === "string" && errObj.trim() ? errObj.trim() : fallback;
  const parts: string[] = [];
  if (typeof rec.code === "string" && rec.code.trim()) parts.push(rec.code.trim());
  if (typeof rec.message === "string" && rec.message.trim()) parts.push(rec.message.trim());
  return parts.length > 0 ? parts.join(": ") : fallback;
}
const extractMessageFromErrorRecord = extractMessageFromVoxaErrorRecord;

function throwVoxaHttpStatusError(
  status: number,
  detail: string,
  operation: string,
  apiKey?: string,
  errorCode?: unknown,
  errorDetails?: Record<string, unknown>,
): never {
  const normalizedCode = typeof errorCode === "string" && errorCode.trim() ? errorCode.trim() : undefined;
  const extraOpts = {
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(normalizedCode ? { providerErrorCode: normalizedCode } : {}),
    ...(errorDetails ? { errorDetails } : {}),
  };
  if (status === 401 || status === 403) {
    throw new Model3dProviderError(`Voxa3D MCP ${operation} authentication failed (${status}): ${detail}`, {
      category: "auth",
      confirmedNotExecuted: true,
      retryable: false,
      httpStatus: status,
      ...extraOpts,
    });
  }
  if (status === 429) {
    const isDailyQuota = normalizedCode === "daily_quota_exceeded";
    const waitingForCapacity =
      normalizedCode === "no_more_concurrent_tasks" || normalizedCode === "concurrency_limit";
    throw new Model3dProviderError(`Voxa3D MCP ${operation} rate-limited (${status}): ${detail}`, {
      category: "rate_limit",
      confirmedNotExecuted: true,
      retryable: !isDailyQuota,
      waitingForCapacity,
      userMessage: isDailyQuota
        ? "今日 3D 生成配额已达上限"
        : waitingForCapacity
          ? formatVoxa3dConcurrencyQueueHint()
          : "当前 3D 生成请求较频繁，正在稍候重试",
      httpStatus: status,
      ...extraOpts,
    });
  }
  if (status === 400 || status === 402 || status === 404 || status === 409 || status === 413 || status === 422) {
    throw new Model3dProviderError(`Voxa3D MCP ${operation} rejected (${status}): ${detail}`, {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      httpStatus: status,
      ...extraOpts,
    });
  }
  throw new Model3dProviderError(`Voxa3D MCP ${operation} server error (${status}): ${detail}`, {
    category: "server",
    confirmedNotExecuted: status === 503 && normalizedCode === "service_maintenance",
    retryable: (status >= 500 || status === 408) && normalizedCode !== "feature_disabled",
    httpStatus: status,
    ...extraOpts,
  });
}

async function callVoxaMcpRpc(
  cfg: Model3dProviderConfig,
  method: string,
  params: Record<string, unknown>,
  operation: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const endpointUrl = normalizeVoxaEndpoint(cfg.baseUrl);
  const authHeaders = resolveVoxaAuthHeader(endpointUrl, cfg.apiKey);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const secrets = allSecrets(cfg);
  const id = nextRpcId++;

  let response: Response;
  try {
    response = await fetchFn(endpointUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
      signal: combineSignal(signal, timeoutMs),
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    throw new Model3dProviderError(
      `Voxa3D MCP ${operation} network error: ${err instanceof Error ? err.message : String(err)}`,
      {
        category: "network",
        confirmedNotExecuted: false,
        retryable: !isAbort,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
        cause: err,
      },
    );
  }

  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    throw new Model3dProviderError(`Voxa3D MCP ${operation} refused an HTTP redirect`, {
      category: "protocol", confirmedNotExecuted: false, retryable: false, httpStatus: response.status,
    });
  }

  let rawBody = "";
  try {
    rawBody = await readBoundedText(response, MAX_JSON_RESPONSE_BYTES);
  } catch (err) {
    throw new Model3dProviderError(
      `Voxa3D MCP ${operation} response read failed: ${err instanceof Error ? err.message : String(err)}`,
      {
        category: "network",
        confirmedNotExecuted: false,
        retryable: true,
        httpStatus: response.status,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
        cause: err,
      },
    );
  }

  const parsed = parseSseOrJson(rawBody, response.headers.get("content-type") ?? "", id);
  const root = asRecord(parsed);

  if (!response.ok) {
    const error = root?.error ?? root;
    const errorRec = asRecord(error);
    const detail = redactMediaProviderText(
      extractMessageFromErrorRecord(error, rawBody.trim() || `HTTP ${response.status}`),
      secrets,
    ).slice(0, 400);
    throwVoxaHttpStatusError(
      response.status,
      detail,
      operation,
      cfg.apiKey,
      errorRec?.code,
      asRecord(errorRec?.details),
    );
  }

  if (!root) {
    throw new Model3dProviderError(`Voxa3D MCP ${operation} returned non-JSON response`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: true,
      httpStatus: response.status,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  if (root.id !== id) {
    throw new Model3dProviderError(`Voxa3D MCP ${operation} received a mismatched JSON-RPC response ID`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: true,
      httpStatus: response.status,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  const rpcErr = asRecord(root.error);
  if (rpcErr) {
    const code = typeof rpcErr.code === "number" ? rpcErr.code : undefined;
    const msg = redactMediaProviderText(
      typeof rpcErr.message === "string" ? rpcErr.message : "MCP JSON-RPC error",
      secrets,
    ).slice(0, 400);
    const confirmedPreExec = code === -32600 || code === -32601 || code === -32602;
    throw new Model3dProviderError(`Voxa3D MCP ${operation} protocol error: ${msg}`, {
      category: confirmedPreExec ? "bad_request" : "protocol",
      confirmedNotExecuted: confirmedPreExec,
      retryable: false,
      httpStatus: response.status,
      ...(code !== undefined ? { providerCode: code } : {}),
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  const result = asRecord(root.result);
  if (!result) {
    throw new Model3dProviderError(`Voxa3D MCP ${operation} missing JSON-RPC result`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: true,
      httpStatus: response.status,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  return result;
}

function extractToolPayload(result: Record<string, unknown>): Record<string, unknown> | undefined {
  const structured = asRecord(result.structuredContent);
  if (structured) return structured;
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    const rec = asRecord(item);
    if (typeof rec?.text === "string" && rec.text.trim()) {
      try {
        const parsed = JSON.parse(rec.text);
        const obj = asRecord(parsed);
        if (obj) return obj;
      } catch {
        // non-JSON text fallback
      }
    }
  }
  return undefined;
}

export async function callVoxaMcpTool(
  cfg: Model3dProviderConfig,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const result = await callVoxaMcpRpc(
    cfg,
    "tools/call",
    { name: toolName, arguments: args },
    `tool ${toolName}`,
    signal,
  );
  const secrets = allSecrets(cfg);
  const payload = extractToolPayload(result);

  if (result.isError === true) {
    const httpStatus = typeof payload?.http_status === "number" ? payload.http_status : undefined;
    const errRec = asRecord(payload?.error) ?? payload;
    const errType = typeof errRec?.type === "string" ? errRec.type : "";
    const errCode = typeof errRec?.code === "string" ? errRec.code : undefined;
    const errDetails = asRecord(errRec?.details) ?? asRecord(payload?.details);
    const textFallback = Array.isArray(result.content)
      ? result.content
          .map((item) => {
            const rec = asRecord(item);
            return typeof rec?.text === "string" ? rec.text : "";
          })
          .filter(Boolean)
          .join(" ")
      : "";
    const detail = redactMediaProviderText(
      extractMessageFromErrorRecord(errRec ?? payload, textFallback || `Voxa3D tool "${toolName}" failed`),
      secrets,
    ).slice(0, 400);

    if (errCode === "feature_disabled") {
      throw new Model3dProviderError(`Voxa3D MCP ${toolName} feature unavailable: ${detail}`, {
        category: "server", confirmedNotExecuted: false, retryable: false,
        providerErrorCode: "feature_disabled",
        ...(errDetails ? { errorDetails: errDetails } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    if (errType === "request_error") {
      throw new Model3dProviderError(`Voxa3D MCP ${toolName} uncertain error: ${detail}`, {
        category: "server",
        confirmedNotExecuted: false,
        retryable: true,
        ...(errCode ? { providerErrorCode: errCode } : {}),
        ...(errDetails ? { errorDetails: errDetails } : {}),
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    if (httpStatus !== undefined) {
      throwVoxaHttpStatusError(httpStatus, detail, toolName, cfg.apiKey, errCode, errDetails);
    }
    const isInputReject =
      errType === "invalid_request_error" ||
      errCode === "missing_parameter" ||
      errCode === "invalid_parameter" ||
      errCode === "file_too_large";
    throw new Model3dProviderError(`Voxa3D MCP ${toolName} failed: ${detail}`, {
      category: isInputReject ? "bad_request" : "server",
      confirmedNotExecuted: isInputReject,
      retryable: !isInputReject,
      ...(errCode ? { providerErrorCode: errCode } : {}),
      ...(errDetails ? { errorDetails: errDetails } : {}),
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  if (!payload) {
    throw new Model3dProviderError(`Voxa3D MCP ${toolName} returned empty payload`, {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: true,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  return payload;
}

export interface VoxaMcpToolCapabilities {
  readonly tools: string[];
  readonly getTaskSupportsIncludeBeta: boolean;
}

export async function listVoxaMcpToolCapabilities(
  cfg: Model3dProviderConfig,
  signal?: AbortSignal,
): Promise<VoxaMcpToolCapabilities | null> {
  try {
    const listRes = await callVoxaMcpRpc(cfg, "tools/list", {}, "tools/list", signal);
    const rawTools = Array.isArray(listRes.tools) ? listRes.tools : [];
    const tools: string[] = [];
    let getTaskSupportsIncludeBeta = false;
    for (const item of rawTools) {
      const rec = asRecord(item);
      const name = typeof rec?.name === "string" ? rec.name : "";
      if (!name) continue;
      tools.push(name);
      if (name === "get_task") {
        const schema = asRecord(rec?.inputSchema);
        const props = asRecord(schema?.properties);
        if (props && Object.prototype.hasOwnProperty.call(props, "include_beta")) {
          getTaskSupportsIncludeBeta = true;
        }
      }
    }
    return { tools, getTaskSupportsIncludeBeta };
  } catch (err) {
    if (err instanceof Model3dProviderError && err.providerCode === -32601) {
      return null;
    }
    throw err;
  }
}

export async function listVoxaMcpTools(
  cfg: Model3dProviderConfig,
  signal?: AbortSignal,
): Promise<string[] | null> {
  const caps = await listVoxaMcpToolCapabilities(cfg, signal);
  return caps ? caps.tools : null;
}

export function resolveVoxaRestTaskUrl(baseUrl: string | undefined, taskId: string): string {
  const endpointUrl = normalizeVoxaEndpoint(baseUrl);
  const parsed = new URL(endpointUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const prefix = cleanPath.endsWith("/mcp") ? cleanPath.slice(0, -"/mcp".length) : "";
  parsed.pathname = `${prefix}/openapi/v1/tasks/${encodeURIComponent(taskId)}`;
  parsed.search = "?include_beta=true";
  parsed.hash = "";
  return parsed.toString();
}

export async function fetchVoxaRestTaskWithBeta(
  cfg: Model3dProviderConfig,
  taskId: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const secrets = allSecrets(cfg);
  const cleanId = safeVoxaId(taskId, secrets);
  if (!cleanId) return undefined;
  const endpointUrl = normalizeVoxaEndpoint(cfg.baseUrl);
  const authHeaders = resolveVoxaAuthHeader(endpointUrl, cfg.apiKey);
  const restUrl = resolveVoxaRestTaskUrl(cfg.baseUrl, cleanId);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  let response: Response;
  try {
    response = await fetchFn(restUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        ...authHeaders,
        Accept: "application/json",
      },
      signal: combineSignal(signal, timeoutMs),
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    return undefined;
  }

  if (response.redirected || !response.ok) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }

  try {
    const rawBody = await readBoundedText(response, MAX_JSON_RESPONSE_BYTES);
    const parsed: unknown = JSON.parse(rawBody);
    const root = asRecord(parsed);
    if (!root) return undefined;
    return asRecord(root.data) ?? root;
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    return undefined;
  }
}

export async function testVoxaMcpConnection(
  cfg: Model3dProviderConfig,
  signal?: AbortSignal,
): Promise<VoxaMcpConnectionTestResult> {
  const started = Date.now();
  const endpointUrl = normalizeVoxaEndpoint(cfg.baseUrl);
  try {
    const listRes = await callVoxaMcpRpc(cfg, "tools/list", {}, "tools/list", signal);
    const rawTools = Array.isArray(listRes.tools) ? listRes.tools : [];
    const tools = rawTools
      .map((item) => {
        const rec = asRecord(item);
        return typeof rec?.name === "string" ? rec.name : "";
      })
      .filter(Boolean);
    if (!tools.includes("text_to_3d") || !tools.includes("get_task")) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        endpointUrl,
        toolCount: tools.length,
        tools,
        errorMessage: "MCP 服务已响应，但未发现 Voxa3D 所需的 text_to_3d / get_task 工具。",
      };
    }

    let balanceSummary: string | undefined;
    if (tools.includes("get_balance")) {
      try {
        const bal = await callVoxaMcpTool(cfg, "get_balance", {}, signal);
        const credits =
          typeof bal.balance_exact === "number" || typeof bal.balance_exact === "string"
            ? String(bal.balance_exact)
            : typeof bal.credits === "number" || typeof bal.credits === "string"
              ? String(bal.credits)
              : undefined;
        if (credits !== undefined) {
          balanceSummary = `余额 ${credits} 积分`;
        }
      } catch {
        // Optional balance probe; tools/list already validated auth and MCP availability
      }
    }

    return {
      ok: true,
      latencyMs: Date.now() - started,
      endpointUrl,
      toolCount: tools.length,
      tools,
      ...(balanceSummary ? { balanceSummary } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      endpointUrl,
      errorMessage: redactMediaProviderText(
        err instanceof Error ? err.message : String(err),
        allSecrets(cfg),
      ),
    };
  }
}

function mediaTypeToFileName(mediaType: string): string {
  if (mediaType === "image/jpeg") return "reference.jpg";
  if (mediaType === "image/webp") return "reference.webp";
  return "reference.png";
}

export interface ComposeVoxaVehiclePromptResult {
  readonly prompt: string;
  readonly vehicleClauseApplied: boolean;
  readonly vehiclePromptVersion?: string;
  readonly truncatedBasePrompt: boolean;
  readonly codeUnits: number;
}

function trimVehicleBaseAtBoundary(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  const slice = text.slice(0, end).trimEnd();
  const lastSep = Math.max(
    slice.lastIndexOf(" "),
    slice.lastIndexOf(","),
    slice.lastIndexOf("，"),
    slice.lastIndexOf(";"),
  );
  if (lastSep >= Math.floor(end * 0.7)) {
    return slice.slice(0, lastSep).replace(/[,;，；\s]+$/, "");
  }
  return slice.replace(/[,;，；\s]+$/, "");
}

/**
 * Composes an articulated-vehicle prompt for Voxa3D while reserving the full structural clause
 * (independent 4 wheels, chassis, local rotation pivots, front/rear orientation, stationary calipers)
 * inside the strict 1,024 UTF-16 character budget.
 */
export function composeVoxaArticulatedVehiclePrompt(input: {
  prompt: string;
  maxChars?: number;
}): ComposeVoxaVehiclePromptResult {
  const maxChars = input.maxChars ?? MAX_VOXA_VEHICLE_PROMPT_CHARS;
  const clause = CANONICAL_ARTICULATED_VEHICLE_CLAUSE;
  if (!Number.isSafeInteger(maxChars) || maxChars < clause.length) {
    throw new RangeError("Voxa vehicle prompt budget cannot contain the full articulated-vehicle clause");
  }
  const base = input.prompt
    .replaceAll(clause, " ")
    .replace(/\s+/g, " ")
    .trim();
  const baseBudget = Math.max(0, maxChars - clause.length - 1);
  let chosenBase = base;
  let truncatedBasePrompt = false;
  if (chosenBase.length > baseBudget) {
    chosenBase = trimVehicleBaseAtBoundary(chosenBase, baseBudget);
    truncatedBasePrompt = true;
  }
  const finalPrompt = chosenBase.length > 0 ? `${chosenBase} ${clause}` : clause;
  return {
    prompt: finalPrompt,
    vehicleClauseApplied: true,
    vehiclePromptVersion: VOXA_VEHICLE_ARTICULATION_PROMPT_VERSION,
    truncatedBasePrompt,
    codeUnits: finalPrompt.length,
  };
}

export function prepareVoxaVehicleRequest(req: Model3dGenerationRequest): Model3dGenerationRequest {
  if (req.assetProfile !== "articulated-vehicle") return req;
  const composed = composeVoxaArticulatedVehiclePrompt({
    prompt: req.prompt,
    maxChars: MAX_VOXA_VEHICLE_PROMPT_CHARS,
  });
  return {
    ...req,
    prompt: composed.prompt,
  };
}

export function prepareVoxaHumanoidTextRequest(
  req: Model3dGenerationRequest,
  opts?: { poseEncodingVersion?: string },
): Model3dGenerationRequest {
  if (req.mode !== "text-to-3d" || req.assetProfile !== "animated-humanoid") return req;
  const composed = composeModel3dPromptForProfile({
    prompt: req.prompt, mode: req.mode, assetProfile: req.assetProfile,
    ...(req.posePreset ? { posePreset: req.posePreset } : {}),
    ...(opts?.poseEncodingVersion ? { poseEncodingVersion: opts.poseEncodingVersion } : {}),
  });
  if (composed.conflicts.length || composed.truncatedBasePrompt) {
    const message = composed.conflicts.length
      ? "Voxa3D humanoid text generation requires the selected A-pose or T-pose and empty hands. Describe the character and separate gear without the conflicting pose or held weapon."
      : "Shorten the Voxa3D humanoid appearance and gear description to leave room for the full pose clause within 600 UTF-16 code units.";
    throw new Model3dProviderError(message, { category: "bad_request", confirmedNotExecuted: true, retryable: false });
  }
  return {
    ...req,
    prompt: composed.prompt,
    posePreset: composed.posePreset ?? "t-pose",
    poseEncodingVersion: composed.poseEncodingVersion ?? opts?.poseEncodingVersion ?? VOXA_HUMANOID_POSE_PROMPT_VERSION,
  };
}

export async function submitVoxaMcpModel3dJob(
  cfg: Model3dProviderConfig,
  rawRequest: Model3dGenerationRequest,
  signal?: AbortSignal,
  promptMode: "compose" | "claimed" = "compose",
): Promise<Model3dSubmitResult> {
  const req = Model3dGenerationRequestSchema.parse(rawRequest);
  const secrets = allSecrets(cfg);
  const provider = cfg.providerId ?? "voxa3d";
  const mode = resolveVoxaMode(req.modelId ?? cfg.model, req.texture);
  const faceCount =
    mode === "lowpoly"
      ? Math.max(48, Math.min(20_000, Math.round(req.targetPolycount ?? DEFAULT_VOXA_EXPORT_POLYCOUNT)))
      : undefined;

  if (req.mode === "image-to-3d") {
    if (!req.referenceImage) {
      throw new Model3dProviderError("Voxa3D image-to-3d requires a referenceImage", {
        category: "bad_request",
        confirmedNotExecuted: true,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    const rawBytes = Buffer.from(req.referenceImage.bytesBase64, "base64");
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_VOXA_IMAGE_BYTES) {
      throw new Model3dProviderError(
        `Voxa3D reference image must be between 1 byte and ${MAX_VOXA_IMAGE_BYTES} bytes`,
        {
          category: "bad_request",
          confirmedNotExecuted: true,
          retryable: false,
          ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
        },
      );
    }
    const detectedType = sniffImageMediaType(rawBytes);
    if (!detectedType) {
      throw new Model3dProviderError("Voxa3D reference image must be a valid PNG, JPEG, or WebP", {
        category: "bad_request",
        confirmedNotExecuted: true,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    const upload = await callVoxaMcpTool(
      cfg,
      "upload_image",
      {
        image_base64: rawBytes.toString("base64"),
        file_name: mediaTypeToFileName(detectedType),
      },
      signal,
    );
    const imageId = safeVoxaId(upload.id ?? upload.image_id, secrets);
    if (!imageId) {
      throw new Model3dProviderError("Voxa3D upload_image response missing image id", {
        category: "protocol",
        confirmedNotExecuted: true,
        retryable: false,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    const vehicleImagePrompt =
      req.assetProfile === "articulated-vehicle"
        ? prepareVoxaVehicleRequest(req).prompt.trim()
        : undefined;
    const created = await callVoxaMcpTool(
      cfg,
      "image_to_3d",
      {
        image_id: imageId,
        mode,
        idempotency_key: req.idempotencyKey,
        ...(vehicleImagePrompt ? { prompt: vehicleImagePrompt } : {}),
        ...(faceCount !== undefined ? { face_count: faceCount } : {}),
      },
      signal,
    );
    const taskId = safeVoxaId(created.id ?? created.task_id, secrets);
    if (!taskId) {
      throw new Model3dProviderError("Voxa3D image_to_3d response missing task id", {
        category: "protocol",
        confirmedNotExecuted: false,
        retryable: true,
        ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      });
    }
    return { providerJobId: taskId, provider, model: mode };
  }

  const isArticulatedVehicle = req.assetProfile === "articulated-vehicle";
  const prompt = isArticulatedVehicle
    ? prepareVoxaVehicleRequest(req).prompt.trim()
    : (promptMode === "claimed" ? req : prepareVoxaHumanoidTextRequest(req)).prompt.trim();
  const maxPromptChars = isArticulatedVehicle ? MAX_VOXA_VEHICLE_PROMPT_CHARS : MAX_VOXA_PROMPT_CHARS;
  if (prompt.length > maxPromptChars) {
    throw new Model3dProviderError(
      `Voxa3D text-to-3D prompt is ${prompt.length} characters (limit ${maxPromptChars}). Shorten it and keep essential pose, shape, and exclusions. No request was sent.`,
      { category: "bad_request", confirmedNotExecuted: true, retryable: false },
    );
  }
  const created = await callVoxaMcpTool(
    cfg,
    "text_to_3d",
    {
      prompt,
      mode,
      idempotency_key: req.idempotencyKey,
      ...(faceCount !== undefined ? { face_count: faceCount } : {}),
    },
    signal,
  );
  const taskId = safeVoxaId(created.id ?? created.task_id, secrets);
  if (!taskId) {
    throw new Model3dProviderError("Voxa3D text_to_3d response missing task id", {
      category: "protocol",
      confirmedNotExecuted: false,
      retryable: true,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }
  return { providerJobId: taskId, provider, model: mode };
}

async function resolveOptimizedVoxaExportUrl(
  cfg: Model3dProviderConfig,
  taskId: string,
  targetPolycount: number,
  includeTexture: boolean,
  opts?: PollVoxaMcpOptions,
): Promise<VoxaExportResolution> {
  const secrets = allSecrets(cfg);
  const snappedPolycount = snapVoxaExportPolycount(targetPolycount);
  const sleep = opts?.sleepImpl ?? defaultSleep;
  const now = opts?.nowImpl ?? Date.now;
  const maxPolls = Math.max(1, opts?.exportMaxPolls ?? DEFAULT_EXPORT_MAX_POLLS);
  const pollIntervalMs = opts?.exportPollIntervalMs ?? DEFAULT_EXPORT_POLL_INTERVAL_MS;
  const exportMaxWaitMs = Math.max(1, opts?.exportMaxWaitMs ?? DEFAULT_VOXA_EXPORT_MAX_WAIT_MS);
  const safeReason = (raw: string): string => redactMediaProviderText(raw, secrets).slice(0, 500);

  const pollExistingExport = async (
    exportId: string,
    startedAtMs: number,
  ): Promise<VoxaExportResolution> => {
    let lastStatus = "processing";
    let lastProgressPct: number | undefined;
    for (let i = 0; i < maxPolls; i++) {
      opts?.signal?.throwIfAborted();
      if (i > 0) {
        const remaining = exportMaxWaitMs - (now() - startedAtMs);
        if (remaining <= 0) break;
        await sleep(Math.min(pollIntervalMs, remaining), opts?.signal);
        if (now() - startedAtMs >= exportMaxWaitMs) break;
      }
      let polled: Record<string, unknown>;
      try {
        polled = await callVoxaMcpTool(cfg, "get_export", { export_id: exportId }, opts?.signal);
      } catch (err) {
        opts?.signal?.throwIfAborted();
        const detail = safeReason(err instanceof Error ? err.message : String(err));
        const elapsedMs = Math.max(0, now() - startedAtMs);
        if (!isRetryableExportError(err) || elapsedMs >= exportMaxWaitMs) {
          return {
            state: "fallback",
            exportId,
            reason: safeReason(
              `Voxa3D optimized export (${exportId}, target ${snappedPolycount} tris) get_export failed (${detail}); fell back to raw GLB`,
            ),
          };
        }
        return {
          state: "pending",
          exportId,
          exportStatus: "retrying",
          warning: safeReason(`Voxa3D get_export (${exportId}) temporarily failed (${detail}); will retry`),
        };
      }
      const status = typeof polled.status === "string" ? polled.status.trim().toLowerCase() : "";
      if (status) lastStatus = status;
      const exportProgress = clampProgressPct(polled.progress);
      if (exportProgress !== undefined) {
        lastProgressPct = Math.min(99, exportProgress);
      }
      if (status === "ready") {
        const url = pickUrlString(polled.model_url);
        if (url) return { state: "ready", url, exportId };
      }
      if (
        status === "failed" ||
        status === "error" ||
        status === "canceled" ||
        status === "cancelled" ||
        status === "expired"
      ) {
        const errDetail = safeReason(
          extractMessageFromErrorRecord(
            polled.export_error ?? polled.error ?? polled.message,
            `Voxa3D export ${exportId} ${status}`,
          ),
        );
        return {
          state: "fallback",
          exportId,
          reason: safeReason(
            `Voxa3D optimized export (${exportId}, target ${snappedPolycount} tris) ended with status "${status}" (${errDetail}); fell back to raw GLB`,
          ),
        };
      }
    }
    const elapsedMs = Math.max(0, now() - startedAtMs);
    if (elapsedMs >= exportMaxWaitMs) {
      return {
        state: "fallback",
        exportId,
        reason: safeReason(
          `Voxa3D optimized export (${exportId}, target ${snappedPolycount} tris) exceeded ${Math.round(exportMaxWaitMs / 1000)}s limit while still "${lastStatus}"; fell back to raw GLB`,
        ),
      };
    }
    return {
      state: "pending",
      exportId,
      exportStatus: lastStatus,
      ...(lastProgressPct !== undefined ? { exportProgressPct: lastProgressPct } : {}),
    };
  };

  if (opts?.existingExportFallbackReason) return { state: "fallback", reason: opts.existingExportFallbackReason };
  const existingExportId = safeVoxaId(opts?.existingExportId, secrets);
  if (opts?.existingExportId !== undefined) {
    return existingExportId
      ? pollExistingExport(existingExportId, opts.exportStartedAtMs ?? now())
      : { state: "fallback", reason: "Saved Voxa3D export ID is invalid. Using the original GLB." };
  }

  opts?.signal?.throwIfAborted();
  if (opts?.beforeExportCreate?.() === false) {
    return {
      state: "fallback",
      reason:
        "Previous Voxa3D create_export attempt did not return an export ID; fell back to raw GLB without creating a duplicate export",
    };
  }
  const startedAtMs = now();
  let exp: Record<string, unknown>;
  try {
    exp = await callVoxaMcpTool(
      cfg,
      "create_export",
      {
        task_id: taskId,
        format: "glb",
        target_polycount: snappedPolycount,
        ...(includeTexture ? { texture_size: 1024 } : {}),
      },
      opts?.signal,
    );
  } catch (err) {
    opts?.signal?.throwIfAborted();
    const detail = safeReason(err instanceof Error ? err.message : String(err));
    return {
      state: "fallback",
      reason: safeReason(
        `Voxa3D optimized export (target ${snappedPolycount} tris) create_export failed (${detail}); fell back to raw GLB`,
      ),
    };
  }
  const exportId = safeVoxaId(exp.id ?? exp.export_id, secrets);
  if (exportId) {
    opts?.onExportCreated?.({
      exportId,
      targetPolycount: snappedPolycount,
      ...(includeTexture ? { textureSize: 1024 } : {}),
    });
  }

  const directStatus = typeof exp.status === "string" ? exp.status.trim().toLowerCase() : "";
  const directUrl = pickUrlString(exp.model_url);
  if (directStatus === "ready" && directUrl) {
    return { state: "ready", url: directUrl, ...(exportId ? { exportId } : {}) };
  }
  if (
    directStatus === "failed" ||
    directStatus === "error" ||
    directStatus === "canceled" ||
    directStatus === "cancelled" ||
    directStatus === "expired"
  ) {
    const errDetail = safeReason(
      extractMessageFromErrorRecord(
        exp.export_error ?? exp.error ?? exp.message,
        `Voxa3D create_export ${directStatus}`,
      ),
    );
    return {
      state: "fallback",
      ...(exportId ? { exportId } : {}),
      reason: safeReason(
        `Voxa3D optimized export (target ${snappedPolycount} tris) returned terminal status "${directStatus}" (${errDetail}); fell back to raw GLB`,
      ),
    };
  }
  if (!exportId) {
    return {
      state: "fallback",
      reason: safeReason(
        `Voxa3D create_export (target ${snappedPolycount} tris) did not return an export ID; fell back to raw GLB`,
      ),
    };
  }
  return pollExistingExport(exportId, startedAtMs);
}

function exportPollResult(taskId: string, resolution: VoxaExportResolution): Model3dJobPollResult | undefined {
  if (resolution.state === "pending") {
    return Model3dJobPollResultSchema.parse({
      status: "running",
      providerJobId: taskId,
      progressPct: resolution.exportProgressPct ?? 99,
      warning: resolution.warning ?? VOXA_3D_PHASE_MESSAGES.exporting,
    });
  }
  if (resolution.state === "ready") {
    return Model3dJobPollResultSchema.parse({
      status: "completed", providerJobId: taskId, progressPct: 100,
      downloadUrl: resolution.url, mediaType: "model/gltf-binary",
    });
  }
  return undefined;
}

export async function pollVoxaMcpModel3dJob(
  cfg: Model3dProviderConfig,
  providerJobId: string,
  opts?: PollVoxaMcpOptions,
): Promise<Model3dJobPollResult> {
  const secrets = allSecrets(cfg);
  const taskId = safeVoxaId(providerJobId, secrets);
  if (!taskId) {
    throw new Model3dProviderError("Voxa3D MCP poll requires a valid task id", {
      category: "bad_request",
      confirmedNotExecuted: true,
      retryable: false,
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    });
  }

  let fallbackReason = opts?.existingExportFallbackReason;
  if (opts?.existingExportId && !fallbackReason) {
    const resolution = await resolveOptimizedVoxaExportUrl(cfg, taskId, opts.targetPolycount ?? DEFAULT_VOXA_EXPORT_POLYCOUNT, false, opts);
    const result = exportPollResult(taskId, resolution);
    if (result) return result;
    if (resolution.state === "fallback") {
      fallbackReason = resolution.reason;
      opts.onExportFallback?.(fallbackReason);
    }
  }
  const getTaskArgs: Record<string, unknown> = { task_id: taskId };
  if (!opts?.existingExportId && opts?.waitSeconds !== undefined && opts.waitSeconds >= 1 && opts.waitSeconds <= 20) {
    getTaskArgs.wait_seconds = Math.round(opts.waitSeconds);
  }
  const task = await callVoxaMcpTool(cfg, "get_task", getTaskArgs, opts?.signal);
  const statusUpper = typeof task.status === "string" ? task.status.trim().toUpperCase() : "";
  const progressPct = clampProgressPct(task.progress);

  if (statusUpper === "SUCCEEDED" || statusUpper === "COMPLETED") {
    const modelUrls = asRecord(task.model_urls);
    const resultRec = asRecord(task.result);
    const betaModelId = safeVoxaId(
      task.model_id ?? resultRec?.model_id ?? asRecord(task.output)?.model_id,
      secrets,
    );
    if (betaModelId) {
      opts?.onModelId?.(betaModelId);
    }
    const rawGlbUrl =
      pickUrlString(modelUrls?.glb) ??
      pickUrlString(resultRec?.model_url) ??
      pickUrlString(task.model_url);
    // Default: skip Voxa cloud `create_export` (which introduces thousands of UV-seam cracks) and
    // download the watertight `task.model_urls.glb` directly for local zero-Blender WASM optimization.
    // Only invoke cloud `create_export` when explicitly opted in via `opts.useCloudExport === true`.
    const modeLower = (
      typeof task.mode === "string" ? task.mode : (opts?.model ?? cfg.model ?? "")
    ).trim().toLowerCase();
    // Already-submitted jobs can still use the retired mode and have a native low-poly artifact.
    const isLowpolyMode = modeLower === "lowpoly" || modeLower === "lowpoly_textured";
    const exportPolycount =
      opts?.useCloudExport === true && !isLowpolyMode
        ? (opts.targetPolycount ?? DEFAULT_VOXA_EXPORT_POLYCOUNT)
        : undefined;

    if (exportPolycount !== undefined && !fallbackReason) {
      const resolution = await resolveOptimizedVoxaExportUrl(cfg, taskId, exportPolycount, modeLower !== "mesh", opts);
      const result = exportPollResult(taskId, resolution);
      if (result) return result;
      if (resolution.state === "fallback") {
        fallbackReason = resolution.reason;
        opts?.onExportFallback?.(fallbackReason);
      }
    }
    const fallbackWarning = fallbackReason ? redactMediaProviderText(fallbackReason, secrets).slice(0, 500) : undefined;
    const downloadUrl = rawGlbUrl;
    if (!downloadUrl) {
      // Voxa3D spec: signed model_urls.glb can appear moments after SUCCEEDED; re-reading get_task fixes it.
      return Model3dJobPollResultSchema.parse({
        status: "running",
        providerJobId: taskId,
        progressPct: 99,
        warning: fallbackWarning ?? VOXA_3D_PHASE_MESSAGES.exporting,
      });
    }
    return Model3dJobPollResultSchema.parse({
      status: "completed",
      providerJobId: taskId,
      progressPct: progressPct ?? 100,
      downloadUrl,
      mediaType: "model/gltf-binary",
      ...(fallbackWarning ? { exportFallbackReason: fallbackWarning, warning: fallbackWarning } : {}),
    });
  }

  if (
    statusUpper === "FAILED" ||
    statusUpper === "CANCELED" ||
    statusUpper === "CANCELLED" ||
    statusUpper === "EXPIRED"
  ) {
    const errDetail = redactMediaProviderText(
      extractMessageFromErrorRecord(task.task_error ?? task.error, `Voxa3D task ${statusUpper}`),
      secrets,
    ).slice(0, 400);
    return Model3dJobPollResultSchema.parse({
      status: "failed",
      confirmedNotExecuted: false,
      providerJobId: taskId,
      errorMessage: errDetail,
    });
  }

  if (statusUpper === "IN_PROGRESS" || statusUpper === "RUNNING" || statusUpper === "PROCESSING") {
    return Model3dJobPollResultSchema.parse({
      status: "running",
      providerJobId: taskId,
      ...(progressPct !== undefined ? { progressPct } : {}),
      warning: VOXA_3D_PHASE_MESSAGES.generating,
    });
  }

  return Model3dJobPollResultSchema.parse({
    status: "pending",
    providerJobId: taskId,
    ...(progressPct !== undefined ? { progressPct } : {}),
    warning: VOXA_3D_PHASE_MESSAGES.queued,
  });
}
