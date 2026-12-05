import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CodexDiscoveryStatus, CodexModelInfo } from "@pressmake/protocol";
import {
  augmentPosixCodexPath,
  buildCodexChildEnv,
  probeCodexLoginStatus,
  resolveCodexBinary,
  resolveHealthyTempDir,
} from "./discovery.js";

const DEFAULT_RPC_TIMEOUT_MS = 45_000;

export const CODEX_MEMORY_ISOLATION_VERSION = 1;
export const CODEX_ISOLATION_CONFIG = {
  "features.memories": false,
  "memories.use_memories": false,
  "memories.generate_memories": false,
} as const;

export class CodexCompatibilityError extends Error {
  readonly code = "CODEX_INCOMPATIBLE" as const;
  constructor(message: string) {
    super(message);
    this.name = "CodexCompatibilityError";
  }
}

export interface CodexAppServerHandlers {
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onExit?: (message: string) => void;
}

export interface CodexSpawnSpec {
  command: string;
  args: string[];
}

export function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

export function requireCodexPermissionProfile(
  response: { activePermissionProfile?: { id?: string } },
  expectedProfile: string,
): void {
  if (response.activePermissionProfile?.id !== expectedProfile) {
    throw new CodexCompatibilityError(
      `Codex did not activate permission profile "${expectedProfile}" (got "${response.activePermissionProfile?.id ?? "none"}"). Please update Codex CLI.`,
    );
  }
}

export function requireCodexIsolatedWorkspaceSandbox(
  response: {
    activePermissionProfile?: { id?: string } | null;
    sandbox?: {
      type?: string;
      writableRoots?: unknown[];
      networkAccess?: boolean;
      excludeTmpdirEnvVar?: boolean;
      excludeSlashTmp?: boolean;
    } | null;
  },
  expectedProfile: string,
  opts?: {
    allowedWritableRoots?: readonly string[];
    requiredWritableRoots?: readonly string[];
    expectedNetworkAccess?: boolean;
  },
): void {
  requireCodexPermissionProfile(
    { ...(response.activePermissionProfile ? { activePermissionProfile: response.activePermissionProfile } : {}) },
    expectedProfile,
  );
  const sb = response.sandbox;
  if (!sb || sb.type !== "workspaceWrite") {
    throw new CodexCompatibilityError(
      `Codex did not activate workspaceWrite sandbox (got "${sb?.type ?? "none"}").`,
    );
  }
  const expectedNet = opts?.expectedNetworkAccess ?? false;
  if (sb.networkAccess !== expectedNet) {
    throw new CodexCompatibilityError(
      `Codex workspace sandbox networkAccess mismatch (expected=${expectedNet}, got=${String(sb.networkAccess)}).`,
    );
  }
  if (sb.excludeTmpdirEnvVar !== true || sb.excludeSlashTmp !== true) {
    throw new CodexCompatibilityError(
      "Codex workspace sandbox did not exclude shared temporary directories (/tmp / $TMPDIR).",
    );
  }
  if (!Array.isArray(sb.writableRoots)) {
    throw new CodexCompatibilityError("Codex workspace sandbox missing writableRoots.");
  }
  const allowed = new Set((opts?.allowedWritableRoots ?? []).map((p) => path.resolve(p)));
  const reported = new Set<string>();
  for (const root of sb.writableRoots) {
    if (typeof root !== "string" || !path.isAbsolute(root) || !allowed.has(path.resolve(root))) {
      throw new CodexCompatibilityError(
        `Codex workspace sandbox exposed unexpected writableRoot (${String(root)}).`,
      );
    }
    reported.add(path.resolve(root));
  }
  for (const required of opts?.requiredWritableRoots ?? []) {
    if (!reported.has(path.resolve(required))) {
      throw new CodexCompatibilityError(`Codex workspace sandbox is missing required writableRoot (${required}).`);
    }
  }
}

export function requireCodexReadOnlySandbox(
  response: {
    activePermissionProfile?: { id?: string } | null;
    sandbox?: { type?: string; networkAccess?: boolean } | null;
  },
  profile: string,
): void {
  requireCodexPermissionProfile(
    { ...(response.activePermissionProfile ? { activePermissionProfile: response.activePermissionProfile } : {}) },
    profile,
  );
  if (response.sandbox?.type !== "readOnly" || response.sandbox.networkAccess !== false) {
    throw new CodexCompatibilityError("Codex did not activate a read-only sandbox with network access disabled.");
  }
}

export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly stdoutParts: string[] = [];
  private stdoutBytes = 0;
  private stderrTail = "";
  private closed = false;
  private spawnFailed = false;
  private exitDrainTimer: NodeJS.Timeout | null = null;
  private stdoutEofTimer: NodeJS.Timeout | null = null;
  private stopPromise: Promise<void> | null = null;
  private static readonly MAX_STDOUT_FRAME_BYTES = 16 * 1024 * 1024;

  constructor(
    binaryPath: string,
    cwd: string,
    env: Record<string, string>,
    private handlers: CodexAppServerHandlers = {},
    spawnSpec?: CodexSpawnSpec,
  ) {
    const cmd = spawnSpec?.command ?? binaryPath;
    const args = spawnSpec?.args ?? ["app-server"];
    const spawnEnv =
      !spawnSpec && process.platform !== "win32" && binaryPath
        ? {
            ...env,
            PATH: augmentPosixCodexPath(env.PATH ?? "", {
              home: env.HOME || os.homedir(),
              extraDirs: [path.dirname(binaryPath)],
            }),
          }
        : env;
    this.child = spawn(cmd, args, {
      cwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    this.child.stdin.on("error", (err) => {
      if (this.closed || !this.child.pid) return;
      this.failAll(`Codex app-server stdin error: ${err.message}`);
      void this.stop();
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.consumeStdout(chunk);
    });
    this.child.stdout.once("end", () => {
      if (this.closed) return;
      this.stdoutEofTimer = setTimeout(() => {
        this.stdoutEofTimer = null;
        if (!this.closed) {
          this.flushTrailingStdout();
          this.failAll("Codex app-server protocol stdout closed unexpectedly");
        }
      }, 150);
      this.stdoutEofTimer.unref?.();
    });
    this.child.stdout.once("error", (err) => {
      if (this.closed) return;
      this.failAll(`Codex app-server stdout error: ${err.message}`);
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });

    this.child.on("error", (err) => {
      this.spawnFailed = this.child.pid === undefined;
      this.failAll(`Codex app-server ${this.spawnFailed ? "spawn" : "process"} error: ${err.message}`);
    });

    const finalizeExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.closed) return;
      this.flushTrailingStdout();
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      const suffix = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-240)})` : "";
      this.failAll(`Codex app-server exited with ${detail}${suffix}`);
    };

    this.child.once("exit", (code, signal) => {
      if (this.closed) return;
      // Descendant processes may hold inherited stdio pipes open; drain briefly then settle once.
      this.exitDrainTimer = setTimeout(() => {
        this.exitDrainTimer = null;
        finalizeExit(code, signal);
      }, 250);
      this.exitDrainTimer.unref?.();
    });

    this.child.once("close", (code, signal) => {
      finalizeExit(code, signal);
    });
  }

  private flushTrailingStdout(): void {
    if (this.stdoutParts.length === 0) return;
    const line = this.stdoutParts.join("").trim();
    this.stdoutParts.length = 0;
    this.stdoutBytes = 0;
    if (line) this.handleLine(line);
  }

  private consumeStdout(chunk: string): void {
    const parts = chunk.split("\n");
    for (const [index, part] of parts.entries()) {
      if (this.closed) return;
      this.stdoutBytes += Buffer.byteLength(part);
      if (this.stdoutBytes > CodexAppServer.MAX_STDOUT_FRAME_BYTES) {
        this.stdoutParts.length = 0;
        this.stdoutBytes = 0;
        this.failAll("Codex app-server stdout frame exceeded 16 MiB limit");
        void this.stop();
        return;
      }
      if (part) this.stdoutParts.push(part);
      if (index === parts.length - 1) break;
      const line = this.stdoutParts.join("").trim();
      this.stdoutParts.length = 0;
      this.stdoutBytes = 0;
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      const rec = asRecord(parsed);
      if (!rec) return;
      msg = rec;
    } catch {
      return;
    }

    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const numId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const waiter = this.pending.get(numId);
      if (!waiter) return;
      this.pending.delete(numId);
      clearTimeout(waiter.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const errObj = asRecord(msg.error);
        const errMsg =
          typeof errObj?.message === "string"
            ? errObj.message
            : JSON.stringify(msg.error);
        waiter.reject(new Error(errMsg));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (hasMethod && hasId) {
      const id = msg.id as string | number;
      const method = msg.method as string;
      const params = asRecord(msg.params) ?? {};
      if (!this.handlers.onServerRequest) {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unhandled server request: ${method}` },
        });
        return;
      }
      void Promise.resolve(this.handlers.onServerRequest(id, method, params))
        .then((result) => {
          this.sendRaw({ jsonrpc: "2.0", id, result: result ?? {} });
        })
        .catch((err) => {
          this.sendRaw({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        });
      return;
    }

    if (hasMethod) {
      this.handlers.onNotification?.(msg.method as string, asRecord(msg.params) ?? {});
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (this.closed || this.child.killed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Pipe already closed
    }
  }

  private failAll(message: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = null;
    }
    if (this.stdoutEofTimer) {
      clearTimeout(this.stdoutEofTimer);
      this.stdoutEofTimer = null;
    }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    this.pending.clear();
    this.handlers.onExit?.(message);
  }

  setHandlers(next: CodexAppServerHandlers): void {
    this.handlers = next;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async initialize(timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const res = await this.request<Record<string, unknown>>(
      "initialize",
      {
        clientInfo: {
          name: "pressmake",
          title: "Press Make",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      },
      timeoutMs,
    );
    this.notify("initialized");
    return res ?? {};
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Codex app-server is closed (cannot call ${method})`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.closed = true;
    this.stopPromise = (async () => {
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Codex app-server stopped"));
      }
      this.pending.clear();
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      const pid = this.child.pid;
      if (this.spawnFailed) return;
      const waitForClose = (timeoutMs: number) =>
        new Promise<boolean>((resolve) => {
          if (this.spawnFailed || this.child.exitCode !== null || this.child.signalCode !== null) {
            resolve(true);
            return;
          }
          const onClose = () => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            this.child.off("close", onClose);
            resolve(false);
          }, timeoutMs);
          timer.unref?.();
          this.child.once("close", onClose);
        });
      try {
        if (process.platform !== "win32" && pid) {
          process.kill(-pid, "SIGTERM");
        } else {
          this.child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
      const exitedGracefully = await waitForClose(1_200);
      if (!exitedGracefully && this.child.exitCode === null && this.child.signalCode === null) {
        try {
          if (process.platform !== "win32" && pid) {
            process.kill(-pid, "SIGKILL");
          } else {
            this.child.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
        await waitForClose(1_000);
      }
    })();
    return this.stopPromise;
  }
}

export async function checkCodexCompatibility(
  server: CodexAppServer,
  probeDir: string,
  timeoutMs = 20_000,
): Promise<{
  discoveredMcpServers: string[];
  capabilities: { apps: boolean; hooks: boolean; multiAgent: boolean };
}> {
  const read = await server.request<{ config?: Record<string, unknown> }>(
    "config/read",
    { cwd: probeDir },
    timeoutMs,
  );
  const config: Record<string, unknown> = {
    notify: [],
    ...CODEX_ISOLATION_CONFIG,
  };
  const allMcpServers = Object.keys(asRecord(read?.config?.mcp_servers) ?? {}).sort();
  for (const name of allMcpServers) {
    config[`mcp_servers.${name}.enabled`] = false;
  }
  const discoveredMcpServers = allMcpServers.filter((name) => !/^pressmake(?:[-_]|$)/i.test(name));
  const features = asRecord(read?.config?.features) ?? {};
  const capabilities = {
    apps: Boolean(features.apps),
    hooks: Boolean(features.hooks),
    multiAgent: Boolean(features.multi_agent),
  };
  const response = await server.request<{
    thread?: { id?: string };
    activePermissionProfile?: { id?: string };
  }>(
    "thread/start",
    {
      cwd: probeDir,
      ephemeral: true,
      approvalPolicy: "never",
      permissions: ":read-only",
      config,
      dynamicTools: [
        {
          type: "function",
          name: "pressmake_compatibility_probe",
          description: "Compatibility probe only; no turn is sent.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    },
    timeoutMs,
  );
  requireCodexPermissionProfile(response, ":read-only");
  if (!response.thread?.id) {
    throw new CodexCompatibilityError("Codex did not return a thread ID for compatibility probe");
  }
  return { discoveredMcpServers, capabilities };
}

export async function listCodexModels(
  server: CodexAppServer,
  timeoutMs = 15_000,
): Promise<CodexModelInfo[]> {
  const res = await server.request<{ data?: unknown[] }>("model/list", {}, timeoutMs);
  const items = Array.isArray(res?.data) ? res.data : [];
  const models: CodexModelInfo[] = [];
  for (const raw of items) {
    const rec = asRecord(raw);
    if (!rec || rec.hidden === true) continue;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.model === "string" ? rec.model : null;
    if (!id) continue;
    const displayName =
      typeof rec.displayName === "string" && rec.displayName.trim() ? rec.displayName.trim() : id;
    const efforts: string[] = [];
    if (Array.isArray(rec.supportedReasoningEfforts)) {
      for (const eff of rec.supportedReasoningEfforts) {
        const er = asRecord(eff);
        if (typeof er?.reasoningEffort === "string") {
          efforts.push(er.reasoningEffort);
        }
      }
    }
    const serviceTiers: Array<{ id: string; name: string; description?: string }> = [];
    if (Array.isArray(rec.serviceTiers)) {
      for (const tier of rec.serviceTiers) {
        const tr = asRecord(tier);
        const tid = typeof tr?.id === "string" ? tr.id.trim() : "";
        const tname = typeof tr?.name === "string" ? tr.name.trim() : tid;
        if (tid && !serviceTiers.some((s) => s.id === tid)) {
          serviceTiers.push({
            id: tid,
            name: tname || tid,
            ...(typeof tr?.description === "string" && tr.description.trim()
              ? { description: tr.description.trim() }
              : {}),
          });
        }
      }
    }
    models.push({ id, displayName, reasoningEfforts: [...new Set(efforts)], serviceTiers });
  }
  return models;
}

export async function probeCodexStatus(opts?: {
  binaryPath?: string;
  env?: Record<string, string>;
  spawnSpec?: CodexSpawnSpec;
}): Promise<CodexDiscoveryStatus> {
  const checkedAt = new Date().toISOString();
  const env = opts?.env ?? buildCodexChildEnv();
  const resolved = opts?.spawnSpec
    ? {
        path: opts.spawnSpec.command,
        realPath: opts.spawnSpec.command,
        source: "manual" as const,
        version: "test-fixture",
      }
    : await resolveCodexBinary({
        ...(opts?.binaryPath ? { overridePath: opts.binaryPath } : {}),
        env,
      });

  if (!resolved) {
    return {
      found: false,
      binaryPath: null,
      realPath: null,
      source: "none",
      version: null,
      compatible: false,
      signedIn: false,
      accountEmail: null,
      models: [],
      discoveredMcpServers: [],
      imageGenerationAvailable: false,
      diagnostic: opts?.binaryPath
        ? `指定的 Codex 路径不可用：${opts.binaryPath}`
        : "未检测到本机 Codex CLI（可安装 Codex / ChatGPT 桌面端或运行 npm i -g @openai/codex 后点击重新检测）",
      checkedAt,
    };
  }

  const login = opts?.spawnSpec
    ? { status: "signed-in" as const, billing: "subscription" as const }
    : await probeCodexLoginStatus(resolved.path, env);

  const probeDir = await mkdtemp(path.join(resolveHealthyTempDir(env), "pressmake-codex-probe-"));
  const executable = process.platform === "darwin" ? resolved.realPath : resolved.path;
  let server: CodexAppServer | null = null;
  try {
    server = new CodexAppServer(executable, probeDir, env, {}, opts?.spawnSpec);
    await server.initialize(15_000);
    const compat = await checkCodexCompatibility(server, probeDir, 15_000);

    const [models, accountRes] = await Promise.all([
      listCodexModels(server, 15_000).catch(() => [] as CodexModelInfo[]),
      server
        .request<{
          account?: {
            email?: unknown;
            id?: unknown;
            planType?: unknown;
            authMode?: unknown;
            type?: unknown;
          } | null;
        }>("account/read", {}, 10_000)
        .catch(() => null),
    ]);

    const acct = accountRes?.account ?? null;
    const email = typeof acct?.email === "string" && acct.email.trim() ? acct.email.trim() : null;
    const hasVerifiedAccount = Boolean(
      acct &&
        (email ||
          (typeof acct.id === "string" && acct.id.trim()) ||
          (typeof acct.planType === "string" && acct.planType.trim()) ||
          (typeof acct.authMode === "string" && acct.authMode.trim()) ||
          (typeof acct.type === "string" && acct.type.trim())),
    );
    // NEVER infer signed-in state from `models.length > 0` (blank CODEX_HOME still returns catalog models!)
    const signedIn =
      login.status === "signed-out"
        ? false
        : login.status === "signed-in" || hasVerifiedAccount;
    const diagnostic = !signedIn
      ? "检测到 Codex CLI，但尚未登录；请在终端运行 `codex login` 登录后点击重新检测。"
      : null;

    return {
      found: true,
      binaryPath: resolved.path,
      realPath: resolved.realPath,
      source: resolved.source,
      version: resolved.version,
      compatible: true,
      signedIn,
      accountEmail: email,
      models,
      discoveredMcpServers: compat.discoveredMcpServers,
      capabilities: compat.capabilities,
      imageGenerationAvailable: signedIn && login.billing !== "api-key",
      diagnostic,
      checkedAt,
    };
  } catch (err) {
    return {
      found: true,
      binaryPath: resolved.path,
      realPath: resolved.realPath,
      source: resolved.source,
      version: resolved.version,
      compatible: false,
      signedIn: login.status === "signed-in",
      accountEmail: null,
      models: [],
      discoveredMcpServers: [],
      imageGenerationAvailable: false,
      diagnostic: err instanceof Error ? err.message : String(err),
      checkedAt,
    };
  } finally {
    await server?.stop();
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}
