import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { assertNoSymlinkPath, isProcessAlive, type RestrictedWorkspaceOps } from "@pressmake/core";
import type {
  ArtDirection,
  ExecutionPlanProposal,
  TurnQuestionnaire,
} from "@pressmake/protocol";
import { resolveHealthyTempDir } from "../codex/discovery.js";
import {
  buildCodexDynamicToolSpecs,
  executeUnifiedHostTool,
  type UnifiedHostToolCallbacks,
  type CodexDynamicToolSpec,
  type UnifiedHostToolContext,
} from "../host-tools.js";

const MCP_ENDPOINT_PATH = "/mcp";
const MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
  "2024-11-05",
]);
const MCP_SERVER_INFO = {
  name: "pressmake-host",
  version: "0.1.0",
} as const;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const PRIVATE_DIR_PATTERN = /^pressmake-claude-(?:turn|mcp)-(\d+)-[A-Za-z0-9]+$/;
const LEGACY_CONFIG_PATTERN = /^pressmake-claude-mcp-[\da-f-]{36}\.json$/;
const LEGACY_CONFIG_MAX_AGE_MS = 24 * 60 * 60_000;

export async function createClaudePrivateDir(root: string, kind: "turn" | "mcp"): Promise<string> {
  await assertNoSymlinkPath(root, { leaf: "directory", allowMissing: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const owner = PRIVATE_DIR_PATTERN.exec(entry.name);
      if (owner && !isProcessAlive(Number(owner[1]))) {
        await rm(full, { recursive: true, force: true }).catch(() => {});
      }
    } else if (entry.isFile() && LEGACY_CONFIG_PATTERN.test(entry.name)) {
      const info = await lstat(full).catch(() => null);
      if (info?.isFile() && Date.now() - info.mtimeMs > LEGACY_CONFIG_MAX_AGE_MS) {
        await rm(full, { force: true }).catch(() => {});
      }
    }
  }
  return mkdtemp(path.join(root, `pressmake-claude-${kind}-${process.pid}-`));
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 8 MiB limit");
    this.name = "PayloadTooLargeError";
  }
}

export interface ClaudeHostMcpToolStartedInfo {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ClaudeHostMcpToolFinishedInfo {
  callId: string;
  toolName: string;
  ok: boolean;
  durationMs: number;
  text: string;
}

export interface ClaudeHostMcpBridgeOptions {
  workspaceDir: string;
  ops: RestrictedWorkspaceOps;
  mode: "execute" | "plan";
  engineId?: string;
  baseSourceRev?: string;
  baseRevision?: number;
  baselineArtDirection?: ArtDirection | null;
  userPrompt?: string;
  signal?: AbortSignal;
  callbacks?: UnifiedHostToolCallbacks;
  env?: NodeJS.ProcessEnv;
  tempDir?: string;
  onToolStarted?: (info: ClaudeHostMcpToolStartedInfo) => void;
  onToolFinished?: (info: ClaudeHostMcpToolFinishedInfo) => void;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function isLoopbackHostHeader(rawHost: string | undefined, expectedPort: number): boolean {
  if (!rawHost) return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed === "127.0.0.1" || trimmed === `127.0.0.1:${expectedPort}`) return true;
  if (trimmed === "localhost" || trimmed === `localhost:${expectedPort}`) return true;
  if (trimmed === "[::1]" || trimmed === `[::1]:${expectedPort}`) return true;
  return false;
}

function isAuthorizedHeader(
  authHeader: string | string[] | undefined,
  expectedToken: string,
): boolean {
  if (typeof authHeader !== "string") return false;
  const expected = Buffer.from(`Bearer ${expectedToken}`, "utf8");
  const actual = Buffer.from(authHeader, "utf8");
  if (actual.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(actual, expected);
}

function parseImageDataUrlForMcp(
  rawUrl: string,
  fallbackMimeType: string,
): { base64: string; mimeType: string } | null {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawUrl.trim());
  if (!match) return null;
  const base64 = match[2]!.replace(/\s+/g, "");
  if (!base64) return null;
  return {
    base64,
    mimeType: fallbackMimeType || match[1]!.toLowerCase(),
  };
}

function readBoundedRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const rawLength = req.headers["content-length"];
    if (typeof rawLength === "string" && rawLength.trim()) {
      const declared = Number(rawLength.trim());
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => fail(err));
    req.on("aborted", () => fail(new Error("Request aborted")));
  });
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function writeEmptyResponse(
  res: ServerResponse,
  statusCode: number,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end();
}

/**
 * Ephemeral loopback Streamable HTTP JSON-RPC 2.0 MCP server exposing Press Make's unified
 * host tools (playtest, media/image/TTS/3D, library, Godot, and Plan Mode tools) to Claude Code CLI.
 */
export class ClaudeHostMcpBridge {
  private readonly token: string;
  private readonly toolCtx: UnifiedHostToolContext;
  private server: Server | null = null;
  private boundPort = 0;
  private mcpConfigPath = "";
  private configDir: string | undefined;
  private readonly abortController = new AbortController();
  private readonly signal: AbortSignal;
  private readonly toolSpecs: readonly CodexDynamicToolSpec[];
  private readonly advertisedTools: ReadonlySet<string>;
  private readonly hostCalls = new Set<Promise<unknown>>();
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private capturedQuestionnaire: TurnQuestionnaire | undefined;
  private capturedPlan: ExecutionPlanProposal | undefined;

  private constructor(private readonly options: ClaudeHostMcpBridgeOptions) {
    this.token = randomBytes(32).toString("hex");
    this.signal = options.signal
      ? AbortSignal.any([options.signal, this.abortController.signal])
      : this.abortController.signal;
    this.toolCtx = {
      workspaceDir: options.workspaceDir,
      ops: options.ops,
      mode: options.mode,
      ...(options.engineId ? { engineId: options.engineId } : {}),
      ...(options.baseSourceRev ? { baseSourceRev: options.baseSourceRev } : {}),
      ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
      ...(options.baselineArtDirection !== undefined
        ? { baselineArtDirection: options.baselineArtDirection }
        : {}),
      ...(options.userPrompt !== undefined ? { userPrompt: options.userPrompt } : {}),
      signal: this.signal,
      callbacks: {
        ...(options.callbacks ?? {}),
        onQuestionnaire: (q: TurnQuestionnaire) => {
          this.capturedQuestionnaire = q;
          options.callbacks?.onQuestionnaire?.(q);
        },
        onPlanProposed: (p: ExecutionPlanProposal) => {
          this.capturedPlan = p;
          options.callbacks?.onPlanProposed?.(p);
        },
      },
    };
    this.toolSpecs = buildCodexDynamicToolSpecs(this.toolCtx);
    this.advertisedTools = new Set(this.toolSpecs.map(spec => spec.name));
  }

  static async start(options: ClaudeHostMcpBridgeOptions): Promise<ClaudeHostMcpBridge> {
    const bridge = new ClaudeHostMcpBridge(options);
    try {
      await bridge.start();
      return bridge;
    } catch (err) {
      await bridge.close();
      throw err;
    }
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}${MCP_ENDPOINT_PATH}` : "";
  }

  get authToken(): string {
    return this.token;
  }

  get configPath(): string {
    return this.mcpConfigPath;
  }

  get plan(): ExecutionPlanProposal | undefined {
    return this.capturedPlan;
  }

  get questionnaire(): TurnQuestionnaire | undefined {
    return this.capturedQuestionnaire;
  }

  redactToken(text: string): string {
    return text.replaceAll(this.token, "[REDACTED_SECRET]");
  }

  private async start(): Promise<void> {
    this.signal.throwIfAborted();
    this.configDir = await createClaudePrivateDir(
      this.options.tempDir ?? await realpath(resolveHealthyTempDir(this.options.env)),
      "mcp",
    );
    this.signal.throwIfAborted();
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          writeJsonResponse(res, 500, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal error" },
          });
        }
      });
    });

    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === "string" || !address.port) {
      throw new Error("ClaudeHostMcpBridge failed to bind loopback ephemeral port");
    }

    this.boundPort = address.port;
    this.signal.throwIfAborted();

    const configPath = path.join(this.configDir, "mcp.json");
    const mcpConfig = {
      mcpServers: {
        pressmake: {
          type: "http",
          url: this.url,
          headers: {
            Authorization: `Bearer ${this.token}`,
          },
        },
      },
    };

    await writeFile(configPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
      signal: this.signal,
    });
    this.mcpConfigPath = configPath;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const serverToClose = this.server;
    const configToRemove = this.configDir;
    this.server = null;
    this.configDir = undefined;
    this.mcpConfigPath = "";
    // Set the promise before aborting, because abort handlers can run synchronously.
    this.closePromise = Promise.resolve().then(async () => {
      await Promise.all([
        serverToClose ? this.closeServer(serverToClose) : Promise.resolve(),
        Promise.allSettled(this.hostCalls),
        configToRemove ? rm(configToRemove, { recursive: true, force: true }).catch(() => {}) : Promise.resolve(),
      ]);
    });
    this.abortController.abort();
    return this.closePromise;
  }

  private get closing(): boolean {
    return this.closed || this.signal.aborted;
  }

  private closeServer(server: Server): Promise<void> {
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closing) {
      writeJsonResponse(res, 503, { error: "MCP bridge is closing" });
      return;
    }
    if (!isLoopbackHostHeader(req.headers.host, this.boundPort)) {
      writeJsonResponse(res, 403, { error: "Forbidden: non-loopback Host header" });
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${this.boundPort}`) {
      writeJsonResponse(res, 403, { error: "Forbidden: Origin must match the MCP endpoint" });
      return;
    }
    const version = req.headers["mcp-protocol-version"];
    if (version !== undefined && (typeof version !== "string" || !MCP_SUPPORTED_PROTOCOL_VERSIONS.has(version))) {
      writeJsonResponse(res, 400, { error: "Unsupported MCP-Protocol-Version" });
      return;
    }
    if (req.method !== "POST") {
      writeJsonResponse(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }
    if (!isAuthorizedHeader(req.headers.authorization, this.token)) {
      writeJsonResponse(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }

    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`).pathname;
    } catch {
      writeJsonResponse(res, 400, { error: "Bad Request" });
      return;
    }
    if (pathname !== MCP_ENDPOINT_PATH) {
      writeJsonResponse(res, 404, { error: "Not Found" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBoundedRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJsonResponse(res, 413, { error: err.message }, { Connection: "close" });
        return;
      }
      writeJsonResponse(res, 400, { error: "Failed to read request body" });
      return;
    }

    if (this.closing) {
      writeJsonResponse(res, 503, { error: "MCP bridge is closing" });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeJsonResponse(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeJsonResponse(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }
      const responses: Array<Record<string, unknown>> = [];
      for (const item of parsed) {
        if (this.closing) break;
        const resp = await this.dispatchJsonRpcMessage(item);
        if (resp) responses.push(resp);
      }
      if (responses.length === 0) {
        writeEmptyResponse(res, 202);
        return;
      }
      writeJsonResponse(res, 200, responses);
      return;
    }

    const response = await this.dispatchJsonRpcMessage(parsed);
    if (!response) {
      writeEmptyResponse(res, 202);
      return;
    }
    writeJsonResponse(res, 200, response);
  }

  private async dispatchJsonRpcMessage(
    raw: unknown,
  ): Promise<Record<string, unknown> | null> {
    const msg = asRecord(raw);
    if (this.closing) return null;
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      const id = msg && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    const id = hasId ? (msg.id as string | number | null) : undefined;
    const method = msg.method;
    const params = asRecord(msg.params) ?? {};

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      if (!hasId) return null;
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (!hasId) {
      // JSON-RPC 2.0 notifications expect no response payload
      return null;
    }

    if (method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : MCP_DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: this.toolSpecs.map((spec) => ({
            name: spec.name,
            description: spec.description,
            inputSchema: spec.inputSchema,
          })),
        },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: tool name is required" },
        };
      }
      if (!this.advertisedTools.has(toolName)) {
        const context =
          this.toolCtx.mode === "text"
            ? "disabled in pure-text mode"
            : this.toolCtx.mode === "plan"
              ? "blocked in Plan Mode (read-only)"
              : "unavailable in this session";
        return { jsonrpc: "2.0", id, result: {
          isError: true, content: [{ type: "text", text: `Tool is ${context}` }],
        } };
      }
      const args = asRecord(params.arguments) ?? {};
      const callId = `mcp-${randomUUID().slice(0, 8)}`;
      const startedAt = Date.now();
      const call = Promise.resolve().then(async () => {
        this.signal.throwIfAborted();
        this.options.onToolStarted?.({ callId, toolName, args });
        this.signal.throwIfAborted();
        const argsForTool = this.toolCtx.mode === "plan"
          ? JSON.parse(this.redactToken(JSON.stringify(args))) as Record<string, unknown>
          : args;
        const result = await executeUnifiedHostTool(this.toolCtx, toolName, argsForTool);
        const text = this.redactToken(result.text);
        this.options.onToolFinished?.({
          callId,
          toolName,
          ok: result.ok && !this.closing,
          durationMs: Math.max(0, Date.now() - startedAt),
          text,
        });
        return { ...result, text };
      });
      this.hostCalls.add(call);
      const result = await call.finally(() => this.hostCalls.delete(call));
      if (this.closing) return null;

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text", text: result.text }];
      for (const img of result.images ?? []) {
        const parsedImg = parseImageDataUrlForMcp(img.dataUrl, img.mediaType);
        if (parsedImg) {
          content.push({
            type: "image",
            data: parsedImg.base64,
            mimeType: parsedImg.mimeType,
          });
        }
      }

      return {
        jsonrpc: "2.0",
        id,
        result: {
          content,
          isError: !result.ok,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
}
