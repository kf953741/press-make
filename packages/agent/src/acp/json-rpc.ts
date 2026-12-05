import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { redactMediaProviderText } from "../media-network.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 8_192;

export class AcpRpcError extends Error {
  constructor(
    message: string,
    readonly rpcCode?: number,
    readonly rpcData?: unknown,
  ) {
    super(message);
    this.name = "AcpRpcError";
  }
}

export function getAcpRpcErrorCode(err: unknown): number | undefined {
  if (err instanceof AcpRpcError) return err.rpcCode;
  const code = (err as { rpcCode?: unknown; code?: unknown } | undefined)?.rpcCode;
  return typeof code === "number" ? code : undefined;
}

export interface AcpJsonRpcHandlers {
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (
    method: string,
    params: Record<string, unknown>,
    requestId: string | number,
  ) => Promise<unknown>;
  onExit?: (reason: string, code: number | null, signal: NodeJS.Signals | null) => void;
  onActivity?: () => void;
  redactSecretsList?: () => readonly (string | null | undefined)[];
}

export interface AcpJsonRpcClientOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  label: string;
  handlers?: AcpJsonRpcHandlers;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function killProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    if (signal === "SIGKILL") {
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.unref();
      } catch {
        // fallback below
      }
    }
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 client over stdio for ACP v1 agents.
 * Guarantees bounded framing, UTF-8 chunk decoding, single settlement for every request,
 * and full process-tree cleanup on stop/exit.
 */
export class AcpJsonRpcClient {
  private readonly child: ChildProcess;
  private readonly decoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private nextId = 1;
  private buffer = "";
  private stderrTail = "";
  private closedError: Error | null = null;
  private childClosed = false;
  private spawnFailed = false;
  private exitNotified = false;
  private exitDrainTimer: NodeJS.Timeout | null = null;
  private stdoutEofTimer: NodeJS.Timeout | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly pending = new Map<
    number,
    {
      method: string;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer?: NodeJS.Timeout;
    }
  >();

  constructor(private readonly options: AcpJsonRpcClientOptions) {
    this.child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    this.child.stdin?.on("error", (err) => {
      if (this.exitNotified || this.childClosed) return;
      const reason = this.redact(`${this.options.label} stdin pipe closed: ${err.message}`);
      this.finalizeExit(this.child.exitCode, this.child.signalCode, reason);
    });

    this.child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
      if (!text) return;
      this.options.handlers?.onActivity?.();
      this.stderrTail = `${this.stderrTail}${text}`.slice(-MAX_STDERR_CHARS);
    });

    this.child.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.closedError) return;
      const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
      if (!text) return;
      this.options.handlers?.onActivity?.();
      this.buffer += text;
      this.drainLines();
      this.checkFrameSize(this.buffer);
    });

    this.child.stdout?.once("end", () => {
      if (this.exitNotified || this.childClosed) return;
      // Allow a brief grace window for `exit`/`close` to deliver the exact exit code & stderr.
      this.stdoutEofTimer = setTimeout(() => {
        this.stdoutEofTimer = null;
        if (!this.exitNotified && !this.childClosed) {
          this.finalizeExit(
            this.child.exitCode,
            this.child.signalCode,
            `${this.options.label} protocol stdout closed unexpectedly`,
          );
        }
      }, 150);
      this.stdoutEofTimer.unref?.();
    });

    this.child.stdout?.once("error", (err) => {
      if (this.exitNotified || this.childClosed) return;
      const reason = this.redact(`${this.options.label} stdout stream error: ${err.message}`);
      this.finalizeExit(this.child.exitCode, this.child.signalCode, reason);
    });

    this.child.once("error", (err) => {
      this.spawnFailed = true;
      this.clearExitTimers();
      this.exitNotified = true;
      const safe = new Error(this.redact(`${this.options.label} failed to start: ${err.message}`));
      this.failAllPending(safe);
      this.options.handlers?.onExit?.(safe.message, null, null);
    });

    this.child.once("exit", (code, signal) => {
      if (this.exitNotified) return;
      // Descendant processes may inherit stdio pipes and delay or prevent `close`.
      // Drain buffered stdout briefly after `exit`, then settle once deterministically.
      this.exitDrainTimer = setTimeout(() => {
        this.exitDrainTimer = null;
        this.finalizeExit(code, signal);
      }, 250);
      this.exitDrainTimer.unref?.();
    });

    this.child.once("close", (code, signal) => {
      this.childClosed = true;
      this.finalizeExit(code, signal);
    });
  }

  private clearExitTimers(): void {
    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = null;
    }
    if (this.stdoutEofTimer) {
      clearTimeout(this.stdoutEofTimer);
      this.stdoutEofTimer = null;
    }
  }

  private finalizeExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    overrideReason?: string,
  ): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    this.clearExitTimers();
    const tailStdout = this.decoder.end();
    if (tailStdout) {
      this.buffer += tailStdout;
      this.drainLines();
    }
    if (this.buffer.trim()) {
      this.processLine(this.buffer);
      this.buffer = "";
    }
    const tailStderr = this.stderrDecoder.end();
    if (tailStderr) {
      this.stderrTail = `${this.stderrTail}${tailStderr}`.slice(-MAX_STDERR_CHARS);
    }
    const stderrSummary = this.redact(this.stderrTail.trim()).slice(-600);
    const reason =
      stderrSummary ||
      overrideReason ||
      `${this.options.label} exited unexpectedly (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`;
    this.failAllPending(new Error(reason));
    this.options.handlers?.onExit?.(reason, code, signal);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get running(): boolean {
    return (
      !this.closedError &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  get stderr(): string {
    return this.redact(this.stderrTail);
  }

  private redact(text: string): string {
    const secrets = this.options.handlers?.redactSecretsList?.() ?? [];
    return redactMediaProviderText(text, secrets.filter((secret): secret is string => typeof secret === "string"));
  }

  private drainLines(): void {
    let idx: number;
    while (!this.closedError && (idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this.processLine(line);
    }
  }

  private checkFrameSize(line: string): boolean {
    if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) return true;
    this.buffer = "";
    this.failAllPending(new Error(`${this.options.label} exceeded maximum ACP frame size (${MAX_LINE_BYTES} bytes)`));
    void this.stop();
    return false;
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.running || !this.child.stdin || this.child.stdin.destroyed) {
      throw this.closedError ?? new Error(`${this.options.label} process is not running`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8", (err) => {
      if (err && !this.exitNotified && !this.childClosed) {
        const reason = this.redact(`${this.options.label} failed to write JSON-RPC message: ${err.message}`);
        this.finalizeExit(this.child.exitCode, this.child.signalCode, reason);
      }
    });
  }

  private processLine(rawLine: string): void {
    if (this.closedError || !this.checkFrameSize(rawLine)) return;
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || !line.startsWith("{")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    const id = msg.id;
    if (typeof msg.method === "string") {
      const params = asRecord(msg.params) ?? {};
      if (id === undefined || id === null) {
        try {
          this.options.handlers?.onNotification?.(msg.method, params);
        } catch (err) {
          this.failAllPending(new Error(this.redact(err instanceof Error ? err.message : String(err))));
          void this.stop();
        }
        return;
      }
      if (typeof id !== "string" && typeof id !== "number") return;
      const reqId = id;
      void Promise.resolve()
        .then(() => {
          if (!this.running) return;
          if (!this.options.handlers?.onServerRequest) {
            throw new AcpRpcError(`Method not found: ${msg.method}`, -32601);
          }
          return this.options.handlers.onServerRequest(msg.method as string, params, reqId);
        })
        .then(
          (result) => {
            if (!this.running) return;
            try {
              this.writeMessage({ jsonrpc: "2.0", id: reqId, result });
            } catch {
              // process exited before response could be written
            }
          },
          (cause) => {
            if (!this.running) return;
            const code = getAcpRpcErrorCode(cause) ?? -32000;
            const message = this.redact(cause instanceof Error ? cause.message : String(cause));
            try {
              this.writeMessage({ jsonrpc: "2.0", id: reqId, error: { code, message } });
            } catch {
              // ignore write race on exit
            }
          },
        ).catch(() => {});
      return;
    }

    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);

    const errorObj = asRecord(msg.error);
    if (errorObj) {
      const code = typeof errorObj.code === "number" ? errorObj.code : undefined;
      const errMsg = this.redact(
        typeof errorObj.message === "string" && errorObj.message.trim()
          ? errorObj.message.trim()
          : `${this.options.label} rejected ${entry.method}`,
      );
      entry.reject(new AcpRpcError(errMsg, code));
      return;
    }
    entry.resolve(msg.result);
  }

  private failAllPending(err: Error): void {
    if (!this.closedError) {
      this.closedError = err;
    }
    const toFail = [...this.pending.values()];
    this.pending.clear();
    for (const item of toFail) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(this.closedError);
    }
  }

  request<T = Record<string, unknown>>(
    method: string,
    params: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs)
        ? setTimeout(() => {
            if (!this.pending.delete(id)) return;
            reject(
              new AcpRpcError(
                `${this.options.label} timed out waiting for ${method} (${Math.round(timeoutMs / 1000)}s)`,
                -32008,
              ),
            );
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(timer ? { timer } : {}),
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (cause) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  closeStdin(): void {
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      // ignore
    }
  }

  async stop(opts?: { gracefulMs?: number; termMs?: number }): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const gracefulMs = opts?.gracefulMs ?? 350;
    const termMs = opts?.termMs ?? 1_200;

    this.stopPromise = (async () => {
      this.failAllPending(new Error(`${this.options.label} connection stopped`));
      this.closeStdin();

      const waitForClose = (ms: number) =>
        new Promise<boolean>((resolve) => {
          if (this.spawnFailed || this.childClosed) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => {
            this.child.off("close", onClose);
            resolve(false);
          }, ms);
          timer.unref?.();
          const onClose = () => {
            clearTimeout(timer);
            resolve(true);
          };
          this.child.once("close", onClose);
        });

      if (!(await waitForClose(gracefulMs))) {
        killProcessTree(this.child, "SIGTERM");
        if (!(await waitForClose(termMs))) {
          killProcessTree(this.child, "SIGKILL");
          await waitForClose(1_000);
        }
      }
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
    })();
    return this.stopPromise;
  }
}
