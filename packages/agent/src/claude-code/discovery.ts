import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ClaudeCodeDiscoveryStatusSchema,
  type ClaudeCodeDiscoveryStatus,
  type ClaudeCodeModelInfo,
} from "@pressmake/protocol";
import { augmentPosixCodexPath, resolveHealthyTempDir } from "../codex/discovery.js";

const execFileAsync = promisify(execFile);
const WINDOWS_CLAUDE_SUFFIXES = [".exe", ".cmd", ".bat"] as const;
const CLAUDE_PROBE_PATH_ENV = "PRESSMAKE_CLAUDE_PROBE_PATH";

export type ClaudeCodeBinarySource = "manual" | "path" | "login-shell" | "common";

export interface ResolvedClaudeCodeBinary {
  path: string;
  realPath: string;
  source: ClaudeCodeBinarySource;
  version: string | null;
}

export const CLAUDE_CODE_CURATED_MODELS: readonly ClaudeCodeModelInfo[] = [
  { id: "sonnet", displayName: "Claude Sonnet（推荐·自动最新）", alias: "sonnet" },
  { id: "opus", displayName: "Claude Opus（旗舰深度推理）", alias: "opus" },
  { id: "haiku", displayName: "Claude Haiku（极速轻量）", alias: "haiku" },
  { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", alias: "sonnet" },
  { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", alias: "opus" },
  { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", alias: "haiku" },
] as const;

const ALLOWED_CLAUDE_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_HOME",
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
]);

/**
 * Builds a sanitized child environment for local Claude Code CLI processes.
 * Preserves local user home/XDG/proxy/PATH state so Claude Code's OAuth/subscription sign-in works
 * cleanly while stripping Press Make BYOK API keys (OPENAI_API_KEY, GEMINI_API_KEY, DEEPSEEK_API_KEY,
 * OPENROUTER_API_KEY, ANTHROPIC_API_KEY, PRESSMAKE_*, etc.).
 */
export function buildClaudeCodeChildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  opts?: { extraPathDirs?: string[]; platform?: NodeJS.Platform },
): Record<string, string> {
  const platform = opts?.platform ?? process.platform;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (
      upper.includes("API_KEY") ||
      upper.includes("SECRET") ||
      upper.includes("TOKEN") ||
      upper.startsWith("PRESSMAKE_")
    ) {
      continue;
    }
    if (
      ALLOWED_CLAUDE_ENV_EXACT.has(key) ||
      ALLOWED_CLAUDE_ENV_EXACT.has(upper) ||
      upper.startsWith("LC_")
    ) {
      out[key] = value;
    }
  }
  if (platform !== "win32") {
    out.PATH = augmentPosixCodexPath(out.PATH ?? "", {
      home: out.HOME || os.homedir(),
      ...(opts?.extraPathDirs ? { extraDirs: opts.extraPathDirs } : {}),
    });
  }
  const healthyTmp = resolveHealthyTempDir(out);
  out.TMPDIR = healthyTmp;
  out.TMP = healthyTmp;
  out.TEMP = healthyTmp;
  return out;
}

export type ClaudeExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeout: number; windowsHide: boolean; windowsVerbatimArguments?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: ClaudeExecFileFn = async (file, args, options) => {
  const res = await execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeout,
    windowsHide: options.windowsHide,
    windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
    maxBuffer: 1024 * 1024,
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
  };
};

export function buildClaudeExecSpec(
  binaryPath: string,
  cliArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(binaryPath)) {
    return {
      command: process.env.COMSPEC || "cmd.exe",
      args: ["/d", "/s", "/c", binaryPath, ...cliArgs],
    };
  }
  return { command: binaryPath, args: [...cliArgs] };
}

async function defaultIsExecutableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    await access(filePath, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readWindowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

type ClaudeAuthProbeArgs = readonly ["auth", "status"] | readonly ["auth", "status", "--json"];

function execClaudeProbe(
  binaryPath: string,
  args: readonly ["--version"] | ClaudeAuthProbeArgs,
  env: Record<string, string>,
  execFn: ClaudeExecFileFn,
  platform: NodeJS.Platform,
): Promise<{ stdout: string; stderr: string }> {
  const options = { env, timeout: 5_000, windowsHide: true };
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(binaryPath)) {
    return execFn(binaryPath, args, options);
  }
  if (/["\x00-\x1f]/.test(binaryPath)) throw new Error("Invalid Windows CLI path");
  const cmd = readWindowsEnv(env, "COMSPEC") || process.env.COMSPEC || "cmd.exe";
  // cmd.exe removes the outer quotes. Expand the script path once inside the inner quotes.
  return execFn(cmd, ["/d", "/s", "/v:off", "/c", `""%${CLAUDE_PROBE_PATH_ENV}%" ${args.join(" ")}"`], {
    ...options,
    env: { ...env, [CLAUDE_PROBE_PATH_ENV]: binaryPath },
    windowsVerbatimArguments: true,
  });
}

async function resolveFromLoginShell(
  env: Record<string, string>,
  execFn: ClaudeExecFileFn,
  platform: NodeJS.Platform,
): Promise<string[]> {
  try {
    if (platform === "win32") {
      const { stdout } = await execFn("where.exe", ["claude"], {
        env,
        timeout: 4_000,
        windowsHide: true,
      });
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => path.win32.isAbsolute(line) && /\.(?:exe|cmd|bat)$/i.test(line));
    }
    const candidateShells = Array.from(
      new Set(
        [
          env.SHELL && path.posix.isAbsolute(env.SHELL) ? env.SHELL : undefined,
          platform === "darwin" ? "/bin/zsh" : "/bin/bash",
          "/bin/sh",
        ].filter((s): s is string => Boolean(s)),
      ),
    );
    for (const shell of candidateShells) {
      try {
        const { stdout } = await execFn(shell, ["-lc", "command -v claude"], {
          env,
          timeout: 4_000,
          windowsHide: true,
        });
        const lines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
        .filter((l) => path.posix.isAbsolute(l));
        if (lines.length > 0) {
          return [lines[lines.length - 1]!];
        }
      } catch {
        // try next shell
      }
    }
  } catch {
    // ignore login shell failure
  }
  return [];
}

export async function probeClaudeCodeVersion(
  binaryPath: string,
  env: Record<string, string>,
  opts?: { execFileImpl?: ClaudeExecFileFn; platform?: NodeJS.Platform },
): Promise<string | null> {
  const execFn = opts?.execFileImpl ?? defaultExecFile;
  const platform = opts?.platform ?? process.platform;
  try {
    const { stdout, stderr } = await execClaudeProbe(binaryPath, ["--version"], env, execFn, platform);
    const combined = `${stdout}\n${stderr}`;
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(combined);
    return match ? match[1]! : combined.trim().slice(0, 64) || null;
  } catch {
    return null;
  }
}

export interface ClaudeAuthProbeResult {
  signedIn: boolean;
  accountEmail: string | null;
  subscriptionType: string | null;
  checked: boolean;
  diagnostic: string | null;
}

function parseAuthJsonObject(raw: Record<string, unknown>): ClaudeAuthProbeResult {
  const account =
    raw.account && typeof raw.account === "object" && !Array.isArray(raw.account)
      ? (raw.account as Record<string, unknown>)
      : undefined;
  const signedInFlag =
    typeof raw.loggedIn === "boolean"
      ? raw.loggedIn
      : typeof raw.authenticated === "boolean"
        ? raw.authenticated
        : typeof raw.signedIn === "boolean"
          ? raw.signedIn
          : typeof raw.status === "string"
            ? /^(?:logged[_-]?in|authenticated|signed[_-]?in|ok)$/i.test(raw.status)
            : false;

  const emailRaw =
    typeof raw.email === "string"
      ? raw.email
      : typeof raw.accountEmail === "string"
        ? raw.accountEmail
        : typeof account?.email === "string"
          ? account.email
          : null;
  const accountEmail = emailRaw?.trim() || null;

  const subRaw =
    typeof raw.subscriptionType === "string"
      ? raw.subscriptionType
      : typeof raw.subscription === "string"
        ? raw.subscription
        : typeof raw.plan === "string"
          ? raw.plan
          : typeof raw.authMethod === "string"
            ? raw.authMethod
            : typeof account?.subscriptionType === "string"
              ? account.subscriptionType
              : null;
  const subscriptionType = subRaw?.trim() || null;

  return {
    signedIn: signedInFlag,
    accountEmail,
    subscriptionType,
    checked: true,
    diagnostic: signedInFlag
      ? null
      : "Claude Code CLI 尚未登录，请在终端运行 `claude login` 完成登录后重新检测。",
  };
}

function parseAuthPlainText(text: string): ClaudeAuthProbeResult {
  const emailMatch = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(text);
  const accountEmail = emailMatch ? emailMatch[1]! : null;
  const subMatch = /\b(max|pro|team|enterprise|claude\.ai|oauth|firstParty|api)\b/i.exec(text);
  const subscriptionType = subMatch ? subMatch[1]!.toLowerCase() : null;

  if (/not\s+logged\s+in|logged\s+out|unauthenticated|please\s+log\s+in|run\s+claude\s+login/i.test(text)) {
    return {
      signedIn: false,
      accountEmail,
      subscriptionType,
      checked: true,
      diagnostic: "Claude Code CLI 尚未登录，请在终端运行 `claude login` 完成登录后重新检测。",
    };
  }
  if (/logged\s+in|authenticated|signed\s+in|oauth|claude\.ai/i.test(text) || Boolean(accountEmail)) {
    return {
      signedIn: true,
      accountEmail,
      subscriptionType,
      checked: true,
      diagnostic: null,
    };
  }
  return {
    signedIn: false,
    accountEmail,
    subscriptionType,
    checked: false,
    diagnostic: "无法确认 Claude Code 登录状态；如尚未登录请在终端运行 `claude login`。",
  };
}

export async function probeClaudeCodeAuthStatus(
  binaryPath: string,
  env: Record<string, string>,
  opts?: { execFileImpl?: ClaudeExecFileFn; platform?: NodeJS.Platform },
): Promise<ClaudeAuthProbeResult> {
  const execFn = opts?.execFileImpl ?? defaultExecFile;
  const platform = opts?.platform ?? process.platform;

  const tryCmd = async (cliArgs: ClaudeAuthProbeArgs): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
    try {
      const res = await execClaudeProbe(binaryPath, cliArgs, env, execFn, platform);
      return { ok: true, stdout: res.stdout, stderr: res.stderr };
    } catch (err) {
      const e = err as { stdout?: unknown; stderr?: unknown };
      return {
        ok: false,
        stdout: typeof e?.stdout === "string" ? e.stdout : "",
        stderr: typeof e?.stderr === "string" ? e.stderr : "",
      };
    }
  };

  // Attempt 1: `claude auth status --json`
  const jsonTry = await tryCmd(["auth", "status", "--json"]);
  const jsonCandidate = jsonTry.stdout.trim();
  if (jsonCandidate.startsWith("{")) {
    try {
      const parsed = JSON.parse(jsonCandidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parseAuthJsonObject(parsed as Record<string, unknown>);
      }
    } catch {
      // fall through to plain-text parsing
    }
  }
  if (jsonTry.ok && (jsonTry.stdout.trim() || jsonTry.stderr.trim())) {
    const parsed = parseAuthPlainText(`${jsonTry.stdout}\n${jsonTry.stderr}`);
    if (parsed.checked) return parsed;
  }

  // Attempt 2: `claude auth status` (for CLI versions without --json)
  const plainTry = await tryCmd(["auth", "status"]);
  const combined = `${plainTry.stdout}\n${plainTry.stderr}`.trim();
  if (combined.startsWith("{")) {
    try {
      const parsed = JSON.parse(combined) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parseAuthJsonObject(parsed as Record<string, unknown>);
      }
    } catch {
      // fall through
    }
  }
  if (combined) {
    const parsed = parseAuthPlainText(combined);
    if (parsed.checked) return parsed;
  }

  return {
    signedIn: false,
    accountEmail: null,
    subscriptionType: null,
    checked: false,
    diagnostic: "已检测到 Claude Code CLI，但 auth status 探测不可用；如尚未登录请在终端运行 `claude login`。",
  };
}

export interface ResolveClaudeCodeOptions {
  overridePath?: string;
  env?: Record<string, string>;
  searchPath?: string;
  platform?: NodeJS.Platform;
  execFileImpl?: ClaudeExecFileFn;
  isExecutableImpl?: (filePath: string) => Promise<boolean>;
  realpathImpl?: (filePath: string) => Promise<string>;
}

export async function resolveClaudeCodeBinary(
  opts?: ResolveClaudeCodeOptions,
): Promise<ResolvedClaudeCodeBinary | null> {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? buildClaudeCodeChildEnv(process.env, { platform });
  const execFn = opts?.execFileImpl ?? defaultExecFile;
  const isExec = opts?.isExecutableImpl ?? ((p: string) => defaultIsExecutableFile(p, platform));
  const resolveReal = opts?.realpathImpl ?? ((p: string) => realpath(p).catch(() => p));

  if (opts?.overridePath && opts.overridePath.trim()) {
    const candidate = opts.overridePath.trim();
    if (!(await isExec(candidate))) return null;
    const real = await resolveReal(candidate);
    const version = await probeClaudeCodeVersion(candidate, env, { execFileImpl: execFn, platform });
    return { path: candidate, realPath: real, source: "manual", version };
  }

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const joinPath = pathApi.join;
  const checkedPaths = new Set<string>();

  const tryCandidates = async (
    candidates: ReadonlyArray<{ path: string; source: ClaudeCodeBinarySource }>,
  ): Promise<ResolvedClaudeCodeBinary | null> => {
    for (const cand of candidates) {
      if (checkedPaths.has(cand.path)) continue;
      checkedPaths.add(cand.path);
      if (!(await isExec(cand.path))) continue;
      const real = await resolveReal(cand.path);
      const version = await probeClaudeCodeVersion(cand.path, env, { execFileImpl: execFn, platform });
      return { path: cand.path, realPath: real, source: cand.source, version };
    }
    return null;
  };

  // 1. PATH — check directly first so we avoid spawning a login shell when `claude` is already on PATH.
  const pathCandidates: Array<{ path: string; source: ClaudeCodeBinarySource }> = [];
  const sourceEnv = opts?.env ?? process.env;
  const searchPath = opts?.searchPath ?? (platform === "win32" ? readWindowsEnv(sourceEnv, "PATH") : sourceEnv.PATH);
  for (const entry of (searchPath ?? "").split(pathApi.delimiter)) {
    const dir = platform === "win32" ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
    if (!dir) continue;
    if (platform === "win32") {
      for (const suffix of WINDOWS_CLAUDE_SUFFIXES) {
        pathCandidates.push({ path: joinPath(dir, `claude${suffix}`), source: "path" });
      }
    } else {
      pathCandidates.push({ path: joinPath(dir, "claude"), source: "path" });
    }
  }
  const fromPath = await tryCandidates(pathCandidates);
  if (fromPath) return fromPath;

  // 2. Login shell fallback (`zsh -lc 'command -v claude'` / `where claude`) ONLY when PATH lookup missed.
  const shellPaths = await resolveFromLoginShell(env, execFn, platform);
  const fromShell = await tryCandidates(
    shellPaths.map((found) => ({ path: found, source: "login-shell" as const })),
  );
  if (fromShell) return fromShell;

  // 3. Common installation locations
  const commonCandidates: Array<{ path: string; source: ClaudeCodeBinarySource }> = [];
  if (platform === "win32") {
    const appData = env.APPDATA || joinPath(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || joinPath(home, "AppData", "Local");
    commonCandidates.push(
      { path: joinPath(appData, "npm", "claude.cmd"), source: "common" },
      { path: joinPath(appData, "npm", "claude.exe"), source: "common" },
      { path: joinPath(localAppData, "Programs", "claude", "claude.exe"), source: "common" },
      { path: joinPath(home, ".local", "bin", "claude.exe"), source: "common" },
    );
  } else {
    commonCandidates.push(
      { path: joinPath(home, ".local", "bin", "claude"), source: "common" },
      { path: "/opt/homebrew/bin/claude", source: "common" },
      { path: "/usr/local/bin/claude", source: "common" },
      { path: joinPath(home, ".npm-global", "bin", "claude"), source: "common" },
      { path: joinPath(home, ".npm-global", "claude"), source: "common" },
    );
    for (const dir of (env.PATH ?? "").split(pathApi.delimiter).filter(Boolean)) {
      commonCandidates.push({ path: joinPath(dir, "claude"), source: "common" });
    }
  }

  return tryCandidates(commonCandidates);
}

export interface ProbeClaudeCodeStatusOptions {
  binaryPath?: string;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  execFileImpl?: ClaudeExecFileFn;
  isExecutableImpl?: (filePath: string) => Promise<boolean>;
  realpathImpl?: (filePath: string) => Promise<string>;
}

/**
 * Probes local Claude Code CLI availability, version, and authentication state.
 */
export async function probeClaudeCodeStatus(
  opts?: ProbeClaudeCodeStatusOptions,
): Promise<ClaudeCodeDiscoveryStatus> {
  const checkedAt = new Date().toISOString();
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? buildClaudeCodeChildEnv(process.env, { platform });

  const resolved = await resolveClaudeCodeBinary({
    ...(opts?.binaryPath ? { overridePath: opts.binaryPath } : {}),
    env,
    ...(!opts?.env && platform !== "win32" ? { searchPath: process.env.PATH ?? "" } : {}),
    platform,
    ...(opts?.execFileImpl ? { execFileImpl: opts.execFileImpl } : {}),
    ...(opts?.isExecutableImpl ? { isExecutableImpl: opts.isExecutableImpl } : {}),
    ...(opts?.realpathImpl ? { realpathImpl: opts.realpathImpl } : {}),
  });

  if (!resolved) {
    return ClaudeCodeDiscoveryStatusSchema.parse({
      found: false,
      binaryPath: null,
      realPath: null,
      source: "none",
      version: null,
      compatible: false,
      signedIn: false,
      accountEmail: null,
      subscriptionType: null,
      models: [],
      diagnostic: opts?.binaryPath
        ? `指定的 Claude Code CLI 路径不可用：${opts.binaryPath}`
        : "未检测到本机 Claude Code CLI（请安装 Claude Code CLI 后点击重新检测）",
      checkedAt,
    });
  }

  const compatible = Boolean(resolved.version);
  const auth = await probeClaudeCodeAuthStatus(resolved.path, env, {
    ...(opts?.execFileImpl ? { execFileImpl: opts.execFileImpl } : {}),
    platform,
  });

  const diagnostic = !compatible
    ? "检测到了 claude 可执行文件，但无法读取版本号，请确认 Claude Code CLI 安装完整。"
    : auth.diagnostic;

  return ClaudeCodeDiscoveryStatusSchema.parse({
    found: true,
    binaryPath: resolved.path,
    realPath: resolved.realPath,
    source: resolved.source,
    version: resolved.version,
    compatible,
    signedIn: auth.signedIn,
    accountEmail: auth.accountEmail,
    subscriptionType: auth.subscriptionType,
    models: [...CLAUDE_CODE_CURATED_MODELS],
    diagnostic,
    checkedAt,
  });
}
